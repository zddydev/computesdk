/**
 * zddy Provider - Factory-based Implementation
 *
 * Sub-second KVM microVM sandboxes on the zddy API (https://api.zddy.dev).
 * Talks directly to the zddy REST API with the platform `fetch` and has no
 * third-party SDK dependencies.
 */

import { defineProvider } from '@computesdk/provider';
import {
  DEFAULT_API_URL,
  ZDDY_SIZE_PROFILES,
  ZDDY_STANDARD_SIZES,
  zddyCommandLimit,
  zddyLifetime,
  zddyPauseCapabilities,
  zddyRegions,
  zddySizes,
} from './metadata';
import type { FetchLike, ZddyConfig, ZddySandboxSize, ZddySizeSpec } from './metadata';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ListVolumesOptions,
  RunCommandOptions,
  Volume,
} from '@computesdk/provider';

export { DEFAULT_API_URL, ZDDY_SIZE_PROFILES, ZDDY_STANDARD_SIZES, zddyMetadata, zddySizes } from './metadata';
export type { FetchLike, ZddyConfig, ZddySandboxSize, ZddySizeSpec } from './metadata';

export const PROVIDER_NAME = 'zddy';

const VERSION = '0.1.0';
const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_SYNC_EXEC_MS = 900_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const TIMER_MAX_MS = 2_147_483_647;
const EXEC_GRACE_MS = 30_000;
const HELPER_TIMEOUT_MS = 30_000;
const INLINE_COMMAND_BYTES_MAX = 6_000;
const WRITE_CHUNK_BYTES = 4_200;
const READ_CHUNK_BYTES = 18_000;
const EXEC_FS_FALLBACK_BYTES_MAX = 128 * 1024;
const FS_FILE_BYTES_MAX = 200 * 1024 * 1024;
const LARGE_FS_TRANSFER_THRESHOLD_BYTES = 16 * 1024 * 1024;
const LARGE_FS_TRANSFER_TIMEOUT_MS = 180_000;
const TIMEOUT_EXIT_CODE = 124;
const MISSING_EXIT_CODE = 66;
const MAX_TRANSIENT_RETRIES = 3;
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_SOCKET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN']);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryableNetworkError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const err = cause as { code?: unknown; cause?: unknown };
  if (typeof err.code === 'string' && RETRYABLE_SOCKET_CODES.has(err.code)) return true;
  if (err.cause && typeof err.cause === 'object') {
    const inner = err.cause as { code?: unknown };
    if (typeof inner.code === 'string' && RETRYABLE_SOCKET_CODES.has(inner.code)) return true;
  }
  return false;
}

function retryDelayMs(attempt: number, retryAfterHeader?: string | null): number {
  const trimmed = retryAfterHeader?.trim();
  if (trimmed && /^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    if (Number.isFinite(ms) && ms > 0 && ms <= 5_000) return ms;
  }
  return Math.min(75 * 2 ** attempt + Math.floor(Math.random() * 75), 1_500);
}

export interface ZddyErrorDetails {
  status?: number;
  code?: string;
  requestId?: string;
  retryAfter?: string;
}

export class ZddyError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfter?: string;

  constructor(message: string, details: ZddyErrorDetails = {}, options?: { cause?: unknown }) {
    super(message);
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
    this.name = 'ZddyError';
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryAfter = details.retryAfter;
  }
}

export class ZddyAuthError extends ZddyError {
  constructor(message: string, details?: ZddyErrorDetails, options?: { cause?: unknown }) {
    super(message, details, options);
    this.name = 'ZddyAuthError';
  }
}

export class ZddyNotFoundError extends ZddyError {
  constructor(message: string, details?: ZddyErrorDetails, options?: { cause?: unknown }) {
    super(message, details, options);
    this.name = 'ZddyNotFoundError';
  }
}

export class ZddyRateLimitError extends ZddyError {
  constructor(message: string, details?: ZddyErrorDetails, options?: { cause?: unknown }) {
    super(message, details, options);
    this.name = 'ZddyRateLimitError';
  }
}

export class ZddyTimeoutError extends ZddyError {
  constructor(message: string, details?: ZddyErrorDetails, options?: { cause?: unknown }) {
    super(message, details, options);
    this.name = 'ZddyTimeoutError';
  }
}

export class ZddyConnectionError extends ZddyError {
  constructor(message: string, details?: ZddyErrorDetails, options?: { cause?: unknown }) {
    super(message, details, options);
    this.name = 'ZddyConnectionError';
  }
}

export type ZddyEgressMode = 'offline' | 'allowlist' | 'open';

export interface ZddyEgressOptions {
  mode: ZddyEgressMode;
  allow?: string[];
}

