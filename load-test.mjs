#!/usr/bin/env node

/**
 * Reproducible, local-only TaskFlow API load test.
 * Run from the TaskFlow repository to collect Git and Docker metadata.
 * No npm dependencies; Node.js 20 or newer.
 */
import { createWriteStream, constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

const SCRIPT_VERSION = '1.0.0';
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const TASK_COUNT = 10;
const WARMUP_COUNT = 5;
const BASELINE_REQUESTS = 100;
const NFR_LIMIT_MS = 1000;
const execFileAsync = promisify(execFile);

const TASK_QUERY = `query TaskList($projectId: ID!) {
  tasks(projectId: $projectId) {
    id
    title
    status
  }
}`;

const LOGIN = `mutation Login($email: String!, $password: String!) {
  login(email: $email, password: $password) { token user { id } }
}`;
const CREATE_PROJECT = `mutation CreateProject($input: CreateProjectInput!) {
  createProject(input: $input) { id name role }
}`;
const ADD_MEMBER = `mutation AddMember($projectId: ID!, $email: String!) {
  addProjectMember(projectId: $projectId, email: $email) { id role }
}`;
const CREATE_TASK = `mutation CreateTask($input: CreateTaskInput!) {
  createTask(input: $input) { id title status }
}`;

class TestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TestError';
  }
}

function numericValues(values) {
  if (!Array.isArray(values) || values.some((value) =>
    typeof value !== 'number' || !Number.isFinite(value))) {
    throw new TypeError('Expected an array of finite numbers.');
  }
  return values;
}

/** Nearest-rank percentile. p is in [0, 1]; p=0 returns the minimum. */
export function percentile(values, p) {
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError('p must be between 0 and 1.');
  }
  numericValues(values);
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

/** Millisecond values are kept at their original precision in JSON. */
export function summarizeDurations(values) {
  numericValues(values);
  if (values.length === 0) {
    return { count: 0, min: null, mean: null, p50: null, p95: null, p99: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  return {
    count: sorted.length,
    min: sorted[0],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
  };
}

/** Exact fixture comparison; task order is deliberately irrelevant. */
export function validateTasks(data, expectedTasks) {
  const validTask = (task) => task !== null && typeof task === 'object' &&
    !Array.isArray(task) && typeof task.id === 'string' && task.id.length > 0 &&
    typeof task.title === 'string' && typeof task.status === 'string';
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !Array.isArray(data.tasks) || !Array.isArray(expectedTasks) ||
      data.tasks.length !== expectedTasks.length ||
      expectedTasks.some((task) => !validTask(task))) return false;
  const expected = new Map(expectedTasks.map((task) => [task.id, task]));
  if (expected.size !== expectedTasks.length) return false;
  const seen = new Set();
  for (const task of data.tasks) {
    if (!validTask(task) || seen.has(task.id)) return false;
    const match = expected.get(task.id);
    if (!match || task.title !== match.title || task.status !== match.status) return false;
    seen.add(task.id);
  }
  return seen.size === expected.size;
}

function usage() {
  return `Нагрузочная проверка TaskFlow — Node.js 20+

Запуск:
  node load-test.mjs [параметры]

По умолчанию: baseline (2 клиента × 100 запросов), затем 2, 5 и 10
виртуальных клиентов по 30 секунд. Перед каждой серией — по 5 прогревочных
запросов на клиента. Используются две учётные записи, а не 10 пользователей.

Параметры:
  --baseline-only       Только проверка НФТ-05: 2 × 100 запросов.
  --seconds N           Длительность каждого дополнительного профиля, 1–120.
  --url URL             HTTP API на loopback; по умолчанию
                        http://127.0.0.1:4000/graphql.
  --out DIR             Каталог результатов (должен не содержать старых результатов).
  --timeout-ms N        Тайм-аут запроса, 100–60000 мс; по умолчанию 10000.
  --help                Эта справка.

Учётные данные можно заменить переменными окружения:
  TASKFLOW_LEAD_EMAIL, TASKFLOW_LEAD_PASSWORD,
  TASKFLOW_MEMBER_EMAIL, TASKFLOW_MEMBER_PASSWORD.

Тест создаёт отдельный проект и 10 задач. Он не удаляет данные и не очищает БД.
Ctrl+C прерывает запросы и сохраняет частичные результаты со статусом INCOMPLETE.
Коды завершения: 0 — полный запуск без ошибок, НФТ-05 выполнено;
1 — измеренный отказ/ошибки; 2 — подготовка не удалась или запуск не завершён.
`;
}

function parseOptions(args) {
  const options = {
    baselineOnly: false,
    seconds: 30,
    url: 'http://127.0.0.1:4000/graphql',
    out: resolve('load-results', `run-${new Date().toISOString().replace(/[:.]/g, '-')}`),
    timeoutMs: 10000,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help') { options.help = true; continue; }
    if (argument === '--baseline-only') { options.baselineOnly = true; continue; }
    const separator = argument.indexOf('=');
    const key = separator < 0 ? argument : argument.slice(0, separator);
    if (!['--seconds', '--url', '--out', '--timeout-ms'].includes(key)) {
      throw new TestError(`Неизвестный параметр: ${key}`);
    }
    const value = separator < 0 ? args[++index] : argument.slice(separator + 1);
    if (!value || value.startsWith('--')) throw new TestError(`Не задано значение ${key}.`);
    if (key === '--seconds') options.seconds = Number(value);
    if (key === '--timeout-ms') options.timeoutMs = Number(value);
    if (key === '--out') options.out = resolve(value);
    if (key === '--url') options.url = value;
  }
  if (!Number.isInteger(options.seconds) || options.seconds < 1 || options.seconds > 120) {
    throw new TestError('--seconds должен быть целым числом от 1 до 120.');
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 60000) {
    throw new TestError('--timeout-ms должен быть целым числом от 100 до 60000.');
  }
  let url;
  try { url = new URL(options.url); } catch { throw new TestError('Некорректный --url.'); }
  if (url.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase()) ||
      url.username || url.password) {
    throw new TestError('Разрешён только HTTP URL на localhost, 127.0.0.1 или [::1], без логина и пароля в URL.');
  }
  if (url.hash) throw new TestError('URL API не должен содержать фрагмент #.');
  options.url = url.href;
  return options;
}

