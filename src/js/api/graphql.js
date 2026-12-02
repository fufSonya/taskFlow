const projectFields = "id name description status members role";
const taskFields = "id projectId title description status assigneeId";

export class GraphQLError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

async function request(query, variables = {}, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  let result;
  try {
    response = await window.fetch("/graphql", {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    result = await response.json();
  } catch {
    throw new Error(
      "Сервер недоступен. Проверьте запуск сервисов и повторите попытку.",
    );
  }

  const error = result.errors?.[0];
  if (error) throw new GraphQLError(error.message, error.extensions?.code);
  if (!response.ok || !result.data)
    throw new Error("Не удалось получить данные с сервера.");
  return result.data;
}

export async function login(email, password) {
  const data = await request(
    `mutation ($email: String!, $password: String!) {
      login(email: $email, password: $password) { token user { id name email } }
    }`,
    { email, password },
  );
  return data.login;
}

export function getWorkspace(token) {
  return request(
    `query { me { id name email } projects { ${projectFields} } }`,
    {},
    token,
  );
}

export function getProjectDetails(token, projectId) {
  return request(
    `query ($projectId: ID!) {
      projectMembers(projectId: $projectId) { id name email role }
      tasks(projectId: $projectId) { ${taskFields} }
    }`,
    { projectId },
    token,
  );
}

export async function createProject(token, input) {
  const data = await request(
    `mutation ($input: CreateProjectInput!) { createProject(input: $input) { ${projectFields} } }`,
    { input },
    token,
  );
  return data.createProject;
}

export async function updateProject(token, id, input) {
  const data = await request(
    `mutation ($id: ID!, $input: UpdateProjectInput!) {
      updateProject(id: $id, input: $input) { ${projectFields} }
    }`,
    { id, input },
    token,
  );
  return data.updateProject;
}

export async function addProjectMember(token, projectId, email) {
  const data = await request(
    `mutation ($projectId: ID!, $email: String!) {
      addProjectMember(projectId: $projectId, email: $email) { id name email role }
    }`,
    { projectId, email },
    token,
  );
  return data.addProjectMember;
}

export async function createTask(token, input) {
  const data = await request(
    `mutation ($input: CreateTaskInput!) { createTask(input: $input) { ${taskFields} } }`,
    { input },
    token,
  );
  return data.createTask;
}

export async function updateTaskStatus(token, id, status) {
  const data = await request(
    `mutation ($id: ID!, $status: TaskStatus!) {
      updateTaskStatus(id: $id, status: $status) { ${taskFields} }
    }`,
    { id, status },
    token,
  );
  return data.updateTaskStatus;
}
