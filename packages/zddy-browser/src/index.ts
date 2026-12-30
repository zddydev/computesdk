/**
 * zddy Browser Provider - Factory-based Implementation
 *
 * Managed isolated Chromium microVM sessions running behind zddy's authenticated CDP
 * WebSocket gateway (`https://api.zddy.dev/v1/browsers`).
 */

import { defineBrowserProvider } from '@computesdk/provider';
import type { BrowserSession, CreateBrowserSessionOptions } from '@computesdk/provider';

export interface ZddyBrowserSession {
  session_id: string;
  ws_url?: string;
  cdp_http_url?: string;
  expires_at_ms?: number;
  cost_per_hour_usd?: number;
}

export interface ZddyBrowserConfig {
  /** zddy browser cloud API key. Falls back to `ZDDY_BROWSER_API_KEY`. */
  apiKey?: string;
  /**
   * zddy browser cloud base URL. Falls back to `ZDDY_BROWSER_API_URL`,
   * then `https://api.zddy.dev/v1/browsers`.
   */
  apiUrl?: string;
  /** Alias of `apiUrl` for consistency with other providers. */
  baseUrl?: string;
  /** Per-call HTTP deadline in milliseconds. Defaults to `30_000`. */
  timeout?: number;
  /** Custom `fetch` implementation. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export class ZddyBrowserApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ZddyBrowserApiError';
  }
}

export const DEFAULT_API_URL = 'https://api.zddy.dev/v1/browsers';
export const DEFAULT_BROWSER_API_URL = DEFAULT_API_URL;
const CREATE_DEADLINE_MS = 60_000;
const DEFAULT_DEADLINE_MS = 30_000;
const MAX_RETRIES = 2;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/zddy-browser] '${field}' is ignored: ${reason}`);
}

function readEnv(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return value === undefined || value === '' ? undefined : value;
}

function redact(text: string, apiKey: string): string {
  let safe = apiKey ? text.split(apiKey).join('***') : text;
  safe = safe.replace(/(token=)[^\s&"']+/gi, '$1***');
  return safe;
}

function segment(id: string): string {
  if (typeof id !== 'string' || !id || id === '.' || id === '..') {
    throw new TypeError('Invalid sessionId');
  }
  return encodeURIComponent(id);
}

function resolveConfig(config: ZddyBrowserConfig) {
  const apiKey = config.apiKey || readEnv('ZDDY_BROWSER_API_KEY') || '';
  if (!apiKey) {
    throw new Error(
      `Missing zddy browser API key. Provide 'apiKey' in config or set ZDDY_BROWSER_API_KEY environment variable.`,
    );
  }

  const rawUrl = (
    config.apiUrl ||
    config.baseUrl ||
    readEnv('ZDDY_BROWSER_API_URL') ||
    DEFAULT_API_URL
  ).trim();

  const url = new URL(rawUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`zddy browser apiUrl must use https (got ${url.protocol}//${url.host})`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('zddy browser apiUrl must not contain credentials, a query, or a fragment');
  }

  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('No fetch implementation available; pass `fetch` to zddyBrowser()');
  }

  const trimmedPath = url.pathname.replace(/\/+$/, '');
  const apiUrl = `${url.origin}${trimmedPath}`;
  const sessionsPath = trimmedPath.endsWith('/v1/browsers')
    ? '/sessions'
    : url.hostname.toLowerCase() === 'api.zddy.dev' && trimmedPath === ''
      ? '/v1/browsers/sessions'
      : '/v1/sessions';

  return {
    apiKey,
    apiUrl,
    sessionsPath,
    timeout: config.timeout,
    fetch: config.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init)),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function apiRequest<T>(
  cfg: ReturnType<typeof resolveConfig>,
  method: string,
  path: string,
  options: { body?: Record<string, unknown>; deadlineMs?: number; retry?: boolean } = {},
): Promise<{ status: number; data: T }> {
  const deadlineMs = options.deadlineMs ?? cfg.timeout ?? DEFAULT_DEADLINE_MS;
  const retryable = options.retry ?? (method === 'GET' || method === 'DELETE');
  const deadline = Date.now() + deadlineMs;

  for (let attempt = 0; ; attempt++) {
    const remaining = Math.max(1, deadline - Date.now());
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    let response: Response;
    let text: string;
    try {
      response = await cfg.fetch(`${cfg.apiUrl}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(remaining),
        redirect: 'manual',
      });
      text = await response.text();
    } catch (error) {
      if (retryable && attempt < MAX_RETRIES && Date.now() + 250 < deadline) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw Object.assign(
        new Error(`zddy browser ${method} ${path} failed: ${redact(reason, cfg.apiKey)}`),
        { cause: error },
      );
    }

    if (response.ok) {
      if (response.status === 204 || !text.trim()) {
        return { status: response.status, data: {} as T };
      }
      return { status: response.status, data: JSON.parse(text) as T };
    }

    const safeText = redact(text, cfg.apiKey);
    let parsed: { error?: unknown; message?: unknown } = {};
    try {
      parsed = (JSON.parse(safeText) as { error?: unknown; message?: unknown }) ?? {};
    } catch {
      // plain text response
    }
    const code = typeof parsed.error === 'string' ? parsed.error : undefined;
    const message =
      typeof parsed.message === 'string'
        ? parsed.message
        : code ?? (safeText.slice(0, 300) || response.statusText || `HTTP ${response.status}`);

    if (retryable && RETRYABLE_STATUSES.has(response.status) && attempt < MAX_RETRIES && Date.now() + 250 < deadline) {
      await sleep(250 * 2 ** attempt);
      continue;
    }

    throw new ZddyBrowserApiError(
      response.status,
      `zddy browser ${method} ${path} failed (${response.status}): ${redact(message, cfg.apiKey)}`,
      code,
    );
  }
}

function warnUnsupportedOptions(options?: CreateBrowserSessionOptions) {
  if (!options) return;
  if (options.proxies) warnOnce('proxies', 'zddy browser cloud does not configure per-session proxies yet.');
  if (options.stealth) warnOnce('stealth', 'zddy browser cloud runs standard Chromium without custom stealth overrides.');
  if (options.recording) warnOnce('recording', 'zddy browser cloud does not expose session replay recordings via ComputeSDK.');
  if (options.logging) warnOnce('logging', 'zddy browser cloud does not expose a separate log stream via ComputeSDK.');
  if (options.profileId) warnOnce('profileId', 'zddy browser cloud does not attach persistent profiles via ComputeSDK yet.');
  if (options.extensionIds?.length) warnOnce('extensionIds', 'zddy browser cloud does not load extensions via ComputeSDK.');
  if (options.region) warnOnce('region', 'zddy browser cloud schedules sessions in the gateway region.');
  if (options.saveDownloads) warnOnce('saveDownloads', 'zddy browser cloud does not expose a separate downloads API.');
}

function mapStatus(): BrowserSession['status'] {
  return 'running';
}

export const zddyBrowser = defineBrowserProvider<ZddyBrowserSession, ZddyBrowserConfig>({
  name: 'zddy-browser',
  methods: {
    session: {
      create: async (config: ZddyBrowserConfig, options?: CreateBrowserSessionOptions) => {
        const cfg = resolveConfig(config);
        warnUnsupportedOptions(options);
        const { data } = await apiRequest<ZddyBrowserSession>(cfg, 'POST', cfg.sessionsPath, {
          deadlineMs: cfg.timeout ?? CREATE_DEADLINE_MS,
          retry: false,
        });
        if (!data.session_id || !data.ws_url) {
          throw new Error(`zddy browser POST ${cfg.sessionsPath} returned incomplete session payload`);
        }
        return {
          session: data,
          sessionId: data.session_id,
          connectUrl: data.ws_url,
          status: mapStatus(),
        };
      },

      getById: async (config: ZddyBrowserConfig, sessionId: string) => {
        const cfg = resolveConfig(config);
        try {
          const { data } = await apiRequest<{ webSocketDebuggerUrl?: string }>(
            cfg,
            'GET',
            `${cfg.sessionsPath}/${segment(sessionId)}/json/version`,
          );
          if (!data.webSocketDebuggerUrl) {
            throw new Error(`zddy browser session ${sessionId} did not return webSocketDebuggerUrl`);
          }
          const session: ZddyBrowserSession = {
            session_id: sessionId,
            ws_url: data.webSocketDebuggerUrl,
            cdp_http_url: `${cfg.apiUrl}${cfg.sessionsPath}/${segment(sessionId)}`,
          };
          return {
            session,
            sessionId,
            connectUrl: data.webSocketDebuggerUrl,
            status: mapStatus(),
          };
        } catch (error) {
          if (error instanceof ZddyBrowserApiError && error.status === 404) return null;
          throw error;
        }
      },

      list: async (config: ZddyBrowserConfig) => {
        const cfg = resolveConfig(config);
        const { data } = await apiRequest<{ sessions?: ZddyBrowserSession[] }>(cfg, 'GET', cfg.sessionsPath);
        return (data.sessions ?? [])
          .filter((entry) => Boolean(entry.session_id))
          .map((session) => ({
            session,
            sessionId: session.session_id,
            status: mapStatus(),
          }));
      },

      destroy: async (config: ZddyBrowserConfig, sessionId: string) => {
        const cfg = resolveConfig(config);
        try {
          await apiRequest(cfg, 'DELETE', `${cfg.sessionsPath}/${segment(sessionId)}`);
        } catch (error) {
          if (error instanceof ZddyBrowserApiError && error.status === 404) return;
          throw error;
        }
      },

      getConnectUrl: async (config: ZddyBrowserConfig, sessionId: string) => {
        const cfg = resolveConfig(config);
        const { data } = await apiRequest<{ webSocketDebuggerUrl?: string }>(
          cfg,
          'GET',
          `${cfg.sessionsPath}/${segment(sessionId)}/json/version`,
        );
        if (!data.webSocketDebuggerUrl) {
          throw new Error(`zddy browser session ${sessionId} did not return a connectUrl`);
        }
        return data.webSocketDebuggerUrl;
      },
    },
  },
});

export default zddyBrowser;