function errorCode(value, fallback) {
  return typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : fallback;
}

/** No server-provided error messages, credentials, or tokens enter result logs. */
async function graphql(config, query, variables, token, signal) {
  const body = JSON.stringify({ query, variables });
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  let timedOut = false;
  const stop = () => controller.abort();
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, config.timeoutMs);
  timeout.unref?.();
  let response;
  let parsed;
  let durationMs;
  const started = performance.now();
  try {
    response = await fetch(config.url, {
      method: 'POST', headers, body, signal: controller.signal, redirect: 'error',
    });
    try {
      parsed = await response.json();
      durationMs = performance.now() - started;
    } catch (error) {
      durationMs = performance.now() - started;
      if (timedOut || signal.aborted) throw error;
      return {
        started, durationMs, httpStatus: response.status, success: false,
        errorKind: response.ok ? 'json' : 'http',
        errorCode: response.ok ? 'INVALID_JSON' : `HTTP_${response.status}`,
      };
    }
    // Checks below are outside the measured fetch + JSON parsing interval.
    if (!response.ok) return {
      started, durationMs, httpStatus: response.status, success: false,
      errorKind: 'http', errorCode: `HTTP_${response.status}`,
    };
    if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) return {
      started, durationMs, httpStatus: response.status, success: false,
      errorKind: 'graphql', errorCode: errorCode(parsed.errors[0]?.extensions?.code, 'GRAPHQL_ERROR'),
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        ('errors' in parsed && !Array.isArray(parsed.errors)) ||
        !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) return {
      started, durationMs, httpStatus: response.status, success: false,
      errorKind: 'payload', errorCode: 'INVALID_GRAPHQL_PAYLOAD',
    };
    return { started, durationMs, httpStatus: response.status, success: true, data: parsed.data };
  } catch (error) {
    return {
      started, durationMs: performance.now() - started,
      httpStatus: response?.status ?? null, success: false,
      errorKind: signal.aborted ? 'interrupted' : timedOut ? 'timeout' : 'network',
      errorCode: signal.aborted ? 'INTERRUPTED' : timedOut ? 'REQUEST_TIMEOUT' :
        errorCode(error?.cause?.code, 'NETWORK_ERROR'),
    };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
  }
}

async function requiredQuery(run, label, query, variables, token) {
  if (run.signal.aborted) throw new TestError('Запуск прерван.');
  const result = await graphql(run.config, query, variables, token, run.signal);
  if (!result.success) throw new TestError(`${label}: ${result.errorKind}/${result.errorCode}.`);
  return result.data;
}

function accountCredentials() {
  return {
    OWNER: {
      email: process.env.TASKFLOW_LEAD_EMAIL ?? 'lead@taskflow.test',
      password: process.env.TASKFLOW_LEAD_PASSWORD ?? 'Lead-Demo-2026',
    },
    MEMBER: {
      email: process.env.TASKFLOW_MEMBER_EMAIL ?? 'member@taskflow.test',
      password: process.env.TASKFLOW_MEMBER_PASSWORD ?? 'Member-Demo-2026',
    },
  };
}

async function login(run, credentials, role) {
  const data = await requiredQuery(run, `Вход ${role}`, LOGIN, credentials);
  if (typeof data.login?.token !== 'string' || data.login.token.length === 0 ||
      typeof data.login?.user?.id !== 'string' || data.login.user.id.length === 0) {
    throw new TestError(`Вход ${role}: неожиданный формат ответа.`);
  }
  return { token: data.login.token, userId: data.login.user.id };
}

