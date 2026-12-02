import { icon } from "../icons.js";
import {
  badge,
  btn,
  card,
  cardContent,
  cardDescription,
  cardHeader,
  cardTitle,
  formGroup,
  input,
  label,
  selectField,
  textarea,
} from "../ui.js";
import {
  escapeHtml,
  PROJECT_STATUS_LABELS,
  projectStatusBadge,
} from "../utils.js";

export function attr(value) {
  return escapeHtml(value).replaceAll('"', "&quot;");
}

export function renderProjects(projects) {
  const cards = projects.map((project) =>
    card(`
    ${cardHeader(`
      ${cardTitle(escapeHtml(project.name))}
      ${project.description ? cardDescription(escapeHtml(project.description)) : ""}
    `)}
    ${cardContent(`
      <div class="flex flex-wrap items-center gap-2">
        ${projectStatusBadge(project.status)}
        <span class="text-sm text-muted-foreground">Участников: ${project.members}</span>
      </div>
      ${btn("Открыть проект", { attrs: `data-open-project="${attr(project.id)}"`, variant: "outline", className: "mt-4" })}
    `)}
  `),
  );

  return `
    <section aria-labelledby="projects-title">
      <h1 id="projects-title" class="mb-5 text-2xl font-semibold">Проекты</h1>
      <div class="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div class="grid gap-4 md:grid-cols-2">
          ${cards.join("") || '<p class="text-muted-foreground">У вас пока нет проектов.</p>'}
        </div>
        ${card(`
          ${cardHeader(cardTitle("Новый проект"))}
          ${cardContent(`
            <form id="project-create" class="grid gap-4">
              ${projectFields()}
              ${btn(`${icon("plus")} Создать проект`, { type: "submit" })}
            </form>
          `)}
        `)}
      </div>
    </section>
  `;
}

function projectFields(project) {
  const prefix = project ? "edit" : "new";
  const name = project?.name ?? "";
  const description = project?.description ?? "";
  let statusField = "";
  if (project) {
    const statuses = new Map(Object.entries(PROJECT_STATUS_LABELS));
    if (!statuses.has(project.status))
      statuses.set(project.status, project.status);
    const options = [...statuses]
      .map(
        ([value, title]) =>
          `<option value="${attr(value)}"${value === project.status ? " selected" : ""}>${escapeHtml(title)}</option>`,
      )
      .join("");
    statusField = formGroup(
      label("Статус проекта", "edit-status"),
      selectField(options, 'id="edit-status" name="status"', "w-full"),
    );
  }
  return `
    ${formGroup(label("Название проекта", `${prefix}-name`), input(`id="${prefix}-name" name="name" maxlength="120" value="${attr(name)}" required`))}
    ${formGroup(label("Описание", `${prefix}-description`), textarea(escapeHtml(description), `id="${prefix}-description" name="description" maxlength="2000"`))}
    ${statusField}
  `;
}

export function renderProjectInfo(project) {
  const owner = project.role === "OWNER";
  return `
    ${btn("← Все проекты", { attrs: 'id="back-projects"', variant: "ghost", className: "mb-3" })}
    <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold break-words">${escapeHtml(project.name)}</h1>
        ${project.description ? `<p class="mt-1 break-words text-muted-foreground">${escapeHtml(project.description)}</p>` : ""}
      </div>
      <div class="flex flex-wrap gap-2">
        ${projectStatusBadge(project.status)}
        ${badge(owner ? "Руководитель" : "Участник", { variant: "outline" })}
      </div>
    </div>
  `;
}

export function renderProjectEdit(project) {
  if (project.role !== "OWNER") return "";
  return card(`
    ${cardHeader(cardTitle("Редактировать проект"))}
    ${cardContent(`
      <form id="project-edit" class="grid gap-4">
        ${projectFields(project)}
        ${btn("Сохранить проект", { type: "submit", variant: "outline" })}
      </form>
    `)}
  `);
}

export function renderMembers(project, members) {
  const people = members
    .map(
      ({ name, email, role }) => `
    <li class="flex flex-wrap items-center justify-between gap-2 border-b py-2 last:border-b-0">
      <div class="min-w-0">
        <p class="font-medium break-words">${escapeHtml(name)}</p>
        <p class="text-sm text-muted-foreground break-words">${escapeHtml(email)}</p>
      </div>
      ${badge(role === "OWNER" ? "Руководитель" : "Участник", { variant: "outline" })}
    </li>
  `,
    )
    .join("");
  return card(`
    ${cardHeader(cardTitle("Участники проекта"))}
    ${cardContent(`
      <ul>${people}</ul>
      ${
        project.role === "OWNER"
          ? `
        <form id="member-add" class="mt-4 grid gap-3">
          ${formGroup(label("Email участника", "member-email"), input('id="member-email" name="email" type="email" maxlength="254" required'))}
          ${btn("Добавить участника", { type: "submit", variant: "outline" })}
        </form>
      `
          : ""
      }
    `)}
  `);
}
