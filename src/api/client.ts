import {
  ApiError,
  SESSION_TIMEOUT_MS,
  SLOW_REQUEST_MS,
  adoptSession,
  api,
  apiDownload,
  authApi,
  clearSession,
  configureClient,
  errorMessage,
  fieldError,
  getSession,
  hasUnmappedError,
  isWaitingSlowRequest,
  resumeSession,
  setSession,
  subscribeSlowRequests,
  timeoutFor,
  type Session,
  type SessionEndReason,
} from "./client";
import { clientMessage, genericMessage, problemMessage, withErrorCode, type ClientMessageKey, type ProblemScope } from "../i18n/problems";
import { validationMessage } from "../i18n/validation";

const API_URL = (import.meta.env.VITE_API_URL ?? "http://localhost:8080").replace(/\/+$/, "");

export const apiUrl = (path: string) => `${API_URL}${path}`;
const AUTH_BASE = "/api";
const AUTH_HEADER = "X-Ticketfy-Auth";
const REFRESH_LOCK = "ticketfy-refresh";

const TIMEOUT_MS = 15_000;
export const SESSION_TIMEOUT_MS = 60_000;
const PIX_TIMEOUT_MS = 60_000;
export const SLOW_REQUEST_MS = 5_000;
const HEALTH_PATH = "/actuator/health";
const MAX_MESSAGE_LENGTH = 300;
const MIN_VALIDITY_MS = 10_000;
const MAX_EXPIRES_IN_SECONDS = 86_400;

const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const AUTH_ROUTES: Record<string, string> = {
  "/auth/login": "POST",
  "/auth/google": "POST",
  "/auth/refresh": "POST",
  "/auth/logout": "POST",
  "/auth/logout-all": "POST",
  "/auth/password-reset/request": "POST",
  "/auth/password-reset/confirm": "POST",
  "/users/me/password": "PATCH",
  "/users/me/deletion": "POST",
};

const SESSION_ROUTES: Record<string, string> = {
  "/auth/login": "POST",
  "/auth/google": "POST",
  "/auth/refresh": "POST",
  "/auth/logout": "POST",
  "/auth/password-reset/request": "POST",
  "/auth/password-reset/confirm": "POST",
  "/users/me": "GET",
};

const PIX_PAYMENT_ROUTE = /^\/orders\/[A-Za-z0-9-]+\/payment\/pix$/;

function isPixPayment(method: string, path: string): boolean {
  return method.toUpperCase() === "POST" && PIX_PAYMENT_ROUTE.test(path);
}

export function timeoutFor(method: string, path: string): number {
  // A API faz duas chamadas ao serviço de pagamentos antes de devolver o Pix.
  if (isPixPayment(method, path)) return PIX_TIMEOUT_MS;
  return SESSION_ROUTES[path] === method.toUpperCase() ? SESSION_TIMEOUT_MS : TIMEOUT_MS;
}

let slowRequests = 0;
const slowListeners = new Set<(slow: boolean) => void>();

function setSlowRequests(next: number) {
  const wasSlow = slowRequests > 0;
  slowRequests = Math.max(next, 0);
  const isSlow = slowRequests > 0;
  if (wasSlow !== isSlow) slowListeners.forEach((listener) => listener(isSlow));
}

export const isWaitingSlowRequest = () => slowRequests > 0;

export function subscribeSlowRequests(listener: (slow: boolean) => void) {
  slowListeners.add(listener);
  return () => {
    slowListeners.delete(listener);
  };
}

let waking: Promise<void> | null = null;

export function wakeApi(): Promise<void> {
  if (!waking) {
    const init: RequestInit = { method: "GET", headers: { Accept: "application/json" }, credentials: "omit", cache: "no-store" };
    waking = timedFetch(`${API_URL}${HEALTH_PATH}`, init, SESSION_TIMEOUT_MS)
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        waking = null;
      });
  }
  return waking;
}

// Acorda a API e renova a sessão ao mesmo tempo: com a API já de pé, o
// cabeçalho sai do "carregando" sem esperar o health. Só tenta a renovação
// de novo, depois que a API responder ao health, quando o pedido com certeza
// não foi processado: erro de rede ou 502/503/504 do Render enquanto ela
// acordava. Tempo esgotado ou qualquer outra resposta não repete, porque a
// API pode já ter trocado o token, e uma segunda troca fora da janela de
// tolerância derruba a sessão.
const UNREACHED_STATUSES = new Set([502, 503, 504]);

