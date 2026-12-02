import * as api from "./api/graphql.js";
import { icon } from "./icons.js";
import { renderLogin } from "./pages/login.js";
import {
  renderMembers,
  renderProjectEdit,
  renderProjectInfo,
  renderProjects,
} from "./pages/projects.js";
import { renderTasks } from "./pages/tasks.js";
import { initTheme, toggleTheme } from "./theme.js";
import { btn } from "./ui.js";
import { escapeHtml } from "./utils.js";

const tokenKey = "taskflow-session";

export function initApp() {
  const root = document.querySelector("#app");
  initTheme();

  const state = {
    token: null,
    user: null,
    projects: [],
    selectedId: null,
    details: null,
  };
  let busy = false;

  function setError(message) {
    const error = root.querySelector("[role=alert]");
    error.textContent = message;
    error.hidden = !message;
  }

  function showLogin(message = "") {
    renderLogin(root);
    bindForm("#login-form", async (fields) => {
      const session = await api.login(fields.email, fields.password);
      const workspace = await api.getWorkspace(session.token);
      window.sessionStorage.setItem(tokenKey, session.token);
      state.token = session.token;
      state.user = workspace.me;
      state.projects = workspace.projects;
      renderWorkspace();
    });
    setError(message);
  }

  function signOut(message = "") {
    window.sessionStorage.removeItem(tokenKey);
    Object.assign(state, {
      token: null,
      user: null,
      projects: [],
      selectedId: null,
      details: null,
    });
    showLogin(message);
  }

  async function run(action, control) {
    if (busy) return;
    busy = true;
    if (control) control.disabled = true;
    setError("");
    try {
      await action();
    } catch (error) {
      if (state.user && error.code === "UNAUTHENTICATED") {
        signOut("Сессия истекла. Войдите в систему ещё раз.");
      } else {
        setError(error.message);
      }
    } finally {
      if (control) control.disabled = false;
      busy = false;
    }
  }

  function bindForm(selector, action) {
    for (const form of root.querySelectorAll(selector)) {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const fields = Object.fromEntries(new FormData(form));
        run(() => action(fields, form), form.querySelector('[type="submit"]'));
      });
    }
  }

  function bindButton(selector, action) {
    for (const button of root.querySelectorAll(selector)) {
      button.addEventListener("click", () => run(() => action(button), button));
    }
  }

  function renderWorkspace() {
    const project = state.projects.find(({ id }) => id === state.selectedId);
    root.innerHTML = `
      <div class="min-h-screen bg-background">
        <header class="border-b bg-card">
          <div class="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div class="flex items-center gap-2 text-lg font-semibold">
              ${icon("folderKanban", "h-6 w-6")} TaskFlow
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="mr-2 text-sm text-muted-foreground">${escapeHtml(state.user.name)}</span>
              ${btn("Обновить", { attrs: 'id="workspace-refresh"', variant: "outline", size: "sm" })}
              ${btn(icon("sun"), {
                attrs: 'id="theme-toggle" aria-label="Переключить тему"',
                variant: "ghost",
                size: "icon",
              })}
              ${btn("Выйти", { attrs: 'id="logout"', variant: "outline", size: "sm" })}
            </div>
          </div>
        </header>
        <main class="mx-auto max-w-7xl px-4 py-5 sm:px-6">
          <p role="alert" class="mb-4 rounded-lg border px-3 py-2 text-sm text-destructive" hidden></p>
          ${project ? renderSelectedProject(project) : renderProjects(state.projects)}
        </main>
      </div>
    `;
    bindButton("#theme-toggle", toggleTheme);
    bindButton("#logout", () => signOut());
    bindButton("#workspace-refresh", refreshWorkspace);
    if (project) {
      bindProjectActions(project);
    } else {
      bindButton("[data-open-project]", (button) =>
        openProject(button.dataset.openProject),
      );
      bindForm("#project-create", async (fields) => {
        const created = await api.createProject(state.token, fields);
        state.projects.push(created);
        renderWorkspace();
      });
    }
  }

  function renderSelectedProject(project) {
    const { projectMembers, tasks } = state.details;
    return `
      ${renderProjectInfo(project)}
      <div class="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        ${renderTasks(project, tasks, projectMembers, state.user.id)}
        <div class="grid gap-5">
          ${renderMembers(project, projectMembers)}
          ${renderProjectEdit(project)}
        </div>
      </div>
    `;
  }

  function bindProjectActions(project) {
    bindButton("#back-projects", () => {
      state.selectedId = null;
      state.details = null;
      renderWorkspace();
    });
    bindForm("#project-edit", async (fields) => {
      const updated = await api.updateProject(state.token, project.id, fields);
      state.projects = state.projects.map((item) =>
        item.id === updated.id ? updated : item,
      );
      renderWorkspace();
    });
    bindForm("#member-add", async ({ email }) => {
      const member = await api.addProjectMember(state.token, project.id, email);
      state.details.projectMembers = state.details.projectMembers
        .filter((item) => item.id !== member.id)
        .concat(member)
        .sort(
          (a, b) =>
            Number(b.role === "OWNER") - Number(a.role === "OWNER") ||
            a.name.localeCompare(b.name, "ru"),
        );
      project.members = state.details.projectMembers.length;
      renderWorkspace();
    });
    bindForm("#task-create", async ({ title, description, assigneeId }) => {
      const task = await api.createTask(state.token, {
        projectId: project.id,
        title,
        description,
        assigneeId: assigneeId || null,
      });
      state.details.tasks.push(task);
      renderWorkspace();
    });
    bindForm("[data-task-status]", async ({ status }, form) => {
      const updated = await api.updateTaskStatus(
        state.token,
        form.dataset.taskStatus,
        status,
      );
      state.details.tasks = state.details.tasks.map((task) =>
        task.id === updated.id ? updated : task,
      );
      renderWorkspace();
    });
  }

  async function openProject(projectId) {
    const details = await api.getProjectDetails(state.token, projectId);
    state.selectedId = projectId;
    state.details = details;
    renderWorkspace();
  }

  async function refreshWorkspace() {
    const workspace = await api.getWorkspace(state.token);
    const selected = workspace.projects.find(
      ({ id }) => id === state.selectedId,
    );
    const details = selected
      ? await api.getProjectDetails(state.token, selected.id)
      : null;
    Object.assign(state, {
      user: workspace.me,
      projects: workspace.projects,
      selectedId: selected?.id ?? null,
      details,
    });
    renderWorkspace();
  }

  async function restoreSession(token) {
    root.innerHTML = '<p class="p-6" role="status">Загрузка TaskFlow…</p>';
    try {
      const workspace = await api.getWorkspace(token);
      Object.assign(state, {
        token,
        user: workspace.me,
        projects: workspace.projects,
      });
      renderWorkspace();
    } catch (error) {
      if (error.code === "UNAUTHENTICATED") {
        signOut("Сессия истекла. Войдите в систему ещё раз.");
      } else {
        showLogin(error.message);
      }
    }
  }

  const savedToken = window.sessionStorage.getItem(tokenKey);
  if (savedToken) {
    restoreSession(savedToken);
  } else {
    showLogin();
  }
}