async function prepareFixture(run, credentials) {
  console.log('Подготовка: вход двух пользователей, отдельный проект и десять задач.');
  const owner = await login(run, credentials.OWNER, 'OWNER');
  const member = await login(run, credentials.MEMBER, 'MEMBER');
  if (owner.userId === member.userId) throw new TestError('Для теста нужны две разные учётные записи.');
  const name = `Load test ${run.startedAt}`;
  const projectData = await requiredQuery(run, 'Создание проекта', CREATE_PROJECT, {
    input: { name, description: `TaskFlow load test ${SCRIPT_VERSION}; run ${run.runId}` },
  }, owner.token);
  if (typeof projectData.createProject?.id !== 'string' || projectData.createProject.role !== 'OWNER') {
    throw new TestError('Создание проекта: неожиданный формат ответа.');
  }
  run.fixture = {
    run_id: run.runId,
    created_at: new Date().toISOString(),
    project: { id: projectData.createProject.id, name },
    accounts: { OWNER: { id: owner.userId }, MEMBER: { id: member.userId } },
    tasks: [],
    complete: false,
    cleanup: 'Не выполняется: текущий API не предоставляет удаление проекта и задач.',
  };
  const memberData = await requiredQuery(run, 'Добавление участника', ADD_MEMBER, {
    projectId: run.fixture.project.id, email: credentials.MEMBER.email,
  }, owner.token);
  if (memberData.addProjectMember?.id !== member.userId || memberData.addProjectMember.role !== 'MEMBER') {
    throw new TestError('Добавление участника: ожидается роль MEMBER у второй учётной записи.');
  }
  for (let index = 1; index <= TASK_COUNT; index += 1) {
    const title = `load-task-${String(index).padStart(2, '0')}`;
    const taskData = await requiredQuery(run, `Создание задачи ${index}`, CREATE_TASK, {
      input: { projectId: run.fixture.project.id, title, description: '', assigneeId: member.userId },
    }, owner.token);
    const task = taskData.createTask;
    if (!task || typeof task.id !== 'string' || !task.id || task.title !== title || task.status !== 'TODO' ||
        run.fixture.tasks.some((existing) => existing.id === task.id)) {
      throw new TestError(`Создание задачи ${index}: неожиданные данные.`);
    }
    run.fixture.tasks.push({ id: task.id, title: task.title, status: task.status });
  }
  run.fixture.complete = true;
  console.log(`Проект подготовлен: ${run.fixture.project.id}. Подготовка не входит в измерения.`);
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

class MeasurementWriter {
  constructor(path) {
    this.error = null;
    this.stream = createWriteStream(path, { flags: 'wx', encoding: 'utf8' });
    this.stream.setMaxListeners(32);
    this.stream.on('error', (error) => { this.error = error; });
  }

  async write(values) {
    if (this.error) throw this.error;
    if (!this.stream.write(`${values.map(csvCell).join(',')}\n`)) await once(this.stream, 'drain');
    if (this.error) throw this.error;
  }

  async close() {
    this.stream.end();
    await finished(this.stream);
  }
}

function newPhase(name, plannedRequests = null, plannedSeconds = null) {
  return {
    name, planned_requests: plannedRequests, planned_duration_seconds: plannedSeconds,
    started_at: null, finished_at: null, actual_duration_seconds: null,
    started_requests: 0, completed_requests: 0, successful_requests: 0,
    errors: { http: 0, graphql: 0, json: 0, network: 0, timeout: 0, payload: 0, interrupted: 0 },
    error_codes: {}, http_status_counts: {}, client_counts: {},
    durations_ms: { all: [], successful: [] },
  };
}

async function recordRequest(run, stage, phase, client, requestIndex) {
  phase.started_requests += 1;
  const clientCount = phase.client_counts[client.id];
  clientCount.started += 1;
  const result = await graphql(run.config, TASK_QUERY, { projectId: run.fixture.project.id },
    client.token, run.signal);
  if (result.success && !validateTasks(result.data, run.fixture.tasks)) {
    result.success = false;
    result.errorKind = 'payload';
    result.errorCode = 'TASKS_MISMATCH';
  }
  phase.completed_requests += 1;
  clientCount.completed += 1;
  phase.durations_ms.all.push(result.durationMs);
  if (result.httpStatus !== null) {
    const key = String(result.httpStatus);
    phase.http_status_counts[key] = (phase.http_status_counts[key] ?? 0) + 1;
  }
  if (result.success) {
    phase.successful_requests += 1;
    clientCount.successful += 1;
    phase.durations_ms.successful.push(result.durationMs);
  } else {
    phase.errors[result.errorKind] += 1;
    phase.error_codes[result.errorCode] = (phase.error_codes[result.errorCode] ?? 0) + 1;
  }
  // Streaming and backpressure happen after the request interval was recorded.
  await run.writer.write([
    stage.name, phase.name, client.id, client.role, requestIndex,
    (result.started - run.startedMonotonic).toFixed(6), result.durationMs.toFixed(6),
    result.httpStatus, result.success, result.errorKind ?? '', result.errorCode ?? '',
  ]);
  return result.success;
}

async function runPhase(run, stage, phase, clients, requestsPerClient) {
  phase.started_at = new Date().toISOString();
  const started = performance.now();
  const deadline = phase.planned_duration_seconds === null ? null :
    started + phase.planned_duration_seconds * 1000;
  let warmupFailed = false;
  let writerFailed = false;
  for (const client of clients) {
    phase.client_counts[client.id] = { role: client.role, started: 0, completed: 0, successful: 0 };
  }
  const outcomes = await Promise.allSettled(clients.map(async (client) => {
    let index = 0;
    while (!run.signal.aborted && !warmupFailed && !writerFailed &&
        (deadline === null ? index < requestsPerClient : performance.now() < deadline)) {
      index += 1;
      try {
        const ok = await recordRequest(run, stage, phase, client, index);
        if (phase.name === 'warmup' && !ok) warmupFailed = true;
      } catch (error) {
        writerFailed = true;
        run.controller.abort();
        throw error;
      }
    }
  }));
  phase.actual_duration_seconds = (performance.now() - started) / 1000;
  phase.finished_at = new Date().toISOString();
  if (outcomes.some((outcome) => outcome.status === 'rejected')) {
    throw new TestError('Не удалось записать CSV измерений.');
  }
  if (run.signal.aborted) throw new TestError('Запуск прерван; сохранены завершённые и отменённые запросы.');
  if (warmupFailed) throw new TestError(`Прогрев ${stage.name} завершился с ошибкой. Измеряемая серия не начата.`);
}

async function runStage(run, definition, credentials) {
  const stage = {
    ...definition,
    status: 'INCOMPLETE', started_at: new Date().toISOString(), finished_at: null,
    accounts: 2, clients: [],
    warmup: newPhase('warmup', definition.virtual_clients * WARMUP_COUNT),
    measure: newPhase('measure', definition.kind === 'baseline' ? 200 : null,
      definition.kind === 'profile' ? run.config.seconds : null),
  };
  run.stages.push(stage);
  console.log(`${stage.name}: ${stage.virtual_clients} виртуальных клиентов; отдельные сессии и прогрев.`);
  const clients = [];
  try {
    for (let index = 0; index < stage.virtual_clients; index += 1) {
      const role = index % 2 === 0 ? 'OWNER' : 'MEMBER';
      const session = await login(run, credentials[role], role);
      if (session.userId !== run.fixture.accounts[role].id) {
        throw new TestError('Учётная запись не совпала с подготовленным проектом.');
      }
      const id = `client-${String(index + 1).padStart(2, '0')}`;
      clients.push({ id, role, token: session.token });
      stage.clients.push({ id, role, user_id: session.userId });
    }
    await runPhase(run, stage, stage.warmup, clients, WARMUP_COUNT);
    // The awaited warmup is a common barrier for all virtual clients.
    console.log(`${stage.name}: измерения — ${stage.kind === 'baseline' ? 'по 100 запросов' : `${run.config.seconds} с`}.`);
    await runPhase(run, stage, stage.measure, clients, BASELINE_REQUESTS);
    stage.status = 'COMPLETE';
    const stats = summarizeDurations(stage.measure.durations_ms.all);
    console.log(`${stage.name}: ${stage.measure.completed_requests} запросов; ошибок ${errorCount(stage.measure)}; ` +
      `p95 ${number(stats.p95)} мс; ${number(rate(stage.measure))} запросов/с.`);
  } finally {
    stage.finished_at = new Date().toISOString();
  }
}

function number(value) {
  return value === null || value === undefined ? 'н/д' : Number(value).toFixed(3);
}

function errorCount(phase) {
  return Object.values(phase.errors).reduce((total, count) => total + count, 0);
}

function rate(phase) {
  return phase.actual_duration_seconds > 0 ? phase.completed_requests / phase.actual_duration_seconds : null;
}

function describePhase(phase) {
  const { durations_ms, ...details } = phase;
  return {
    ...details,
    failed_requests: errorCount(phase),
    requests_per_second: rate(phase),
    statistics_ms: {
      all: summarizeDurations(durations_ms.all),
      successful: summarizeDurations(durations_ms.successful),
    },
  };
}

async function commandMetadata(command, args, signal) {
  try {
    const result = await execFileAsync(command, args, {
      cwd: process.cwd(), timeout: 5000, maxBuffer: 1024 * 1024,
      windowsHide: true, signal,
    });
    return { available: true, value: result.stdout.trim() };
  } catch (error) {
    return {
      available: false,
      reason: signal.aborted ? 'Сбор прерван.' : 'Команда недоступна или завершилась с ошибкой.',
      code: errorCode(error?.code, typeof error?.code === 'number' ? `EXIT_${error.code}` : 'UNAVAILABLE'),
    };
  }
}

async function environmentMetadata(signal) {
  const cpus = os.cpus();
  const commands = {
    git_head: ['git', ['rev-parse', 'HEAD']],
    git_tracked_status: ['git', ['status', '--porcelain', '--untracked-files=no']],
    docker_version: ['docker', ['version', '--format', '{{json .}}']],
    docker_engine_resources: ['docker', ['info', '--format',
      'CPUs={{.NCPU}};MemoryBytes={{.MemTotal}};OSType={{.OSType}};Architecture={{.Architecture}}']],
    compose_version: ['docker', ['compose', 'version', '--short']],
    compose_ps: ['docker', ['compose', 'ps', '--format', 'json']],
    compose_images: ['docker', ['compose', 'images', '--format', 'json']],
    gateway_node: ['docker', ['compose', 'exec', '-T', 'gateway', 'node', '--version']],
    postgresql_version: ['docker', ['compose', 'exec', '-T', 'database', 'psql', '-U', 'taskflow',
      '-d', 'taskflow', '-t', '-A', '-c', 'SELECT version();']],
  };
  const observed = {};
  await Promise.all(Object.entries(commands).map(async ([name, [command, args]]) => {
    observed[name] = await commandMetadata(command, args, signal);
  }));
  return {
    captured_at: new Date().toISOString(),
    client_node: process.version,
    platform: process.platform,
    os: { type: os.type(), release: os.release(), architecture: os.arch() },
    cpu_model: cpus[0]?.model ?? 'недоступно',
    logical_cores: cpus.length,
    total_ram_bytes: os.totalmem(),
    working_directory: process.cwd(),
    note: 'Характеристики относятся к машине генератора нагрузки. Контейнерные версии получены отдельно, если доступны.',
    ...observed,
  };
}

function buildSummary(run, definitions) {
  const complete = !run.failure && !run.interrupted &&
    run.stages.length === definitions.length && run.stages.every((stage) => stage.status === 'COMPLETE');
  const stages = run.stages.map((stage) => ({
    ...stage, warmup: describePhase(stage.warmup), measure: describePhase(stage.measure),
  }));
  const baseline = stages.find((stage) => stage.kind === 'baseline');
  const measured = baseline?.measure;
  const baselineComplete = baseline?.status === 'COMPLETE' &&
    measured.started_requests === 200 && measured.completed_requests === 200 &&
    baseline.warmup.completed_requests === 10 && baseline.warmup.failed_requests === 0;
  const baselinePassed = baselineComplete && measured.failed_requests === 0 &&
    measured.statistics_ms.all.p95 <= NFR_LIMIT_MS;
  const baselineStatus = !baselineComplete ? 'INCOMPLETE' : baselinePassed ? 'PASS' : 'FAIL';
  const totalCompleted = stages.reduce((total, stage) => total + stage.measure.completed_requests, 0);
  const totalErrors = stages.reduce((total, stage) =>
    total + stage.measure.failed_requests + stage.warmup.failed_requests, 0);
  const exitCode = !complete ? 2 : baselinePassed && totalErrors === 0 ? 0 : 1;
  return {
    schema_version: 1,
    script_version: SCRIPT_VERSION,
    run_id: run.runId,
    started_at: run.startedAt,
    finished_at: new Date().toISOString(),
    status: complete ? (exitCode === 0 ? 'PASS' : 'FAIL') : 'INCOMPLETE',
    failure: run.failure,
    interrupted: run.interrupted,
    exit_code: exitCode,
    parameters: {
      url: run.config.url, method: 'POST', baseline_only: run.config.baselineOnly,
      timeout_ms: run.config.timeoutMs, task_count: TASK_COUNT,
      fields: ['id', 'title', 'status'], warmup_requests_per_client: WARMUP_COUNT,
      baseline_clients: 2, baseline_requests_per_client: BASELINE_REQUESTS,
      profile_clients: run.config.baselineOnly ? [] : [2, 5, 10],
      profile_duration_seconds: run.config.seconds, account_count: 2,
      output_directory: run.config.out,
      model: 'closed-loop: один запрос на виртуального клиента, без повторов и пауз',
      role_distribution: 'OWNER, MEMBER, OWNER, MEMBER, ...; отдельная сессия каждого клиента',
      timing: 'performance.now перед fetch и после JSON.parse; проверки содержимого и запись CSV выполняются после фиксации времени',
      percentile: 'nearest-rank: sorted[max(0, ceil(p × N) − 1)], p ∈ [0,1]',
      csv_start_offset_origin: 'Монотонное начало всего запуска, включая подготовку; одинаковое для всех стадий и фаз.',
      csv_order: 'Порядок завершения запросов; request_index начинается с 1 отдельно для каждого клиента и фазы.',
      latency_failure_definition: 'Для неуспешной попытки — время до ответа/ошибки/тайм-аута. Статистика успешных ответов сохранена отдельно.',
      throughput_definition: 'Завершённые попытки / фактическая длительность измеряемой фазы, включая ожидание начатых запросов и запись CSV.',
      redirects: 'Запрещены.',
    },
    fixture: run.fixture ? { project_id: run.fixture.project.id, complete: run.fixture.complete } : null,
    stages,
    total_completed_measured_requests: totalCompleted,
    total_errors_including_warmup: totalErrors,
    baseline_nfr05: {
      status: baselineStatus,
      threshold_ms: NFR_LIMIT_MS,
      expected_requests: 200,
      completed_requests: measured?.completed_requests ?? 0,
      failed_requests: measured?.failed_requests ?? 0,
      p95_all_ms: measured?.statistics_ms.all.p95 ?? null,
      p95_successful_ms: measured?.statistics_ms.successful.p95 ?? null,
      baseline_phase_complete: Boolean(baselineComplete),
      note: 'PASS требует завершённого baseline, 200 попыток, отсутствия ошибок и p95 ≤ 1000 мс. Статус дополнительных профилей не меняет НФТ-05; общий статус запуска оценивается отдельно.',
    },
    artifacts: ['measurements.csv', 'summary.json', 'summary.txt', 'report-fragment.txt',
      'fixture.json', 'request.graphql', 'environment.json', 'load-test.mjs'],
  };
}

function summaryText(summary) {
  const lines = [
    'РЕЗУЛЬТАТ НАГРУЗОЧНОЙ ПРОВЕРКИ TASKFLOW',
    `Запуск: ${summary.run_id}`,
    `API: ${summary.parameters.url}`,
    `Общий статус: ${summary.status}; код завершения: ${summary.exit_code}`,
    `НФТ-05 baseline: ${summary.baseline_nfr05.status}`,
    `Baseline: ${summary.baseline_nfr05.completed_requests}/200 запросов; ошибок ${summary.baseline_nfr05.failed_requests}; p95 ${number(summary.baseline_nfr05.p95_all_ms)} мс.`,
    'Условие: 200 запросов, 0 ошибок, p95 ≤ 1000 мс; percentile nearest-rank.',
    'Виртуальные клиенты используют две учётные записи; у каждого отдельная сессия.',
    '',
  ];
  if (summary.failure) lines.push(`Причина незавершения: ${summary.failure}`, '');
  for (const stage of summary.stages) {
    lines.push(`${stage.name}: ${stage.status}; клиентов ${stage.virtual_clients}`);
    lines.push(`  Прогрев: ${stage.warmup.completed_requests}/${stage.warmup.planned_requests}; ошибок ${stage.warmup.failed_requests}.`);
    lines.push(`  Измерения: ${stage.measure.completed_requests}; успешных ${stage.measure.successful_requests}; ошибок ${stage.measure.failed_requests}.`);
    lines.push(`  Плановая длительность: ${stage.measure.planned_duration_seconds ?? 'по числу запросов'}; фактическая: ${number(stage.measure.actual_duration_seconds)} с; ${number(stage.measure.requests_per_second)} запросов/с.`);
    for (const [label, stats] of [['Все попытки', stage.measure.statistics_ms.all], ['Успешные', stage.measure.statistics_ms.successful]]) {
      lines.push(`  ${label}, мс: min ${number(stats.min)}; mean ${number(stats.mean)}; p50 ${number(stats.p50)}; p95 ${number(stats.p95)}; p99 ${number(stats.p99)}; max ${number(stats.max)}.`);
    }
    lines.push('');
  }
  lines.push('Дополнительные профили характеризуют данный сценарий чтения и не являются новым критерием НФТ-05.');
  lines.push('Проект и задачи сохранены в БД. Скрипт не выполняет удаление.');
  return `${lines.join('\n')}\n`;
}

function reportText(summary, environment) {
  const nfr = summary.baseline_nfr05;
  const baseline = summary.stages.find((stage) => stage.kind === 'baseline');
  const date = summary.started_at;
  if (summary.status === 'INCOMPLETE') {
    const outcome = nfr.status === 'PASS'
      ? 'Сам baseline завершён, критерий НФТ-05 выполнен. Это не означает завершения всего набора испытаний.'
      : nfr.status === 'FAIL'
        ? 'Сам baseline завершён, но критерий НФТ-05 не выполнен.'
        : 'Baseline не завершён; выполнение НФТ-05 этим запуском не подтверждено.';
    const parts = [
      `Запуск нагрузочной проверки от ${date} не завершён: выполнены не все запланированные стадии. Общий статус — INCOMPLETE. Причина: ${summary.failure ?? 'не все запланированные стадии завершены'}.`,
      `Статус НФТ-05 по baseline — ${nfr.status}. В измеряемой фазе baseline завершено ${nfr.completed_requests} из 200 запросов, зарегистрировано ошибок: ${nfr.failed_requests}; p95 всех попыток — ${number(nfr.p95_all_ms)} мс. ${outcome}`,
    ];
    for (const stage of summary.stages.filter((item) => item.kind === 'profile')) {
      parts.push(`Профиль ${stage.virtual_clients} виртуальных клиентов: ${stage.status === 'COMPLETE' ? 'завершён' : 'не завершён'}; завершённых измеряемых запросов ${stage.measure.completed_requests}, ошибок ${stage.measure.failed_requests}. ${stage.status === 'COMPLETE' ? '' : 'Его данные являются частичными и не представляют завершённое плановое испытание.'}`.trim());
    }
    parts.push('Результаты выполненных стадий и частичные измерения сохранены в measurements.csv и summary.json.');
    return `${parts.join('\n\n')}\n`;
  }
  const measured = baseline.measure;
  const statusText = nfr.status === 'PASS'
    ? 'Критерий НФТ-05 выполнен: 200 запросов завершены без ошибок, p95 не превышает 1000 мс.'
    : 'Критерий НФТ-05 не выполнен: превышен порог p95 1000 мс или зарегистрированы ошибки.';
  const lines = [
    `Общий статус запуска — ${summary.status}. НФТ-05 оценивается по baseline; ошибки дополнительных профилей учитываются отдельно.`,
    `Нагрузочная проверка выполнена ${date} скриптом load-test.mjs версии ${SCRIPT_VERSION}. Генератор нагрузки работал под Node.js ${environment.client_node}. Использован адрес ${summary.parameters.url}; запросы выполнялись по HTTP. Характеристики машины, доступные версии контейнеров и состояние Git сохранены в environment.json.`,
    'Для испытания создан отдельный проект с десятью задачами и двумя участниками: руководителем и исполнителем. Подготовка данных и вход не включались в измерения. Перед серией каждый клиент выполнил пять прогревочных запросов; измерения начались после завершения прогрева обоих клиентов.',
    `Два клиента параллельно выполняли по 100 последовательных запросов tasks с полями id, title и status. Время измерялось от вызова fetch до завершения разбора JSON. Проверялись HTTP-статус, ошибки GraphQL, точный набор из десяти ID, названия и статусы задач. Завершено ${measured.completed_requests} запросов, успешных — ${measured.successful_requests}, ошибок — ${measured.failed_requests}. Фактическая длительность измеряемой серии составила ${number(measured.actual_duration_seconds)} с.`,
    `Процентили рассчитаны методом ближайшего ранга. Для p95 при 200 значениях выбрано 190-е значение упорядоченного ряда. p95 всех попыток — ${number(nfr.p95_all_ms)} мс; p95 успешных ответов — ${number(nfr.p95_successful_ms)} мс. ${statusText}`,
    'При отказах статистика всех попыток включает время до ошибки или тайм-аута; распределение успешных ответов приведено отдельно. Подготовка, прогрев и дополнительные профили не смешивались с baseline.',
  ];
  for (const stage of summary.stages.filter((item) => item.kind === 'profile')) {
    lines.push(`Дополнительный профиль ${stage.virtual_clients} виртуальных клиентов: плановое окно ${stage.measure.planned_duration_seconds} с, фактическое время с завершением начатых запросов ${number(stage.measure.actual_duration_seconds)} с; запросов ${stage.measure.completed_requests}, ошибок ${stage.measure.failed_requests}, p95 всех попыток ${number(stage.measure.statistics_ms.all.p95)} мс, интенсивность ${number(stage.measure.requests_per_second)} запросов/с. Профиль использовал те же две учётные записи с отдельными сессиями клиентов.`);
  }
  lines.push('Результат характеризует локальное чтение десяти задач через указанный API. Он не включает браузерную отрисовку, не устанавливает максимальную нагрузку системы и не заменяет проверку других пользовательских сценариев. Скрипт, параметры и отдельные длительности сохранены вместе с результатами.');
  return `${lines.join('\n\n')}\n`;
}

async function main() {
  let config;
  try {
    config = parseOptions(process.argv.slice(2));
    if (config.help) { console.log(usage()); return 0; }
    if (Number(process.versions.node.split('.')[0]) < 20) {
      throw new TestError('Требуется Node.js 20 или новее. Рекомендуется Node.js 24, как в TaskFlow.');
    }
  } catch (error) {
    console.error(error instanceof TestError ? error.message : 'Не удалось прочитать параметры запуска.');
    console.error('Справка: node load-test.mjs --help');
    return 2;
  }
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  const run = {
    config, controller, signal: controller.signal, startedAt,
    startedMonotonic: performance.now(), runId: startedAt,
    interrupted: false, failure: null, fixture: null, stages: [], writer: null,
  };
  const interrupt = () => {
    if (!run.interrupted) {
      run.interrupted = true;
      console.error('\nПрерывание: останавливаю запросы и сохраняю частичные результаты.');
      controller.abort();
    }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const definitions = [{ name: 'baseline', kind: 'baseline', virtual_clients: 2 }];
  if (!config.baselineOnly) {
    for (const count of [2, 5, 10]) definitions.push({ name: `profile-${count}`, kind: 'profile', virtual_clients: count });
  }
  let environment = {
    client_node: process.version,
    available: false,
    reason: 'Метаданные ещё не собраны.',
  };
  let directoryReady = false;
  try {
    await mkdir(config.out, { recursive: true });
    const reserved = new Set(['measurements.csv', 'summary.json', 'summary.txt', 'report-fragment.txt',
      'fixture.json', 'request.graphql', 'environment.json', 'load-test.mjs']);
    if ((await readdir(config.out)).some((name) => reserved.has(name))) {
      throw new TestError('Каталог --out уже содержит результаты или скрипт. Укажите новый каталог.');
    }
    directoryReady = true;
    await copyFile(SCRIPT_PATH, join(config.out, 'load-test.mjs'), fsConstants.COPYFILE_EXCL);
    await writeFile(join(config.out, 'request.graphql'), `${TASK_QUERY}\n`, { flag: 'wx' });
    run.writer = new MeasurementWriter(join(config.out, 'measurements.csv'));
    await run.writer.write(['stage', 'phase', 'client', 'role', 'request_index', 'start_offset_ms',
      'duration_ms', 'http_status', 'success', 'error_kind', 'error_code']);
    console.log(`TaskFlow: ${config.url}`);
    console.log(`Результаты: ${config.out}`);
    console.log('Собираю метаданные среды. Недоступные Git/Docker-команды не блокируют тест.');
    try { environment = await environmentMetadata(run.signal); }
    catch {
      environment = {
        client_node: process.version, available: false,
        reason: 'Не удалось собрать метаданные среды. Измерения могут выполняться без них.',
      };
    }
    if (run.signal.aborted) throw new TestError('Запуск прерван во время сбора метаданных.');
    const credentials = accountCredentials();
    await prepareFixture(run, credentials);
    for (const definition of definitions) await runStage(run, definition, credentials);
  } catch (error) {
    run.failure = error instanceof TestError ? error.message :
      `Не удалось выполнить подготовку или сохранить результаты (${errorCode(error?.code, 'LOCAL_ERROR')}).`;
    console.error(run.failure);
  } finally {
    if (run.writer) {
      try { await run.writer.close(); }
      catch { run.failure = 'Не удалось завершить запись CSV. Запуск считается неполным.'; }
    }
  }
  if (!directoryReady) {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    return 2;
  }
  if (run.interrupted && !run.failure) run.failure = 'Запуск прерван пользователем.';
  let summary = buildSummary(run, definitions);
  try {
    await writeFile(join(config.out, 'environment.json'), `${JSON.stringify(environment, null, 2)}\n`);
    await writeFile(join(config.out, 'fixture.json'), `${JSON.stringify(run.fixture ?? {
      run_id: run.runId, complete: false, project: null, tasks: [],
    }, null, 2)}\n`);
    await writeFile(join(config.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    await writeFile(join(config.out, 'summary.txt'), summaryText(summary));
    await writeFile(join(config.out, 'report-fragment.txt'), reportText(summary, environment));
    // A first Ctrl+C can also arrive while the final files are being written.
    if (run.interrupted && !summary.interrupted) {
      run.failure ??= 'Запуск прерван пользователем при сохранении результатов.';
      summary = buildSummary(run, definitions);
      await writeFile(join(config.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
      await writeFile(join(config.out, 'summary.txt'), summaryText(summary));
      await writeFile(join(config.out, 'report-fragment.txt'), reportText(summary, environment));
    }
  } catch {
    console.error(`Не удалось сохранить все итоговые файлы. Частичные данные: ${config.out}`);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    return 2;
  }
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  console.log(`Итог: ${summary.status}; НФТ-05: ${summary.baseline_nfr05.status}; ` +
    `p95 baseline ${number(summary.baseline_nfr05.p95_all_ms)} мс.`);
  console.log(`Файлы сохранены: ${config.out}`);
  return summary.exit_code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch(() => {
    console.error('Необработанная ошибка запуска. Проверьте частичные файлы в каталоге результатов.');
    process.exitCode = 2;
  });
}