function refreshNeverReachedApi(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.clientKey === "network" || (error.clientKey === null && UNREACHED_STATUSES.has(error.status));
}

export async function resumeSession(): Promise<boolean> {
  let awake = false;
  const woke = wakeApi().then(() => {
    awake = true;
  });
  if (session) return true;
  try {
    return await refreshSession();
  } catch (error) {
    if (awake || !refreshNeverReachedApi(error)) throw error;
    await woke;
    return session ? true : refreshSession();
  }
}

export type FieldError = { field: string; message: string; code: string | null; params: Record<string, unknown> };

export class ApiError extends Error {
  status: number;
  fieldErrors: FieldError[];
  retryAfter: number | null;
  problemType: string | null;
  requestId: string | null;
  detail: string | null;
  properties: Record<string, unknown>;
  clientKey: ClientMessageKey | null;

  constructor(
    status: number,
    message: string,
    fieldErrors: FieldError[] = [],
    retryAfter: number | null = null,
    problemType: string | null = null,
    requestId: string | null = null,
    detail: string | null = null,
    properties: Record<string, unknown> = {},
    clientKey: ClientMessageKey | null = null
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.retryAfter = retryAfter;
    this.problemType = problemType;
    this.requestId = requestId;
    this.detail = detail;
    this.properties = properties;
    this.clientKey = clientKey;
  }
}

const clientError = (key: ClientMessageKey) => new ApiError(0, clientMessage(key), [], null, null, null, null, {}, key);

export interface Session {
  token: string;
  expiresAt: number;
}

export type SessionEndReason = "expired" | "unauthorized" | "suspended";

interface ClientHooks {
  onRefreshed: (session: Session) => void;
  onSessionEnded: (reason: SessionEndReason) => void;
}

let session: Session | null = null;
let epoch = 0;
let refreshing: Promise<boolean> | null = null;
let hooks: ClientHooks = { onRefreshed: () => {}, onSessionEnded: () => {} };

export function configureClient(options: Partial<ClientHooks>) {
  hooks = { ...hooks, ...options };
}

export function getSession(): Session | null {
  return session;
}

export function setSession(data: { token: unknown; expiresIn: unknown }): Session | null {
  const { token, expiresIn } = data;
  if (typeof token !== "string" || token.length > 4096 || !JWT_PATTERN.test(token)) return null;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > MAX_EXPIRES_IN_SECONDS) return null;
  session = { token, expiresAt: Date.now() + expiresIn * 1000 };
  return session;
}

export function adoptSession(value: unknown): Session | null {
  if (typeof value !== "object" || value === null) return null;
  const { token, expiresAt } = value as Record<string, unknown>;
  if (typeof token !== "string" || token.length > 4096 || !JWT_PATTERN.test(token)) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  if (expiresAt > Date.now() + MAX_EXPIRES_IN_SECONDS * 1000) return null;
  session = { token, expiresAt };
  return session;
}

export function clearSession() {
  session = null;
  epoch += 1;
}

function isFresh(current: Session | null): current is Session {
  return current !== null && current.expiresAt - Date.now() > MIN_VALIDITY_MS;
}

function endSession(reason: SessionEndReason) {
  session = null;
  hooks.onSessionEnded(reason);
}

export function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    const startedWith = session?.token ?? null;
    refreshing = withRefreshLock(() => performRefresh(startedWith)).finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== "function") return task();
  return locks.request(REFRESH_LOCK, { mode: "exclusive" }, task) as Promise<T>;
}

async function performRefresh(startedWith: string | null): Promise<boolean> {
  if (isFresh(session) && session.token !== startedWith) return true;
  const startedEpoch = epoch;
  const response = await authFetch("POST", "/auth/refresh", {});
  if (startedEpoch !== epoch) return false;
  if (response.ok) {
    const next = setSession((await readJson(response)) ?? {});
    if (!next) {
      endSession("unauthorized");
      return false;
    }
    hooks.onRefreshed(next);
    return true;
  }
  if (response.status === 401 || response.status === 403) {
    const error = await toApiError(response);
    endSession(error.problemType === "account-suspended" ? "suspended" : "expired");
    return false;
  }
  throw await toApiError(response);
}

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export async function apiRequest<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const response = await send(method, path, options, "application/json");
  if (response.status === 204) return undefined as T;
  return (await readJson(response)) as T;
}

