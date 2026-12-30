import { describe, expect, it } from 'vitest';
import { DEFAULT_API_URL, DEFAULT_BROWSER_API_URL, zddyBrowser } from '../index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@computesdk/zddy-browser', () => {
  it('defaults to https://api.zddy.dev/v1/browsers and handles canonical /v1/browsers/sessions lifecycle', async () => {
    expect(DEFAULT_API_URL).toBe('https://api.zddy.dev/v1/browsers');
    expect(DEFAULT_BROWSER_API_URL).toBe('https://api.zddy.dev/v1/browsers');

    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer secret_browser_key');

      if (method === 'POST' && input === 'https://api.zddy.dev/v1/browsers/sessions') {
        return jsonResponse(
          {
            session_id: 'abcdef0123456789',
            ws_url: 'wss://api.zddy.dev/v1/browsers/connect?token=tok123',
            cdp_http_url: 'https://api.zddy.dev/v1/browsers/sessions/abcdef0123456789',
            expires_at_ms: 1_900_000_000_000,
          },
          201,
        );
      }
      if (method === 'GET' && input === 'https://api.zddy.dev/v1/browsers/sessions') {
        return jsonResponse({ sessions: [{ session_id: 'abcdef0123456789', expires_at_ms: 1_900_000_000_000 }] });
      }
      if (method === 'GET' && input === 'https://api.zddy.dev/v1/browsers/sessions/abcdef0123456789/json/version') {
        return jsonResponse({
          Browser: 'Zddy Browser Cloud',
          'Protocol-Version': '1.3',
          webSocketDebuggerUrl: 'wss://api.zddy.dev/v1/browsers/connect?token=tok456',
        });
      }
      if (method === 'DELETE' && input === 'https://api.zddy.dev/v1/browsers/sessions/abcdef0123456789') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const prevUrl = process.env.ZDDY_BROWSER_API_URL;
    delete process.env.ZDDY_BROWSER_API_URL;
    try {
      const provider = zddyBrowser({ apiKey: 'secret_browser_key', fetch: mockFetch });
      const created = await provider.session.create();
      expect(created.sessionId).toBe('abcdef0123456789');
      expect(created.connectUrl).toBe('wss://api.zddy.dev/v1/browsers/connect?token=tok123');

      const listed = await provider.session.list();
      expect(listed.map((s) => s.sessionId)).toEqual(['abcdef0123456789']);

      const fetched = await provider.session.getById('abcdef0123456789');
      expect(fetched?.connectUrl).toBe('wss://api.zddy.dev/v1/browsers/connect?token=tok456');

      expect(await provider.session.getById('missing')).toBeNull();
      expect(await provider.getConnectUrl('abcdef0123456789')).toBe(
        'wss://api.zddy.dev/v1/browsers/connect?token=tok456',
      );

      await created.destroy();
    } finally {
      if (prevUrl !== undefined) process.env.ZDDY_BROWSER_API_URL = prevUrl;
    }
  });

  it('preserves ZDDY_BROWSER_API_URL override and legacy https://browser.zddy.dev /v1/sessions routes', async () => {
    const seen: string[] = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      seen.push(`${method} ${input}`);
      if (method === 'POST' && input === 'https://browser.zddy.dev/v1/sessions') {
        return jsonResponse(
          {
            session_id: 'legacy0123456789',
            ws_url: 'wss://browser.zddy.dev/connect?token=leg1',
            cdp_http_url: 'https://browser.zddy.dev/v1/sessions/legacy0123456789',
          },
          201,
        );
      }
      if (method === 'GET' && input === 'https://browser.zddy.dev/v1/sessions/legacy0123456789/json/version') {
        return jsonResponse({ webSocketDebuggerUrl: 'wss://browser.zddy.dev/connect?token=leg2' });
      }
      if (method === 'DELETE' && input === 'https://browser.zddy.dev/v1/sessions/legacy0123456789') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const prevUrl = process.env.ZDDY_BROWSER_API_URL;
    process.env.ZDDY_BROWSER_API_URL = 'https://browser.zddy.dev';
    try {
      const provider = zddyBrowser({ apiKey: 'secret_browser_key', fetch: mockFetch });
      const created = await provider.session.create();
      expect(created.connectUrl).toBe('wss://browser.zddy.dev/connect?token=leg1');
      expect(await provider.getConnectUrl(created.sessionId)).toBe('wss://browser.zddy.dev/connect?token=leg2');
      await created.destroy();
      expect(seen).toEqual([
        'POST https://browser.zddy.dev/v1/sessions',
        'GET https://browser.zddy.dev/v1/sessions/legacy0123456789/json/version',
        'DELETE https://browser.zddy.dev/v1/sessions/legacy0123456789',
      ]);
    } finally {
      if (prevUrl !== undefined) process.env.ZDDY_BROWSER_API_URL = prevUrl;
      else delete process.env.ZDDY_BROWSER_API_URL;
    }
  });

  it('supports bare https://api.zddy.dev baseUrl by appending /v1/browsers/sessions', async () => {
    const seen: string[] = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      seen.push(`${init?.method ?? 'GET'} ${input}`);
      return jsonResponse(
        {
          session_id: 'bare0123456789ab',
          ws_url: 'wss://api.zddy.dev/v1/browsers/connect?token=bare1',
        },
        201,
      );
    };
    const provider = zddyBrowser({ apiKey: 'k', baseUrl: 'https://api.zddy.dev', fetch: mockFetch });
    const created = await provider.session.create();
    expect(created.connectUrl).toBe('wss://api.zddy.dev/v1/browsers/connect?token=bare1');
    expect(seen).toEqual(['POST https://api.zddy.dev/v1/browsers/sessions']);
  });

  it('redacts apiKey and tokens from error messages and allows loopback http', async () => {
    const mockFetch = async (): Promise<Response> =>
      new Response('denied key=super_secret_key token=leak_me', { status: 403 });

    const provider = zddyBrowser({
      apiKey: 'super_secret_key',
      apiUrl: 'http://127.0.0.1:18847',
      fetch: mockFetch,
    });
    await expect(provider.session.create()).rejects.toThrow(/key=\*\*\* token=\*\*\*/);
  });
});