export interface ZddyBox {
  id: string;
  name?: string | null;
  image?: string | null;
  state?: 'running' | 'hibernated' | 'frozen';
  region?: string;
  vcpus?: number;
  memory_mb?: number;
  ram_mb?: number;
  boot_ms?: number;
  created_at_ms?: number;
  ttl_seconds?: number;
  preview_url?: string | null;
  parent_box_id?: string;
  fork_ms?: number;
  [key: string]: unknown;
}

export interface ZddySnapshot {
  id: string;
  name: string;
  sourceSandboxId?: string;
  createdAt?: Date;
}

export interface ZddyVolume extends Volume {
  id: string;
  name: string;
  sizeMb?: number;
  createdAt?: Date;
}

export interface ZddyVolumeMountWire {
  id: string;
  mount_path: string;
  read_only?: boolean;
}

interface ExecWire {
  exit_code: number;
  signal?: number;
  timed_out?: boolean;
  truncated?: boolean;
  stdout?: string;
  stderr?: string;
  wall_ms?: number;
}

interface SnapshotWire {
  id?: string;
  name?: string;
  source_box_id?: string;
  created_at_ms?: number;
}

interface VolumeWire {
  id?: string;
  name?: string;
  size_mb?: number;
  created_at_ms?: number;
}

interface Settings {
  apiKey?: string;
  baseUrl: string;
  timeoutMs: number;
  commandTimeoutMs: number;
  maxSyncExecMs: number;
  maxOutputBytes: number;
  image?: string;
  region?: string;
  workspaceDir: string;
  scratchDir: string;
  publicPreviews: boolean;
  fetch: FetchLike;
}

export interface ZddySandbox {
  readonly id: string;
  readonly http: ZddyHttp;
  readonly envs: Record<string, string>;
  box: ZddyBox;
}

const encoder = new TextEncoder();

function readEnv(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return value === undefined || value === '' ? undefined : value;
}

function redact(text: string, apiKey?: string): string {
  return apiKey ? text.split(apiKey).join('***') : text;
}