interface DownloadOptions {
  method?: string;
  body?: unknown;
  accept?: string;
}

export async function apiDownload(path: string, options: DownloadOptions = {}): Promise<{ blob: Blob; filename: string | null }> {
  const response = await send(options.method ?? "GET", path, { body: options.body }, options.accept ?? "text/csv, application/problem+json");
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  return { blob: await response.blob(), filename: match ? match[1] : null };
}

async function send(method: string, path: string, options: RequestOptions, accept: string): Promise<Response> {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("..")) {
    throw clientError("invalidRoute");
  }

  let response = await sendOnce(method, path, options, accept);
  if (response.used !== null && response.result.status === 401) {
    const current = getSession();
    const renewed = current !== null && current.token !== response.used ? true : await refreshSession();
    if (!renewed) throw await toApiError(response.result);
    response = await sendOnce(method, path, options, accept);
  }

  if (!response.result.ok) throw await toApiError(response.result);
  return response.result;
}

async function sendOnce(
  method: string,
  path: string,
  options: RequestOptions,
  accept: string
): Promise<{ result: Response; used: string | null }> {
  const headers: Record<string, string> = { Accept: accept, ...options.headers };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const token = session?.token ?? null;
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const route = path.split("?")[0];
  const result = await timedFetch(`${API_URL}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: "omit",
    cache: token ? "no-store" : "default",
  }, timeoutFor(method, route), !isPixPayment(method, route));
  return { result, used: token };
}

interface AuthOptions {
  body?: unknown;
  authenticated?: boolean;
  keepalive?: boolean;
}

async function authFetch(method: string, path: string, options: AuthOptions): Promise<Response> {
  if (AUTH_ROUTES[path] !== method) throw clientError("invalidRoute");

  const headers: Record<string, string> = { Accept: "application/json", [AUTH_HEADER]: "1" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.authenticated && session) headers["Authorization"] = `Bearer ${session.token}`;

  return timedFetch(`${AUTH_BASE}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: "same-origin",
    cache: "no-store",
    keepalive: options.keepalive ?? false,
  }, timeoutFor(method, path));
}

export async function authRequest<T>(method: string, path: string, options: AuthOptions = {}): Promise<T> {
  if (options.authenticated) {
    if (!isFresh(session)) {
      const renewed = await refreshSession();
      if (!renewed || !isFresh(session)) throw new ApiError(401, genericMessage(401, null));
    }
  }
  const response = await authFetch(method, path, options);
  if (!response.ok) {
    if (options.authenticated && response.status === 401) endSession("unauthorized");
    throw await toApiError(response);
  }
  if (response.status === 204) return undefined as T;
  return (await readJson(response)) as T;
}

export function sendLogout() {
  authFetch("POST", "/auth/logout", { keepalive: true }).catch(() => {});
}

async function timedFetch(url: string, init: RequestInit, timeoutMs: number, showSlowNotice = true): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let slow = false;
  const slowTimer = showSlowNotice ? setTimeout(() => {
    slow = true;
    setSlowRequests(slowRequests + 1);
  }, SLOW_REQUEST_MS) : undefined;
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "AbortError";
    throw clientError(timedOut ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
    clearTimeout(slowTimer);
    if (slow) setSlowRequests(slowRequests - 1);
  }
}

const STANDARD_PROBLEM_FIELDS = new Set(["type", "title", "status", "detail", "instance", "errors", "requestId"]);

async function toApiError(response: Response): Promise<ApiError> {
  const body = await readJson(response);
  const fieldErrors: FieldError[] = Array.isArray(body?.errors) ? body.errors.filter(isFieldError).slice(0, 10).map(toFieldError) : [];
  const detail = typeof body?.detail === "string" && body.detail.trim() ? truncate(body.detail.trim()) : null;
  const requestId = parseRequestId(response.headers.get("X-Request-Id")) ?? parseRequestId(body?.requestId);
  const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
  const problemType = problemSlug(body?.type);
  const properties = problemProperties(body);
  const error = new ApiError(response.status, "", fieldErrors, retryAfter, problemType, requestId, detail, properties);
  error.message = localizedMessage(error);
  return error;
}

