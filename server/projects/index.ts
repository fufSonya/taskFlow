import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 2000 });
pool.on('error', (error) => console.error('PostgreSQL connection error:', error));

const port = Number(process.env.PORT ?? 4001);
const projectColumns = 'id, name, description, status, members';
const taskColumns = 'id, project_id AS "projectId", title, description, status';

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new RequestError(400, 'Укажи корректный идентификатор.');
  }
  return value;
}

function readText(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw new RequestError(400, `Поле «${field}» должно быть строкой.`);
  }
  const text = value.trim();
  if (text.length < min || text.length > max || text.includes('\u0000')) {
    throw new RequestError(400, `Поле «${field}» должно содержать от ${min} до ${max} символов.`);
  }
  return text;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  request.setEncoding('utf8');
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 32_768) {
      throw new RequestError(400, 'Запрос слишком большой.');
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new RequestError(400, 'Ожидается JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestError(400, 'Ожидается объект JSON.');
  }
  return parsed as Record<string, unknown>;
}

async function listProjects() {
  const { rows } = await pool.query(`SELECT ${projectColumns} FROM projects ORDER BY name, id`);
  return rows;
}

async function createProject(input: Record<string, unknown>) {
  const name = readText(input.name, 'Название проекта', 1, 120);
  const description = readText(input.description ?? '', 'Описание', 0, 2000);
  const { rows } = await pool.query(
    `INSERT INTO projects (id, name, description, status)
     VALUES ($1, $2, $3, 'active') RETURNING ${projectColumns}`,
    [randomUUID(), name, description],
  );
  return rows[0];
}

async function updateProject(input: Record<string, unknown>) {
  const id = readId(input.id);
  const name = input.name == null ? null : readText(input.name, 'Название проекта', 1, 120);
  const description = input.description == null
    ? null
    : readText(input.description, 'Описание', 0, 2000);
  const status = input.status == null ? null : readText(input.status, 'Статус проекта', 1, 40);
  if (name === null && description === null && status === null) {
    throw new RequestError(400, 'Укажи хотя бы одно поле для обновления проекта.');
  }
  const { rows } = await pool.query(
    `UPDATE projects
     SET name = COALESCE($2, name),
         description = COALESCE($3, description),
         status = COALESCE($4, status)
     WHERE id = $1 RETURNING ${projectColumns}`,
    [id, name, description, status],
  );
  if (!rows[0]) {
    throw new RequestError(404, 'Проект не найден.');
  }
  return rows[0];
}

async function listTasks(projectId: string) {
  const { rows } = await pool.query(
    `SELECT ${taskColumns} FROM tasks WHERE project_id = $1 ORDER BY title, id`,
    [projectId],
  );
  return rows;
}

async function createTask(input: Record<string, unknown>) {
  const projectId = readId(input.projectId);
  const title = readText(input.title, 'Название задачи', 1, 120);
  const description = readText(input.description ?? '', 'Описание', 0, 2000);
  try {
    const { rows } = await pool.query(
      `INSERT INTO tasks (id, project_id, title, description)
       VALUES ($1, $2, $3, $4) RETURNING ${taskColumns}`,
      [randomUUID(), projectId, title, description],
    );
    return rows[0];
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === '23503') {
      throw new RequestError(404, 'Проект не найден.');
    }
    throw error;
  }
}

async function updateTaskStatus(input: Record<string, unknown>) {
  const id = readId(input.id);
  const status = input.status;
  if (status !== 'TODO' && status !== 'IN_PROGRESS' && status !== 'DONE') {
    throw new RequestError(400, 'Недопустимый статус задачи.');
  }
  const { rows } = await pool.query(
    `UPDATE tasks SET status = $2 WHERE id = $1 RETURNING ${taskColumns}`,
    [id, status],
  );
  if (!rows[0]) {
    throw new RequestError(404, 'Задача не найдена.');
  }
  return rows[0];
}

async function handleRequest(request: IncomingMessage): Promise<unknown> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  switch (`${request.method} ${url.pathname}`) {
    case 'GET /projects':
      return listProjects();
    case 'POST /projects':
      return createProject(await readBody(request));
    case 'PATCH /projects':
      return updateProject(await readBody(request));
    case 'GET /tasks':
      return listTasks(readId(url.searchParams.get('projectId')));
    case 'POST /tasks':
      return createTask(await readBody(request));
    case 'PATCH /tasks':
      return updateTaskStatus(await readBody(request));
    default:
      throw new RequestError(404, 'Операция не найдена.');
  }
}

const migration = await readFile(new URL('./002-tasks.sql', import.meta.url), 'utf8');
await pool.query(migration);

createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    response.end(JSON.stringify(await handleRequest(request)));
  } catch (error) {
    if (error instanceof RequestError) {
      response.writeHead(error.status).end(JSON.stringify({ error: error.message }));
      return;
    }
    console.error('Projects service request failed:', error);
    response.writeHead(503).end(JSON.stringify({ error: 'Projects unavailable' }));
  }
}).listen(port, () => {
  console.log(`Projects service is listening on port ${port}`);
});
