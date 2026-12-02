import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import pg from 'pg';
import { readBody, RequestError } from '../http.ts';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}
const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 2000 });
pool.on('error', (error) => console.error('Accounts database error:', error));
const port = Number(process.env.PORT ?? 4002);
const deriveKey = promisify(scrypt);
const userColumns = 'id, email, name';

const demoUsers = [
  ['00000000-0000-4000-8000-000000000101', 'lead@taskflow.test', 'Руководитель', 'Lead-Demo-2026'],
  ['00000000-0000-4000-8000-000000000102', 'member@taskflow.test', 'Участник', 'Member-Demo-2026'],
];

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(password, salt, 64) as Buffer;
  return `${salt}:${key.toString('hex')}`;
}

async function checkPassword(password: string, hash: string): Promise<boolean> {
  const [salt, encodedKey] = hash.split(':');
  const key = await deriveKey(password, salt, 64) as Buffer;
  return timingSafeEqual(key, Buffer.from(encodedKey, 'hex'));
}

async function login(input: Record<string, unknown>) {
  const { email, password } = input;
  if (typeof email !== 'string' || typeof password !== 'string' ||
      email.length > 254 || password.length > 128) {
    throw new RequestError(400, 'Укажи email и пароль.');
  }
  const { rows } = await pool.query(
    `SELECT ${userColumns}, password_hash FROM accounts.users WHERE email = $1`,
    [email.trim().toLowerCase()],
  );
  const account = rows[0];
  const passwordMatches = await checkPassword(password, account?.password_hash ?? dummyHash);
  if (!account || !passwordMatches) {
    throw new RequestError(401, 'Неверный email или пароль.');
  }
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO accounts.sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + interval '8 hours')`,
    [hashToken(token), account.id],
  );
  return { token, user: { id: account.id, email: account.email, name: account.name } };
}

async function session(authorization: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!token) {
    throw new RequestError(401, 'Войди в систему.');
  }
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.name FROM accounts.sessions AS s
     JOIN accounts.users AS u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  if (!rows[0]) {
    throw new RequestError(401, 'Сессия истекла или не найдена.');
  }
  return rows[0];
}

async function findUser(email: string | null) {
  if (!email || email.length > 254) {
    throw new RequestError(400, 'Укажи email участника.');
  }
  const { rows } = await pool.query(
    `SELECT ${userColumns} FROM accounts.users WHERE email = $1`,
    [email.trim().toLowerCase()],
  );
  if (!rows[0]) {
    throw new RequestError(404, 'Пользователь не найден.');
  }
  return rows[0];
}

await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
for (const [id, email, name, password] of demoUsers) {
  await pool.query(
    `INSERT INTO accounts.users (id, email, name, password_hash)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [id, email, name, await hashPassword(password)],
  );
}
const dummyHash = await hashPassword(randomBytes(32).toString('hex'));

createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    let result;
    switch (`${request.method} ${url.pathname}`) {
      case 'POST /login':
        result = await login(await readBody(request));
        break;
      case 'GET /session':
        result = await session(request.headers.authorization);
        break;
      case 'GET /users':
        result = await findUser(url.searchParams.get('email'));
        break;
      default:
        throw new RequestError(404, 'Операция не найдена.');
    }
    response.end(JSON.stringify(result));
  } catch (error) {
    if (error instanceof RequestError) {
      response.writeHead(error.status).end(JSON.stringify({ error: error.message }));
      return;
    }
    console.error('Users service request failed:', error);
    response.writeHead(503).end(JSON.stringify({ error: 'Users unavailable' }));
  }
}).listen(port, () => {
  console.log(`Users service is listening on port ${port}`);
});