function localizedMessage(error: ApiError, scope?: ProblemScope): string {
  if (error.clientKey) return clientMessage(error.clientKey);
  const context = { status: error.status, retryAfter: error.retryAfter, detail: error.detail, properties: error.properties };
  const known = problemMessage(error.problemType, context, scope);
  if (known === null) return error.status > 0 ? genericMessage(error.status, error.requestId) : error.message;
  return error.status >= 500 ? withErrorCode(known, error.requestId) : known;
}

function problemProperties(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return {};
  return Object.fromEntries(Object.entries(body).filter(([key]) => !STANDARD_PROBLEM_FIELDS.has(key)));
}

export function errorMessage(error: unknown, scope?: ProblemScope): string | null {
  if (!error) return null;
  if (error instanceof ApiError) return localizedMessage(error, scope);
  return error instanceof Error ? error.message : clientMessage("unexpected");
}

function parseRetryAfter(value: string | null): number | null {
  if (!value || !/^\d{1,5}$/.test(value.trim())) return null;
  const seconds = Number(value.trim());
  return seconds > 0 && seconds <= 86_400 ? seconds : null;
}

function parseRequestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null;
}

function problemSlug(type: unknown): string | null {
  if (typeof type !== "string") return null;
  const slug = type.split("/").pop()?.trim();
  return slug ? slug : null;
}

function isFieldError(value: unknown): value is { field: string; message: string; code?: unknown; params?: unknown } {
  if (typeof value !== "object" || value === null) return false;
  const { field, message } = value as Record<string, unknown>;
  return typeof field === "string" && field.trim() !== "" && typeof message === "string" && message.trim() !== "";
}

function toFieldError(value: { field: string; message: string; code?: unknown; params?: unknown }): FieldError {
  const code = typeof value.code === "string" && /^[a-z]+(-[a-z]+)*$/.test(value.code) ? value.code : null;
  const params =
    typeof value.params === "object" && value.params !== null && !Array.isArray(value.params)
      ? (value.params as Record<string, unknown>)
      : {};
  return { field: value.field, message: value.message, code, params };
}

export function fieldError(error: unknown, field: string): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const found = error.fieldErrors.find((e) => e.field === field);
  return found ? validationMessage(found.code, found.params) : undefined;
}

export function hasUnmappedError(error: unknown, fields: readonly string[]): boolean {
  if (!error) return false;
  if (!(error instanceof ApiError) || error.fieldErrors.length === 0) return true;
  return error.fieldErrors.some((e) => !fields.includes(e.field));
}

