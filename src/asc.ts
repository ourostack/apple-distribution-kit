import { createPrivateKey, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { redactSecrets } from "./redaction.js";
import { createRequiresHuman, type RequiresHuman } from "./plan.js";

export interface AscAuth {
  issuerId: string;
  keyId: string;
  privateKeyPem: string;
}

export interface JwtInput extends AscAuth {
  now?: Date;
  durationSeconds?: number;
}

export const ASC_BASE_URL_ENV = "APPLE_DISTRIBUTION_ASC_BASE_URL";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

/**
 * The App Store Connect base URL: Apple's by default. A test mock may set `APPLE_DISTRIBUTION_ASC_BASE_URL`, but only to
 * a loopback address, so no run can send credentials anywhere but this machine.
 */
export function ascBaseUrl(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env[ASC_BASE_URL_ENV];
  if (value === undefined || value === "") return undefined;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${ASC_BASE_URL_ENV} must be http or https`);
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new Error(`${ASC_BASE_URL_ENV} refused: only a loopback address (127.0.0.1 or ::1) may be set, not ${url.hostname}`);
  return value;
}

export interface AppStoreConnectClientOptions {
  auth: AscAuth;
  fetch?: typeof fetch;
  now?: Date;
  baseUrl?: string | undefined;
  retry?: RetryOptions;
}

/**
 * Bounded retry for idempotent requests (GET and DELETE). A request is retried when the network fails before a
 * response arrives (for example "The network connection was lost") or when Apple answers with a retryable status.
 */
export interface RetryOptions {
  attempts: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (event: { method: string; path: string; attempt: number; delayMs: number; reason: string }) => void;
}

export interface AppStoreConnectClient {
  get: (path: string, query?: Record<string, string>) => Promise<unknown>;
  request: (input: AppStoreConnectRequest) => Promise<unknown>;
}

export interface AppStoreConnectRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export class AppStoreConnectError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(input: { status: number; code: string; message: string; retryable: boolean }) {
    super(input.message);
    this.name = "AppStoreConnectError";
    this.status = input.status;
    this.code = input.code;
    this.retryable = input.retryable;
  }
}

export async function loadAscAuth(configPath: string): Promise<AscAuth> {
  const config = await loadConfig(configPath);
  return {
    issuerId: config.issuerId,
    keyId: config.keyId,
    privateKeyPem: await readFile(config.privateKeyPath, "utf8")
  };
}

export function signAppStoreConnectJwt(input: JwtInput): string {
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const duration = input.durationSeconds ?? 20 * 60;
  const header = { alg: "ES256", kid: input.keyId, typ: "JWT" };
  const payload = {
    iss: input.issuerId,
    iat: now,
    exp: now + duration,
    aud: "appstoreconnect-v1"
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: createPrivateKey(input.privateKeyPem),
    dsaEncoding: "ieee-p1363"
  });
  return `${signingInput}.${base64Url(signature)}`;
}

export function createAppStoreConnectClient(options: AppStoreConnectClientOptions): AppStoreConnectClient {
  const fetchImpl = options.fetch ?? fetch;
  const baseUrl = options.baseUrl ?? "https://api.appstoreconnect.apple.com";
  const sendOnce = async (input: AppStoreConnectRequest): Promise<unknown> => {
    const url = new URL(input.path, baseUrl);
    Object.entries(input.query ?? {}).forEach(([key, value]) => url.searchParams.set(key, value));
    const token = signAppStoreConnectJwt(options.now ? { ...options.auth, now: options.now } : options.auth);
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${token}`
    };
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetchImpl(url, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {})
    });
    return parseResponse(response);
  };
  const send = async (input: AppStoreConnectRequest): Promise<unknown> => {
    const retry = options.retry;
    const attempts = retry && (input.method === "GET" || input.method === "DELETE") ? Math.max(1, retry.attempts) : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await sendOnce(input);
      } catch (error) {
        const transient = error instanceof AppStoreConnectError ? error.retryable : true;
        if (!transient || attempt >= attempts) {
          throw error;
        }
        const delayMs = (retry!.baseDelayMs ?? 2000) * 2 ** (attempt - 1);
        retry!.onRetry?.({ method: input.method, path: input.path, attempt, delayMs, reason: errorReason(error) });
        await (retry!.sleep ?? defaultSleep)(delayMs);
      }
    }
  };
  return {
    get: async (path, query = {}) => send({ method: "GET", path, query }),
    request: send
  };
}

export type ProviderResolution =
  | { ok: true; providerPublicId: string }
  | { ok: false; requiresHuman: RequiresHuman };

export function resolveProviderPublicId(manifest: { team: { teamId: string; providerPublicId?: string } }): ProviderResolution {
  if (manifest.team.providerPublicId && manifest.team.providerPublicId.trim() !== "") {
    return { ok: true, providerPublicId: manifest.team.providerPublicId };
  }
  return {
    ok: false,
    requiresHuman: createRequiresHuman({
      code: "provider-public-id-required",
      message: "Add providerPublicId to the app manifest for Transporter/altool upload commands.",
      evidence: { teamId: manifest.team.teamId }
    })
  };
}

export async function smokeAppStoreConnect(input: { configPath: string; fetch?: typeof fetch; now?: Date; baseUrl?: string | undefined }): Promise<unknown> {
  const auth = await loadAscAuth(input.configPath);
  const client = createAppStoreConnectClient({
    auth,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    baseUrl: input.baseUrl
  });
  const result = await client.get("/v1/apps", { limit: "1" });
  return redactSecrets(result);
}

export async function getAppStoreConnect(input: {
  configPath: string;
  path: string;
  query?: Record<string, string>;
  fetch?: typeof fetch;
  now?: Date;
  baseUrl?: string | undefined;
}): Promise<unknown> {
  const auth = await loadAscAuth(input.configPath);
  const client = createAppStoreConnectClient({
    auth,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    baseUrl: input.baseUrl
  });
  return redactSecrets(await client.get(input.path, input.query));
}

async function parseResponse(response: Response): Promise<unknown> {
  let parsed: unknown;
  let raw: string;
  try {
    raw = await response.text();
    parsed = raw.trim() === "" ? null : JSON.parse(raw);
  } catch {
    throw new AppStoreConnectError({
      status: response.status,
      code: "invalid_json",
      message: "App Store Connect returned invalid JSON",
      retryable: false
    });
  }

  if (!response.ok) {
    const error = firstAppleError(parsed);
    throw new AppStoreConnectError({
      status: response.status,
      code: error.code,
      message: error.title,
      retryable: retryableStatus(response.status)
    });
  }

  return parsed ?? { ok: true };
}

function firstAppleError(parsed: unknown): { code: string; title: string } {
  if (isRecord(parsed) && Array.isArray(parsed.errors) && isRecord(parsed.errors[0])) {
    const { code, title, detail, meta } = parsed.errors[0];
    // Apple says what is missing, such as a screenshot, only in the detail and in the errors tucked under meta.
    const associated = isRecord(meta) && isRecord(meta.associatedErrors) ? Object.values(meta.associatedErrors).flat().filter(isRecord) : [];
    const reasons = [title, detail, ...associated.map((error) => error.detail)].filter((text): text is string => typeof text === "string");
    return { code: typeof code === "string" ? code : "apple_error", title: [...new Set(reasons)].join(": ") || "Apple request failed" };
  }
  return { code: "apple_error", title: "Apple request failed" };
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function errorReason(error: unknown): string {
  const cause = (error as { cause?: unknown }).cause;
  const message = (error as Error).message;
  return cause instanceof Error && cause.message !== "" ? `${message}: ${cause.message}` : message;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64Url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
