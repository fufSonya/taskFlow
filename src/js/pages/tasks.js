import {
  badge,
  btn,
  card,
  cardContent,
  cardHeader,
  cardTitle,
  formGroup,
  input,
  label,
  selectField,
  textarea,
} from "../ui.js";
import { escapeHtml, TASK_STATUS_LABELS } from "../utils.js";
import { attr } from "./projects.js";

const statuses = {
  TODO: TASK_STATUS_LABELS.todo,
  IN_PROGRESS: TASK_STATUS_LABELS["in-progress"],
  DONE: TASK_STATUS_LABELS.done,
};

function renderTask(task, memberNames, mayEdit) {
  const statusOptions = Object.entries(statuses)
    .map(
      ([value, title]) =>
        `<option value="${value}"${task.status === value ? " selected" : ""}>${title}</option>`,
    )
    .join("");
  const inputId = `status-${attr(task.id)}`;
  return `
    <li class="grid gap-3 border-b py-3 last:border-b-0">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <h3 class="font-medium break-words">${escapeHtml(task.title)}</h3>
          ${task.description ? `<p class="text-sm text-muted-foreground break-words">${escapeHtml(task.description)}</p>` : ""}
        </div>
        ${badge(statuses[task.status], { variant: task.status === "DONE" ? "default" : "secondary" })}
      </div>
      <p class="text-sm text-muted-foreground">Исполнитель: ${escapeHtml(memberNames.get(task.assigneeId) ?? "не назначен")}</p>
      ${
        mayEdit
          ? `
        <form data-task-status="${attr(task.id)}" class="flex flex-wrap items-end gap-2">
          ${formGroup(label("Статус задачи", inputId), selectField(statusOptions, `id="${inputId}" name="status"`))}
          ${btn("Сохранить статус", { type: "submit", variant: "outline" })}
        </form>
      `
          : ""
      }
    </li>
  `;
}

export function renderTasks(project, tasks, members, userId) {
  const owner = project.role === "OWNER";
  const memberNames = new Map(members.map(({ id, name }) => [id, name]));
  const taskList = tasks
    .map((task) =>
      renderTask(task, memberNames, owner || task.assigneeId === userId),
    )
    .join("");
  const options = members
    .map(
      ({ id, name, email }) =>
        `<option value="${attr(id)}">${escapeHtml(name)} · ${escapeHtml(email)}</option>`,
    )
    .join("");
  return card(`
    ${cardHeader(cardTitle("Задачи"))}
    ${cardContent(`
      ${taskList ? `<ul>${taskList}</ul>` : '<p class="text-sm text-muted-foreground">В проекте пока нет задач.</p>'}
      ${
        owner
          ? `
        <form id="task-create" class="mt-5 grid gap-4 border-t pt-5">
          <h3 class="font-medium">Новая задача</h3>
          ${formGroup(label("Название задачи", "task-title"), input('id="task-title" name="title" maxlength="120" required'))}
          ${formGroup(label("Описание", "task-description"), textarea("", 'id="task-description" name="description" maxlength="2000"'))}
          ${formGroup(label("Исполнитель", "task-assignee"), selectField(`<option value="">Не назначен</option>${options}`, 'id="task-assignee" name="assigneeId"', "w-full"))}
          ${btn("Создать задачу", { type: "submit" })}
        </form>
      `
          : ""
      }
    `)}
  `);
}