function duration(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive number of milliseconds`);
  }
  return Math.min(Math.ceil(value), TIMER_MAX_MS);
}

function segment(value: string): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') {
    throw new TypeError('Invalid identifier');
  }
  return encodeURIComponent(value);
}

const boxPath = (id: string, suffix = '') => `/v1/boxes/${segment(id)}${suffix}`;
const filePath = (id: string, path: string, list = false) =>
  `${boxPath(id, '/fs')}?path=${encodeURIComponent(path)}${list ? '&list=1' : ''}`;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function requirePath(path: string): string {
  if (typeof path !== 'string' || !path || path.includes('\0')) {
    throw new TypeError('path must be a non-empty string');
  }
  return path;
}

function shellPath(path: string): string {
  return shellQuote(path.startsWith('-') ? `./${path}` : path);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.replace(/\s+/g, ''), 'base64'));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function token(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

function apiError(status: number, details: ZddyErrorDetails): ZddyError {
  const label = `zddy API error (HTTP ${status}${details.code ? ` ${details.code}` : ''})`;
  switch (status) {
    case 401:
      return new ZddyAuthError(`${label}: authentication failed. Check that ZDDY_API_KEY is a valid API key.`, details);
    case 403:
      return new ZddyAuthError(`${label}: this API key is not allowed to perform the request.`, details);
    case 402:
      return new ZddyError(`${label}: insufficient balance. Add credits to the workspace and retry.`, details);
    case 404:
      return new ZddyNotFoundError(`${label}: resource not found.`, details);
    case 408:
    case 504:
      return new ZddyTimeoutError(`${label}: the operation timed out on the server.`, details);
    case 409:
      return new ZddyError(`${label}: the request conflicts with the current state of the resource.`, details);
    case 413:
      return new ZddyError(`${label}: payload too large.`, details);
    case 429:
      return new ZddyRateLimitError(
        `${label}: rate or concurrency limit reached.${details.retryAfter ? ` Retry after ${details.retryAfter}s.` : ''}`,
        details,
      );
    default:
      return new ZddyError(
        status >= 500 ? `${label}: the zddy API is temporarily unavailable.` : `${label}: request rejected.`,
        details,
      );
  }
}

interface RequestInput {
  json?: unknown;
  data?: Uint8Array;
  timeoutMs?: number;
  accept?: string;
}

class ZddyHttp {
  constructor(readonly settings: Settings) {}

  async #exchange<T>(
    method: string,
    path: string,
    input: RequestInput,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const { apiKey, baseUrl } = this.settings;
    if (!apiKey) {
      throw new ZddyAuthError(
        'Missing zddy API key. Pass `apiKey` to zddy() or set the ZDDY_API_KEY environment variable.',
      );
    }
    const headers = new Headers({
      Accept: input.accept ?? 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': `computesdk-zddy/${VERSION}`,
    });
    let body: BodyInit | undefined;
    if (input.data !== undefined) {
      headers.set('Content-Type', 'application/octet-stream');
      const data = input.data;
      body =
        data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
          ? (data as Uint8Array<ArrayBuffer>)
          : new Uint8Array(data);
    } else if (input.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(input.json);
    }
    const timeoutMs = Math.min(input.timeoutMs ?? this.settings.timeoutMs, TIMER_MAX_MS);
    const deadline = Date.now() + timeoutMs;
    const describe = `${method} ${path.split('?')[0]}`;

    let response: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      const remaining = Math.max(1, deadline - Date.now());
      const signal = AbortSignal.timeout(remaining);
      const failed = (cause: unknown, phase: string) =>
        signal.aborted
          ? new ZddyTimeoutError(`zddy request timed out after ${timeoutMs} ms: ${describe}`, {}, { cause })
          : new ZddyConnectionError(
              redact(`zddy ${phase} failed: ${describe}`, apiKey),
              {},
              { cause },
            );

      try {
        response = await this.settings.fetch(baseUrl + path, {
          method,
          headers,
          body,
          signal,
          redirect: 'manual',
        });
      } catch (cause) {
        if (!signal.aborted && attempt < MAX_TRANSIENT_RETRIES && isRetryableNetworkError(cause)) {
          const wait = retryDelayMs(attempt);
          if (Date.now() + wait < deadline) {
            await sleep(wait);
            continue;
          }
        }
        throw failed(cause, 'request');
      }

      if (!response.ok) {
        if (attempt < MAX_TRANSIENT_RETRIES && RETRYABLE_HTTP_STATUSES.has(response.status)) {
          const wait = retryDelayMs(attempt, response.headers.get('Retry-After'));
          if (Date.now() + wait < deadline) {
            await response.body?.cancel().catch(() => undefined);
            await sleep(wait);
            continue;
          }
        }
        const fault: unknown = await response.json().catch(() => undefined);
        const data = typeof fault === 'object' && fault !== null ? (fault as Record<string, unknown>) : {};
        throw apiError(response.status, {
          status: response.status,
          code: typeof data.error === 'string' ? redact(data.error, apiKey) : undefined,
          requestId:
            response.headers.get('X-Request-Id') ??
            (typeof data.request_id === 'string' ? data.request_id : undefined),
          retryAfter: response.headers.get('Retry-After') ?? undefined,
        });
      }

      try {
        return await read(response);
      } catch (cause) {
        if (cause instanceof ZddyError) throw cause;
        throw failed(cause, 'response');
      }
    }
  }

  json<T>(method: string, path: string, input: RequestInput = {}): Promise<T> {
    return this.#exchange(method, path, input, async (response) => {
      if (response.status === 204) return {} as T;
      const value: unknown = await response.json();
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new ZddyConnectionError(`zddy API returned an unexpected body: ${method} ${path.split('?')[0]}`);
      }
      return value as T;
    });
  }

  bytes(method: string, path: string, input: RequestInput = {}): Promise<Uint8Array> {
    return this.#exchange(method, path, { ...input, accept: 'application/octet-stream' }, async (response) =>
      new Uint8Array(await response.arrayBuffer()),
    );
  }
}

function resolveSettings(config: ZddyConfig): Settings {
  const raw = (config.baseUrl ?? config.apiUrl ?? readEnv('ZDDY_API_URL') ?? DEFAULT_API_URL).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('zddy baseUrl must be an absolute http(s) URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new TypeError(`zddy baseUrl must use https (got ${url.protocol}//${url.host})`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError('zddy baseUrl must not contain credentials, query, or fragment');
  }
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('No fetch implementation available; pass `fetch` to zddy()');
  }
  return {
    apiKey: config.apiKey || readEnv('ZDDY_API_KEY'),
    baseUrl: url.href.replace(/\/+$/, '').replace(/\/v1$/, ''),
    timeoutMs: duration(config.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'timeoutMs'),
    commandTimeoutMs: duration(config.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, 'commandTimeoutMs'),
    maxSyncExecMs: duration(config.maxSyncExecMs, DEFAULT_MAX_SYNC_EXEC_MS, 'maxSyncExecMs'),
    maxOutputBytes: duration(config.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes'),
    image: config.image,
    region: config.region,
    workspaceDir: config.workspaceDir ?? '/workspace',
    scratchDir: config.scratchDir ?? '/tmp',
    publicPreviews: config.publicPreviews ?? false,
    fetch: config.fetch ?? ((input, init) => globalThis.fetch(input, init)),
  };
}