async function readJson(response: Response) {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function truncate(text: string) {
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

export const api = {
  get: <T>(path: string) => apiRequest<T>("GET", path),
  post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
    apiRequest<T>("POST", path, { body, headers }),
  put: <T>(path: string, body: unknown) => apiRequest<T>("PUT", path, { body }),
  patch: <T>(path: string, body: unknown) => apiRequest<T>("PATCH", path, { body }),
  delete: <T>(path: string) => apiRequest<T>("DELETE", path),
};

export const authApi = {
  post: <T>(path: string, body?: unknown, options: { authenticated?: boolean } = {}) =>
    authRequest<T>("POST", path, { body, ...options }),
  patch: <T>(path: string, body: unknown, options: { authenticated?: boolean } = {}) =>
    authRequest<T>("PATCH", path, { body, ...options }),
};
describe("validação da sessão", () => {
  it("setSession recusa token que não parece JWT e mantém a sessão atual", () => {
    expect(setSession({ token: "nao-e-jwt", expiresIn: 600 })).toBeNull();
    expect(setSession({ token: 123, expiresIn: 600 })).toBeNull();
    expect(getSession()?.token).toBe(OLD_TOKEN); // continua a do beforeEach
  });

  it("setSession recusa expiresIn inválido e aceita até 24 h", () => {
    for (const expiresIn of [0, -1, Number.NaN, Infinity, 86_401, "600"]) {
      expect(setSession({ token: NEW_TOKEN, expiresIn })).toBeNull();
    }
    expect(setSession({ token: NEW_TOKEN, expiresIn: 86_400 })).not.toBeNull();
  });

  it("adoptSession aceita sessão válida e ainda não expirada", () => {
    const expiresAt = Date.now() + 60_000;
    expect(adoptSession({ token: NEW_TOKEN, expiresAt })).toEqual({ token: NEW_TOKEN, expiresAt });
    expect(getSession()?.token).toBe(NEW_TOKEN);
  });

  it("adoptSession recusa expirada, longe demais no futuro e formato errado", () => {
    expect(adoptSession({ token: NEW_TOKEN, expiresAt: Date.now() - 1 })).toBeNull();
    expect(adoptSession({ token: NEW_TOKEN, expiresAt: Date.now() + 86_400_000 + 60_000 })).toBeNull();
    expect(adoptSession(null)).toBeNull();
    expect(adoptSession("texto")).toBeNull();
    expect(adoptSession({ token: "x", expiresAt: Date.now() + 60_000 })).toBeNull();
    expect(getSession()?.token).toBe(OLD_TOKEN);
  });
});

describe("caminho inválido", () => {
  it.each(["events", "//evil.com/x", "/a/../b"])("api.get(%s) é recusado sem chamar o fetch", async (path) => {
    const { fetchMock } = mockFetch(() => json(200, {}));

    await expect(api.get(path)).rejects.toMatchObject({ status: 0, clientKey: "invalidRoute" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("respostas especiais", () => {
  it("204 devolve undefined", async () => {
    mockFetch(() => json(204));
    await expect(api.delete("/events/1")).resolves.toBeUndefined();
  });

  it("apiDownload lê o nome do arquivo do Content-Disposition", async () => {
    mockFetch(() => new Response("a,b", { status: 200, headers: { "Content-Disposition": 'attachment; filename="vendas.csv"' } }));
    const { filename } = await apiDownload("/organizer/report");
    expect(filename).toBe("vendas.csv");
  });

  it("apiDownload sem Content-Disposition devolve filename null", async () => {
    mockFetch(() => new Response("a,b", { status: 200 }));
    const { filename } = await apiDownload("/organizer/report");
    expect(filename).toBeNull();
  });
});

describe("leitura do erro da API", () => {
  it.each([
    ["30", 30],
    ["0", null],
    ["abc", null],
    ["86401", null],
  ])("Retry-After %s vira %s", async (header, esperado) => {
    mockFetch(() => json(429, {}, { "Retry-After": header }));
    const error = (await api.get("/x").catch((e: unknown) => e)) as ApiError;
    expect(error.retryAfter).toBe(esperado);
  });

  it("detail muito grande é cortado em 300 caracteres mais reticências", async () => {
    mockFetch(() => json(400, { type: "https://x/problems/brand-new-type", detail: "a".repeat(500) }));
    const error = (await api.get("/x").catch((e: unknown) => e)) as ApiError;
    expect(error.detail).toBe("a".repeat(300) + "…");
  });

  it("guarda no máximo 10 erros de campo e zera código fora do padrão", async () => {
    const errors = Array.from({ length: 12 }, (_, i) => ({ field: `campo${i}`, message: "x", code: "SIZE" }));
    mockFetch(() => json(400, { type: "https://x/problems/validation-failed", errors }));
    const error = (await api.post("/users", {}).catch((e: unknown) => e)) as ApiError;

    expect(error.fieldErrors).toHaveLength(10);
    expect(error.fieldErrors[0].code).toBeNull();
  });
});

describe("hasUnmappedError", () => {
  const campos = ["email", "password"];
  const comCampos = (...nomes: string[]) =>
    new ApiError(400, "", nomes.map((field) => ({ field, message: "x", code: null, params: {} })));

  it("sem erro, não há erro sem mapear", () => {
    expect(hasUnmappedError(null, campos)).toBe(false);
  });

  it("erro que não é de campo conta como sem mapear", () => {
    expect(hasUnmappedError(new Error("x"), campos)).toBe(true);
    expect(hasUnmappedError(new ApiError(500, "x"), campos)).toBe(true);
  });

  it("só dá false quando todos os campos do erro existem na tela", () => {
    expect(hasUnmappedError(comCampos("email"), campos)).toBe(false);
    expect(hasUnmappedError(comCampos("email", "cpf"), campos)).toBe(true);
  });
});
