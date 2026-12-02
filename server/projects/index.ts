import { createServer } from 'node:http';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 2000 });
pool.on('error', (error) => console.error('PostgreSQL connection error:', error));

const port = Number(process.env.PORT ?? 4001);

createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (request.url !== '/projects') {
    response.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
    return;
  }
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET');
    response.writeHead(405).end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  try {
    const { rows } = await pool.query(
      'SELECT id, name, description, status, members FROM projects ORDER BY name, id',
    );
    response.end(JSON.stringify(rows));
  } catch (error) {
    console.error('Could not read projects:', error);
    response.writeHead(503).end(JSON.stringify({ error: 'Projects unavailable' }));
  }
}).listen(port, () => {
  console.log(`Projects service is listening on port ${port}`);
});