function egressOf(egress: unknown): ZddyEgressOptions | undefined {
  if (egress === undefined) return { mode: 'open' };
  if (egress === false || egress === null) return { mode: 'offline' };
  if (Array.isArray(egress)) {
    return { mode: 'allowlist', allow: egress.filter((h): h is string => typeof h === 'string') };
  }
  if (typeof egress === 'object' && egress !== null && 'mode' in egress) {
    const candidate = egress as { mode?: unknown; allow?: unknown };
    if (candidate.mode === 'offline' || candidate.mode === 'allowlist' || candidate.mode === 'open') {
      return {
        mode: candidate.mode,
        allow: Array.isArray(candidate.allow)
          ? candidate.allow.filter((h): h is string => typeof h === 'string')
          : undefined,
      };
    }
  }
  return undefined;
}

function positiveIntOption(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

function resolveBoxSizing(raw: Record<string, unknown>): { vcpus?: number; memory_mb?: number } {
  let preset: ZddySizeSpec | undefined;
  if (raw.size !== undefined) {
    if (typeof raw.size !== 'string') {
      throw new TypeError('size must be a valid zddy size profile (small, medium, large, xlarge)');
    }
    const key = raw.size.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ZDDY_SIZE_PROFILES, key)) {
      preset = ZDDY_SIZE_PROFILES[key as ZddySandboxSize];
    } else if (Object.prototype.hasOwnProperty.call(ZDDY_STANDARD_SIZES, key)) {
      preset = ZDDY_STANDARD_SIZES[key as InstanceSizeClass];
    } else {
      throw new TypeError(`Unknown zddy size ${JSON.stringify(raw.size)}. Expected small, medium, large, or xlarge.`);
    }
  }
  const vcpus =
    positiveIntOption(raw.vcpus, 'vcpus') ??
    positiveIntOption(raw.cpu, 'cpu') ??
    positiveIntOption(raw.cpus, 'cpus') ??
    preset?.vcpus;
  const memory_mb =
    positiveIntOption(raw.memory_mb, 'memory_mb') ??
    positiveIntOption(raw.memoryMiB, 'memoryMiB') ??
    positiveIntOption(raw.memoryMb, 'memoryMb') ??
    positiveIntOption(raw.memory, 'memory') ??
    preset?.memoryMiB;
  return { vcpus, memory_mb };
}

function snapshotOf(wire: SnapshotWire, fallbackName?: string): ZddySnapshot {
  const name = wire.name ?? wire.id ?? fallbackName;
  if (!name) {
    throw new ZddyConnectionError('zddy API returned a snapshot without a name');
  }
  return {
    id: name,
    name,
    sourceSandboxId: wire.source_box_id,
    createdAt: typeof wire.created_at_ms === 'number' ? new Date(wire.created_at_ms) : undefined,
  };
}

function volumeOf(wire: VolumeWire, fallbackName?: string): ZddyVolume {
  const id = wire.id ?? wire.name ?? fallbackName;
  if (!id) {
    throw new ZddyConnectionError('zddy API returned a volume without an id');
  }
  return {
    id,
    name: wire.name ?? fallbackName ?? id,
    sizeMb: typeof wire.size_mb === 'number' ? wire.size_mb : undefined,
    createdAt: typeof wire.created_at_ms === 'number' ? new Date(wire.created_at_ms) : undefined,
  };
}

function resolveVolumeMounts(raw: unknown): ZddyVolumeMountWire[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new TypeError('volumes must be an array of volume mounts');
  }
  if (raw.length === 0) return undefined;
  return raw.map((entry): ZddyVolumeMountWire => {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError('each volume mount must be an object');
    }
    const record = entry as Record<string, unknown>;
    let id: string | undefined;
    if (typeof record.id === 'string' && record.id) {
      id = record.id;
    } else if (typeof record.volume_id === 'string' && record.volume_id) {
      id = record.volume_id;
    } else if (typeof record.volume === 'string' && record.volume) {
      id = record.volume;
    } else if (typeof record.volume === 'object' && record.volume !== null) {
      const ref = record.volume as { id?: unknown; name?: unknown };
      if (typeof ref.id === 'string' && ref.id) id = ref.id;
      else if (typeof ref.name === 'string' && ref.name) id = ref.name;
    } else if (typeof record.name === 'string' && record.name) {
      id = record.name;
    }
    const mountPath =
      typeof record.mount_path === 'string'
        ? record.mount_path
        : typeof record.mountPath === 'string'
          ? record.mountPath
          : undefined;
    if (!id || !mountPath) {
      throw new TypeError('each volume mount requires a volume id/name and mountPath');
    }
    const readOnly =
      typeof record.read_only === 'boolean'
        ? record.read_only
        : typeof record.readOnly === 'boolean'
          ? record.readOnly
          : typeof record.readonly === 'boolean'
            ? record.readonly
            : undefined;
    return readOnly === undefined ? { id, mount_path: mountPath } : { id, mount_path: mountPath, read_only: readOnly };
  });
}

