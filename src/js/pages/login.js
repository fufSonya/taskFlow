import { icon } from "../icons.js";
import {
  btn,
  card,
  cardContent,
  cardHeader,
  cardTitle,
  formGroup,
  input,
  label,
} from "../ui.js";

export function renderLogin(container) {
  container.innerHTML = `
    <main class="login min-h-screen grid place-items-center bg-gradient-to-br from-background to-muted p-4">
      <div class="w-full max-w-md">
        <div class="login__brand mb-8 flex items-center justify-center gap-2">
          ${icon("folderKanban", "h-10 w-10")}
          <h1 class="text-4xl font-bold">TaskFlow</h1>
        </div>
        ${card(`
          ${cardHeader(cardTitle("Вход в систему"))}
          ${cardContent(`
            <form id="login-form" class="grid gap-4">
              ${formGroup(label("Email", "login-email"), input('id="login-email" name="email" type="email" autocomplete="username" required'))}
              ${formGroup(label("Пароль", "login-password"), input('id="login-password" name="password" type="password" autocomplete="current-password" required'))}
              <p id="login-error" role="alert" class="text-sm text-destructive" hidden></p>
              ${btn("Войти", { type: "submit", className: "w-full" })}
            </form>
          `)}
        `)}
      </div>
    </main>
  `;
}
