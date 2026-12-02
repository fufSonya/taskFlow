import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { GraphQLError } from 'graphql';
import { createSchema, createYoga } from 'graphql-yoga';

const projectsUrl = process.env.PROJECTS_SERVICE_URL ?? 'http://127.0.0.1:4001';
const port = Number(process.env.PORT ?? 4000);

async function callProjects(path: string, method = 'GET', body?: object): Promise<unknown> {
  try {
    const response = await fetch(new URL(path, projectsUrl), {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (response.status === 400 || response.status === 404) {
      const { error } = await response.json() as { error: string };
      throw new GraphQLError(error, {
        extensions: { code: response.status === 404 ? 'NOT_FOUND' : 'BAD_USER_INPUT' },
      });
    }
    if (!response.ok) {
      throw new Error(`Projects service returned ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof GraphQLError) {
      throw error;
    }
    console.error('Projects service request failed:', error);
    throw new GraphQLError('Сервис проектов временно недоступен.', {
      extensions: { code: 'PROJECTS_UNAVAILABLE' },
    });
  }
}

const schema = createSchema({
  typeDefs: readFileSync(new URL('./schema.graphql', import.meta.url), 'utf8'),
  resolvers: {
    Query: {
      projects: () => callProjects('/projects'),
      tasks: (_: unknown, { projectId }: { projectId: string }) =>
        callProjects(`/tasks?projectId=${encodeURIComponent(projectId)}`),
    },
    Mutation: {
      createProject: (_: unknown, { input }: { input: object }) =>
        callProjects('/projects', 'POST', input),
      updateProject: (_: unknown, { id, input }: { id: string; input: object }) =>
        callProjects('/projects', 'PATCH', { ...input, id }),
      createTask: (_: unknown, { input }: { input: object }) =>
        callProjects('/tasks', 'POST', input),
      updateTaskStatus: (_: unknown, { id, status }: { id: string; status: string }) =>
        callProjects('/tasks', 'PATCH', { id, status }),
    },
  },
});

createServer(createYoga({ schema })).listen(port, () => {
  console.log(`GraphQL gateway is listening on port ${port}`);
});
