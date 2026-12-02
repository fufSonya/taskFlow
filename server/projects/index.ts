import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import pg from 'pg';
import { readBody, RequestError } from '../http.ts';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 2000 });
pool.on('error', (error) => console.error('PostgreSQL connection error:', error));

const port = Number(process.env.PORT ?? 4001);
const projectColumns = `p.id, p.name, p.description, p.status,
  (SELECT count(*)::int FROM project_members AS m WHERE m.project_id = p.id) AS members`;
const taskColumns = 'id, project_id AS "projectId", title, description, status, assignee_id AS "assigneeId"';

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

async function requireMembership(projectId: string, userId: string, ownerOnly = false) {
  const { rows } = await pool.query(
    'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2',
    [projectId, userId],
  );
  const role = rows[0]?.role;
  if (!role || (ownerOnly && role !== 'OWNER')) {
    throw new RequestError(403, 'У тебя нет прав на эту операцию в проекте.');
  }
  return role;
}

async function listProjects(userId: string) {
  const { rows } = await pool.query(
    `SELECT ${projectColumns}, m.role
     FROM projects AS p JOIN project_members AS m ON m.project_id = p.id
     WHERE m.user_id = $1 ORDER BY p.name, p.id`,
    [userId],
  );
  return rows;
}

async function createProject(input: Record<string, unknown>, userId: string) {
  const name = readText(input.name, 'Название проекта', 1, 120);
  const description = readText(input.description ?? '', 'Описание', 0, 2000);
  const ownerName = readText(input.ownerName, 'Имя руководителя', 1, 120);
  const ownerEmail = readText(input.ownerEmail, 'Email руководителя', 1, 254);
  const { rows } = await pool.query(
    `WITH project AS (
       INSERT INTO projects (id, name, description, status)
       VALUES ($1, $2, $3, 'active') RETURNING id, name, description, status
     )
     INSERT INTO project_members (project_id, user_id, name, email, role)
     SELECT id, $4, $5, $6, 'OWNER' FROM project
     RETURNING project_id AS id`,
    [randomUUID(), name, description, userId, ownerName, ownerEmail],
  );
  return { id: rows[0].id, name, description, status: 'active', members: 1, role: 'OWNER' };
}

async function listMembers(projectId: string, userId: string) {
  await requireMembership(projectId, userId);
  const { rows } = await pool.query(
    `SELECT user_id AS id, name, email, role FROM project_members
     WHERE project_id = $1 ORDER BY role = 'OWNER' DESC, name, user_id`,
    [projectId],
  );
  return rows;
}

async function addMember(input: Record<string, unknown>, userId: string) {
  const projectId = readId(input.projectId);
  await requireMembership(projectId, userId, true);
  const memberId = readId(input.memberId);
  const name = readText(input.name, 'Имя участника', 1, 120);
  const email = readText(input.email, 'Email участника', 1, 254);
  const { rows } = await pool.query(
    `INSERT INTO project_members (project_id, user_id, name, email, role)
     VALUES ($1, $2, $3, $4, 'MEMBER')
     ON CONFLICT (project_id, user_id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email
     RETURNING user_id AS id, name, email, role`,
    [projectId, memberId, name, email],
  );
  return rows[0];
}

async function updateProject(input: Record<string, unknown>, userId: string) {
  const id = readId(input.id);
  await requireMembership(id, userId, true);
  const name = input.name == null ? null : readText(input.name, 'Название проекта', 1, 120);
  const description = input.description == null
    ? null
    : readText(input.description, 'Описание', 0, 2000);
  const status = input.status == null ? null : readText(input.status, 'Статус проекта', 1, 40);
  if (name === null && description === null && status === null) {
    throw new RequestError(400, 'Укажи хотя бы одно поле для обновления проекта.');
  }
  const { rows } = await pool.query(
    `UPDATE projects AS p
     SET name = COALESCE($2, name),
         description = COALESCE($3, description),
         status = COALESCE($4, status)
     WHERE p.id = $1 RETURNING ${projectColumns}, 'OWNER' AS role`,
    [id, name, description, status],
  );
  if (!rows[0]) {
    throw new RequestError(404, 'Проект не найден.');
  }
  return rows[0];
}

async function listTasks(projectId: string, userId: string) {
  await requireMembership(projectId, userId);
  const { rows } = await pool.query(
    `SELECT ${taskColumns} FROM tasks WHERE project_id = $1 ORDER BY title, id`,
    [projectId],
  );
  return rows;
}

async function createTask(input: Record<string, unknown>, userId: string) {
  const projectId = readId(input.projectId);
  await requireMembership(projectId, userId, true);
  const assigneeId = input.assigneeId == null ? null : readId(input.assigneeId);
  if (assigneeId) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2',
      [projectId, assigneeId],
    );
    if (!rowCount) {
      throw new RequestError(400, 'Исполнитель должен быть участником проекта.');
    }
  }
  const title = readText(input.title, 'Название задачи', 1, 120);
  const description = readText(input.description ?? '', 'Описание', 0, 2000);
  try {
    const { rows } = await pool.query(
      `INSERT INTO tasks (id, project_id, title, description, assignee_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${taskColumns}`,
      [randomUUID(), projectId, title, description, assigneeId],
    );
    return rows[0];
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === '23503') {
      throw new RequestError(404, 'Проект не найден.');
    }
    throw error;
  }
}

async function updateTaskStatus(input: Record<string, unknown>, userId: string) {
  const id = readId(input.id);
  const status = input.status;
  if (status !== 'TODO' && status !== 'IN_PROGRESS' && status !== 'DONE') {
    throw new RequestError(400, 'Недопустимый статус задачи.');
  }
  const { rows } = await pool.query(
    `UPDATE tasks AS t SET status = $2
     WHERE t.id = $1 AND EXISTS (
       SELECT 1 FROM project_members AS m WHERE m.project_id = t.project_id AND m.user_id = $3
       AND (m.role = 'OWNER' OR t.assignee_id = m.user_id)
     )
     RETURNING ${taskColumns}`,
    [id, status, userId],
  );
  if (!rows[0]) {
    throw new RequestError(403, 'У тебя нет прав менять статус этой задачи.');
  }
  return rows[0];
}

async function handleRequest(request: IncomingMessage): Promise<unknown> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const userId = readId(request.headers['x-user-id']);
  switch (`${request.method} ${url.pathname}`) {
    case 'GET /projects':
      return listProjects(userId);
    case 'POST /projects':
      return createProject(await readBody(request), userId);
    case 'PATCH /projects':
      return updateProject(await readBody(request), userId);
    case 'GET /owner':
      return requireMembership(readId(url.searchParams.get('projectId')), userId, true);
    case 'GET /members':
      return listMembers(readId(url.searchParams.get('projectId')), userId);
    case 'POST /members':
      return addMember(await readBody(request), userId);
    case 'GET /tasks':
      return listTasks(readId(url.searchParams.get('projectId')), userId);
    case 'POST /tasks':
      return createTask(await readBody(request), userId);
    case 'PATCH /tasks':
      return updateTaskStatus(await readBody(request), userId);
    default:
      throw new RequestError(404, 'Операция не найдена.');
  }
}

for (const filename of ['002-tasks.sql', '003-members.sql']) {
  await pool.query(await readFile(new URL(filename, import.meta.url), 'utf8'));
}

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