function toSandbox(http: ZddyHttp, box: ZddyBox, envs: Record<string, string> = {}): ZddySandbox {
  if (typeof box.id !== 'string' || !box.id) {
    throw new ZddyConnectionError('zddy API returned a sandbox without an id');
  }
  return { id: box.id, http, envs: { ...envs }, box };
}

function execWire(
  sandbox: ZddySandbox,
  body: { cmd: string; cwd?: string; env?: Record<string, string>; timeout_ms: number; background?: boolean },
): Promise<ExecWire> {
  return sandbox.http.json<ExecWire>('POST', boxPath(sandbox.id, '/exec'), {
    json: body,
    timeoutMs: Math.max(sandbox.http.settings.timeoutMs, body.timeout_ms + EXEC_GRACE_MS),
  });
}

function helperExec(sandbox: ZddySandbox, cmd: string): Promise<ExecWire> {
  return execWire(sandbox, { cmd, timeout_ms: HELPER_TIMEOUT_MS });
}

async function helperOk(sandbox: ZddySandbox, cmd: string, what: string): Promise<ExecWire> {
  const result = await helperExec(sandbox, cmd);
  if (result.exit_code !== 0 || result.timed_out) {
    throw new ZddyError(
      `${what} failed in sandbox ${sandbox.id}: ${(result.stderr ?? '').trim() || `exit code ${result.exit_code}`}`,
    );
  }
  return result;
}

function scratchFile(sandbox: ZddySandbox, suffix: string): string {
  return `${sandbox.http.settings.scratchDir.replace(/\/+$/, '')}/.zddy-${suffix}`;
}

async function writeViaExec(sandbox: ZddySandbox, path: string, bytes: Uint8Array): Promise<void> {
  const target = shellPath(path);
  if (bytes.length === 0) {
    await helperOk(sandbox, `: > ${target}`, 'File write');
    return;
  }
  for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK_BYTES) {
    const chunk = toBase64(bytes.subarray(offset, offset + WRITE_CHUNK_BYTES));
    await helperOk(
      sandbox,
      `printf %s '${chunk}' | base64 -d ${offset === 0 ? '>' : '>>'} ${target}`,
      'File write',
    );
  }
}

async function readViaExec(
  sandbox: ZddySandbox,
  path: string,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Uint8Array | undefined> {
  const target = shellPath(path);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let index = 0; total < maxBytes; index++) {
    const result = await helperExec(
      sandbox,
      `[ -f ${target} ] || exit ${MISSING_EXIT_CODE}; ` +
        `dd if=${target} bs=${READ_CHUNK_BYTES} skip=${index} count=1 2>/dev/null | base64 | tr -d '\\n'`,
    );
    if (result.exit_code === MISSING_EXIT_CODE) return undefined;
    if (result.exit_code !== 0) {
      throw new ZddyError(
        `File read failed in sandbox ${sandbox.id}: ${(result.stderr ?? '').trim() || `exit code ${result.exit_code}`}`,
      );
    }
    const chunk = fromBase64(result.stdout ?? '');
    parts.push(chunk);
    total += chunk.length;
    if (chunk.length < READ_CHUNK_BYTES) break;
  }
  return concat(parts);
}

async function inlineCommand(sandbox: ZddySandbox, command: string, keepScript = false): Promise<string> {
  if (encoder.encode(command).length <= INLINE_COMMAND_BYTES_MAX) return command;
  const script = scratchFile(sandbox, `${token()}.cmd`);
  await writeViaExec(sandbox, script, encoder.encode(command));
  const quoted = shellQuote(script);
  return keepScript ? `sh ${quoted}` : `sh ${quoted}; __zddy_rc=$?; rm -f ${quoted}; exit $__zddy_rc`;
}

