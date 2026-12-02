import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { GraphQLError } from 'graphql';
import { createSchema, createYoga } from 'graphql-yoga';

const projectsUrl = process.env.PROJECTS_SERVICE_URL ?? 'http://127.0.0.1:4001';
const usersUrl = process.env.USERS_SERVICE_URL ?? 'http://127.0.0.1:4002';
const port = Number(process.env.PORT ?? 4000);

type User = { id: string; name: string; email: string };
type Context = { currentUser: () => Promise<User> };
type Service = 'users' | 'projects';

const errorCodes: Record<number, string> = {
  400: 'BAD_USER_INPUT',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
};

async function call<T>(service: Service, path: string, init?: RequestInit): Promise<T> {
  const base = service === 'users' ? usersUrl : projectsUrl;
  try {
    const response = await fetch(new URL(path, base), { ...init, signal: AbortSignal.timeout(3000) });
    const errorCode = errorCodes[response.status];
    if (errorCode) {
      const { error } = await response.json() as { error: string };
      throw new GraphQLError(error, { extensions: { code: errorCode } });
    }
    if (!response.ok) {
      throw new Error(`Upstream returned ${response.status}`);
    }
    return await response.json() as T;
  } catch (error) {
    if (error instanceof GraphQLError) {
      throw error;
    }
    console.error(`${service} service request failed:`, error);
    const message = service === 'users'
      ? 'Сервис пользователей временно недоступен.'
      : 'Сервис проектов временно недоступен.';
    throw new GraphQLError(message, { extensions: { code: 'SERVICE_UNAVAILABLE' } });
  }
}

function json(method: string, body: object, headers?: Record<string, string>): RequestInit {
  return {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function projects(userId: string, path: string, method = 'GET', body?: object): Promise<unknown> {
  const headers = { 'x-user-id': userId };
  return call('projects', path, body ? json(method, body, headers) : { method, headers });
}

const schema = createSchema({
  typeDefs: readFileSync(new URL('./schema.graphql', import.meta.url), 'utf8'),
  resolvers: {
    Query: {
      me: (_: unknown, _args: unknown, context: Context) => context.currentUser(),
      projects: async (_: unknown, _args: unknown, context: Context) =>
        projects((await context.currentUser()).id, '/projects'),
      tasks: async (_: unknown, { projectId }: { projectId: string }, context: Context) =>
        projects((await context.currentUser()).id, `/tasks?projectId=${encodeURIComponent(projectId)}`),
      projectMembers: async (_: unknown, { projectId }: { projectId: string }, context: Context) =>
        projects((await context.currentUser()).id, `/members?projectId=${encodeURIComponent(projectId)}`),
    },
    Mutation: {
      login: (_: unknown, args: { email: string; password: string }) =>
        call('users', '/login', json('POST', args)),
      createProject: async (_: unknown, { input }: { input: object }, context: Context) => {
        const { id, name, email } = await context.currentUser();
        return projects(id, '/projects', 'POST', { ...input, ownerName: name, ownerEmail: email });
      },
      updateProject: async (_: unknown, { id, input }: { id: string; input: object }, context: Context) =>
        projects((await context.currentUser()).id, '/projects', 'PATCH', { ...input, id }),
      addProjectMember: async (
        _: unknown, { projectId, email }: { projectId: string; email: string }, context: Context,
      ) => {
        const user = await context.currentUser();
        await projects(user.id, `/owner?projectId=${encodeURIComponent(projectId)}`);
        const member = await call<User>('users', `/users?email=${encodeURIComponent(email)}`);
        return projects(user.id, '/members', 'POST', {
          projectId, memberId: member.id, name: member.name, email: member.email,
        });
      },
      createTask: async (_: unknown, { input }: { input: object }, context: Context) =>
        projects((await context.currentUser()).id, '/tasks', 'POST', input),
      updateTaskStatus: async (
        _: unknown, { id, status }: { id: string; status: string }, context: Context,
      ) => projects((await context.currentUser()).id, '/tasks', 'PATCH', { id, status }),
    },
  },
});

createServer(createYoga({
  schema,
  context: ({ request }): Context => {
    let user: Promise<User> | undefined;
    return {
      currentUser() {
        const authorization = request.headers.get('authorization') ?? '';
        user ??= call<User>('users', '/session', { headers: { authorization } });
        return user;
      },
    };
  },
})).listen(port, () => {
  console.log(`GraphQL gateway is listening on port ${port}`);
});