async function runAttached(
  sandbox: ZddySandbox,
  command: string,
  context: { cwd?: string; env?: Record<string, string> },
  timeout: number,
  started: number,
): Promise<CommandResult> {
  const cmd = await inlineCommand(sandbox, command);
  const wire = await execWire(sandbox, { cmd, ...context, timeout_ms: timeout });
  const timedOut = wire.timed_out === true;
  let exitCode = typeof wire.exit_code === 'number' ? wire.exit_code : 1;
  if (exitCode === 0 && wire.signal) exitCode = 128 + wire.signal;
  if (timedOut && exitCode === 0) exitCode = TIMEOUT_EXIT_CODE;
  let stderr = wire.stderr ?? '';
  if (timedOut) {
    stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}zddy: command timed out after ${timeout} ms\n`;
  }
  return {
    stdout: wire.stdout ?? '',
    stderr,
    exitCode,
    durationMs: Date.now() - started,
  };
}

function inWorkspace(sandbox: ZddySandbox, path: string): boolean {
  if (path.split('/').includes('..')) return false;
  if (!path.startsWith('/')) return true;
  const root = sandbox.http.settings.workspaceDir.replace(/\/+$/, '');
  return path === root || path.startsWith(`${root}/`);
}

function isUnsupportedFsStatus(error: unknown): boolean {
  return error instanceof ZddyError && error.status !== undefined && [400, 403, 413, 422].includes(error.status);
}

function missingFile(sandbox: ZddySandbox, path: string): ZddyNotFoundError {
  return new ZddyNotFoundError(`No such file in sandbox ${sandbox.id}: ${path}`, {
    status: 404,
    code: 'not_found',
  });
}

export const zddy = defineProvider<ZddySandbox, ZddyConfig, unknown, ZddySnapshot, ZddyVolume>({
  name: PROVIDER_NAME,
  regions: zddyRegions,
  sizes: zddySizes,
  methods: {
    instances: {
      lifetime: zddyLifetime,
      commandLimit: zddyCommandLimit,
      pauseCapabilities: zddyPauseCapabilities,

      create: async (config: ZddyConfig, options: CreateInstanceOptions = {}) => {
        const settings = resolveSettings(config);
        const http = new ZddyHttp(settings);
        const raw = options as Record<string, unknown>;
        const metadataName = typeof options.metadata?.name === 'string' ? options.metadata.name : undefined;
        const snapshotId = typeof options.snapshotId === 'string' ? options.snapshotId : undefined;
        const requestedImage = snapshotId
          ? undefined
          : typeof options.image === 'string'
            ? options.image
            : typeof options.templateId === 'string'
              ? options.templateId
              : settings.image;
        const sizing = snapshotId ? {} : resolveBoxSizing(raw);
        const volumes = resolveVolumeMounts(raw.volumes);
        const rawTimeout = options.timeout ?? raw.timeout;
        let ttlSeconds: number | undefined;
        if (rawTimeout !== undefined) {
          if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
            throw new TypeError('timeout must be a positive number of milliseconds');
          }
          ttlSeconds = Math.max(1, Math.ceil(rawTimeout / 1000));
        }

        const box = await http.json<ZddyBox>('POST', '/v1/boxes', {
          json: {
            name: options.name ?? metadataName,
            region: typeof raw.region === 'string' ? raw.region : settings.region,
            image: requestedImage,
            from_snapshot: snapshotId,
            vcpus: sizing.vcpus,
            memory_mb: sizing.memory_mb,
            ttl_seconds: ttlSeconds,
            volumes,
            egress: snapshotId && raw.egress === undefined ? undefined : egressOf(raw.egress),
          },
        });
        const instance = toSandbox(http, box, options.envs);
        return { instance, instanceId: instance.id };
      },

      getById: async (config: ZddyConfig, instanceId: string) => {
        const http = new ZddyHttp(resolveSettings(config));
        try {
          const box = await http.json<ZddyBox>('GET', boxPath(instanceId));
          const instance = toSandbox(http, box);
          return { instance, instanceId: instance.id };
        } catch (error) {
          if (error instanceof ZddyNotFoundError) return null;
          throw error;
        }
      },

      list: async (config: ZddyConfig) => {
        const http = new ZddyHttp(resolveSettings(config));
        const { boxes } = await http.json<{ boxes?: ZddyBox[] }>('GET', '/v1/boxes');
        return (boxes ?? []).map((box) => {
          const instance = toSandbox(http, box);
          return { instance, instanceId: instance.id };
        });
      },

      destroy: async (config: ZddyConfig, instanceId: string) => {
        const http = new ZddyHttp(resolveSettings(config));
        try {
          await http.json('DELETE', boxPath(instanceId));
        } catch (error) {
          if (!(error instanceof ZddyNotFoundError)) throw error;
        }
      },

      runCommand: async (
        sandbox: ZddySandbox,
        command: string,
        options: RunCommandOptions = {},
      ): Promise<CommandResult> => {
        if (typeof command !== 'string' || !command.trim()) {
          throw new TypeError('command must be a non-empty string');
        }
        if (command.includes('\0')) {
          throw new TypeError('command must not contain NUL bytes');
        }
        const started = Date.now();
        const timeout = duration(options.timeout, sandbox.http.settings.commandTimeoutMs, 'timeout');
        const merged = { ...sandbox.envs, ...options.env };
        const context = { cwd: options.cwd, env: Object.keys(merged).length ? merged : undefined };
        const maxSync = sandbox.http.settings.maxSyncExecMs;

        if (options.background) {
          const cmd = await inlineCommand(sandbox, command, true);
          await execWire(sandbox, { cmd, ...context, timeout_ms: Math.min(timeout, maxSync), background: true });
          return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - started };
        }

        return runAttached(sandbox, command, context, Math.min(timeout, maxSync), started);
      },

      getInfo: async (sandbox: ZddySandbox): Promise<InstanceInfo> => {
        sandbox.box = await sandbox.http.json<ZddyBox>('GET', boxPath(sandbox.id));
        const box = sandbox.box;
        return {
          id: sandbox.id,
          provider: PROVIDER_NAME,
          status: box.state === undefined || box.state === 'running' ? 'running' : 'stopped',
          createdAt: new Date(typeof box.created_at_ms === 'number' ? box.created_at_ms : Date.now()),
          timeout: typeof box.ttl_seconds === 'number' ? box.ttl_seconds * 1000 : 0,
          metadata: {
            state: box.state,
            name: box.name ?? undefined,
            image: box.image ?? undefined,
            region: box.region,
            vcpus: box.vcpus,
            memoryMb: box.memory_mb ?? box.ram_mb,
            ramMb: box.ram_mb ?? box.memory_mb,
            bootMs: box.boot_ms,
          },
        };
      },

      getUrl: async (
        sandbox: ZddySandbox,
        options: { port: number; protocol?: string; public?: boolean },
      ): Promise<string> => {
        const { port, protocol } = options;
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          throw new RangeError('port must be an integer from 1 to 65535');
        }
        const exposure = await sandbox.http.json<{ preview_url?: string | null; api_preview_path?: string }>(
          'POST',
          boxPath(sandbox.id, '/expose'),
          { json: { port, public: options.public ?? sandbox.http.settings.publicPreviews } },
        );
        const url = exposure.preview_url
          ? exposure.preview_url
          : sandbox.http.settings.baseUrl + (exposure.api_preview_path ?? boxPath(sandbox.id, '/preview/'));
        return protocol ? url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, `${protocol.replace(/:?\/*$/, '')}://`) : url;
      },

      pause: async (sandbox: ZddySandbox): Promise<void> => {
        await sandbox.http.json('POST', boxPath(sandbox.id, '/hibernate'), { json: {} });
      },

      resume: async (sandbox: ZddySandbox): Promise<ZddySandbox> => {
        await sandbox.http.json('POST', boxPath(sandbox.id, '/wake'), { json: {} });
        return sandbox;
      },

      getInstance: (sandbox: ZddySandbox): ZddySandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: ZddySandbox, path: string): Promise<string> => {
          requirePath(path);
          if (inWorkspace(sandbox, path)) {
            try {
              const bytes = await sandbox.http.bytes('GET', filePath(sandbox.id, path), {
                timeoutMs: Math.max(sandbox.http.settings.timeoutMs, LARGE_FS_TRANSFER_TIMEOUT_MS),
              });
              return new TextDecoder().decode(bytes);
            } catch (error) {
              if (error instanceof ZddyNotFoundError) throw missingFile(sandbox, path);
              if (!isUnsupportedFsStatus(error)) throw error;
            }
          }
          const bytes = await readViaExec(sandbox, path);
          if (bytes === undefined) throw missingFile(sandbox, path);
          return new TextDecoder().decode(bytes);
        },

        writeFile: async (sandbox: ZddySandbox, path: string, content: string | Uint8Array): Promise<void> => {
          requirePath(path);
          const bytes = typeof content === 'string' ? encoder.encode(content) : content;
          if (inWorkspace(sandbox, path) && bytes.length <= FS_FILE_BYTES_MAX) {
            try {
              const timeoutMs =
                bytes.length >= LARGE_FS_TRANSFER_THRESHOLD_BYTES
                  ? Math.max(sandbox.http.settings.timeoutMs, LARGE_FS_TRANSFER_TIMEOUT_MS)
                  : undefined;
              await sandbox.http.json('PUT', filePath(sandbox.id, path), { data: bytes, timeoutMs });
              return;
            } catch (error) {
              if (!isUnsupportedFsStatus(error) || bytes.length > EXEC_FS_FALLBACK_BYTES_MAX) throw error;
            }
          }
          await writeViaExec(sandbox, path, bytes);
        },

        mkdir: async (sandbox: ZddySandbox, path: string): Promise<void> => {
          await helperOk(sandbox, `mkdir -p ${shellPath(requirePath(path))}`, 'mkdir');
        },

        readdir: async (sandbox: ZddySandbox, path: string): Promise<FileEntry[]> => {
          requirePath(path);
          let names: string[] | undefined;
          if (inWorkspace(sandbox, path)) {
            try {
              const listing = await sandbox.http.json<{ entries?: unknown }>(
                'GET',
                filePath(sandbox.id, path, true),
              );
              if (Array.isArray(listing.entries)) {
                names = listing.entries.filter((n): n is string => typeof n === 'string');
              }
            } catch (error) {
              if (error instanceof ZddyNotFoundError) throw missingFile(sandbox, path);
              if (!isUnsupportedFsStatus(error)) throw error;
            }
          }
          if (names === undefined) {
            const target = shellPath(path);
            const result = await helperExec(sandbox, `[ -d ${target} ] || exit ${MISSING_EXIT_CODE}; ls -1Ap ${target}`);
            if (result.exit_code === MISSING_EXIT_CODE) throw missingFile(sandbox, path);
            if (result.exit_code !== 0) {
              throw new ZddyError(
                `readdir failed in sandbox ${sandbox.id}: ${(result.stderr ?? '').trim() || `exit code ${result.exit_code}`}`,
              );
            }
            names = (result.stdout ?? '').split('\n');
          }
          return names
            .filter((name) => name !== '' && name !== './' && name !== '../')
            .map((name) =>
              name.endsWith('/')
                ? { name: name.slice(0, -1), type: 'directory' as const }
                : { name, type: 'file' as const },
            );
        },

        exists: async (sandbox: ZddySandbox, path: string): Promise<boolean> => {
          const result = await helperExec(sandbox, `[ -e ${shellPath(requirePath(path))} ]`);
          return result.exit_code === 0;
        },

        remove: async (sandbox: ZddySandbox, path: string): Promise<void> => {
          requirePath(path);
          if (inWorkspace(sandbox, path)) {
            try {
              await sandbox.http.json('DELETE', filePath(sandbox.id, path));
              return;
            } catch (error) {
              if (!(error instanceof ZddyNotFoundError) && !isUnsupportedFsStatus(error)) throw error;
            }
          }
          await helperOk(sandbox, `rm -rf -- ${shellPath(path)}`, 'remove');
        },
      },
    },

    snapshot: {
      create: async (config: ZddyConfig, instanceId: string, options: CreateSnapshotOptions = {}) => {
        const http = new ZddyHttp(resolveSettings(config));
        const name = options.name ?? `snapshot-${globalThis.crypto.randomUUID()}`;
        const wire = await http.json<SnapshotWire>('POST', '/v1/snapshots', {
          json: { box_id: instanceId, name },
        });
        return snapshotOf(wire, name);
      },

      list: async (config: ZddyConfig) => {
        const http = new ZddyHttp(resolveSettings(config));
        const { snapshots } = await http.json<{ snapshots?: SnapshotWire[] }>('GET', '/v1/snapshots');
        return (snapshots ?? []).map((entry) => snapshotOf(entry));
      },

      delete: async (config: ZddyConfig, snapshotId: string) => {
        const http = new ZddyHttp(resolveSettings(config));
        try {
          await http.json('DELETE', `/v1/snapshots/${segment(snapshotId)}`);
        } catch (error) {
          if (!(error instanceof ZddyNotFoundError)) throw error;
        }
      },
    },

    volume: {
      create: async (config: ZddyConfig, options: CreateVolumeOptions): Promise<ZddyVolume> => {
        const http = new ZddyHttp(resolveSettings(config));
        const sizeMb =
          typeof options.sizeBytes === 'number' && Number.isFinite(options.sizeBytes) && options.sizeBytes > 0
            ? Math.max(64, Math.ceil(options.sizeBytes / (1024 * 1024)))
            : undefined;
        const wire = await http.json<VolumeWire>('POST', '/v1/volumes', {
          json: { name: options.name, size_mb: sizeMb },
        });
        return volumeOf(wire, options.name);
      },

      get: async (config: ZddyConfig, volumeIdOrName: string): Promise<ZddyVolume | null> => {
        const http = new ZddyHttp(resolveSettings(config));
        try {
          const wire = await http.json<VolumeWire>('GET', `/v1/volumes/${segment(volumeIdOrName)}`);
          return volumeOf(wire);
        } catch (error) {
          if (error instanceof ZddyNotFoundError) return null;
          throw error;
        }
      },

      list: async (config: ZddyConfig, options: ListVolumesOptions = {}): Promise<ZddyVolume[]> => {
        const http = new ZddyHttp(resolveSettings(config));
        const { volumes } = await http.json<{ volumes?: VolumeWire[] }>('GET', '/v1/volumes');
        const mapped = (volumes ?? []).map((entry) => volumeOf(entry));
        return typeof options.limit === 'number' && options.limit >= 0 ? mapped.slice(0, options.limit) : mapped;
      },

      delete: async (config: ZddyConfig, volumeIdOrName: string): Promise<void> => {
        const http = new ZddyHttp(resolveSettings(config));
        try {
          await http.json('DELETE', `/v1/volumes/${segment(volumeIdOrName)}`);
        } catch (error) {
          if (!(error instanceof ZddyNotFoundError)) throw error;
        }
      },
    },
  },
});

export default zddy;
