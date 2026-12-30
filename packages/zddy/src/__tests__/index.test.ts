import { describe, expect, it } from 'vitest';
import { DEFAULT_API_URL, ZDDY_SIZE_PROFILES, zddy, zddyMetadata, ZddyAuthError } from '../index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@computesdk/zddy', () => {
  it('exposes provider metadata with unified API default and selectable microVM sizes', () => {
    expect(DEFAULT_API_URL).toBe('https://api.zddy.dev');
    expect(ZDDY_SIZE_PROFILES).toEqual({
      small: { vcpus: 1, memoryMiB: 1024 },
      medium: { vcpus: 2, memoryMiB: 2048 },
      large: { vcpus: 4, memoryMiB: 4096 },
      xlarge: { vcpus: 8, memoryMiB: 8192 },
    });

    const meta = zddyMetadata();
    expect(meta.name).toBe('zddy');
    expect(meta.regions.support()).toEqual({ placement: 'fixed', regions: { 'us-south': ['dfw1'] } });
    expect(meta.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(meta.sandbox.pause).toEqual({ memory: true });

    const allSizes = meta.sizes.list();
    expect(allSizes.map((s) => [s.requested.sizeClass, s.status])).toEqual([
      ['xs', 'supported'],
      ['sm', 'supported'],
      ['md', 'supported'],
      ['lg', 'supported'],
      ['xl', 'supported'],
      ['2xl', 'unsupported'],
      ['3xl', 'unsupported'],
    ]);
    const lg = meta.sizes.resolve('lg');
    expect(lg.status).toBe('supported');
    if (lg.status === 'supported') {
      expect(lg.nativeOptions).toEqual({ vcpus: 4, memory_mb: 8192 });
      expect(lg.resolved).toEqual({ vcpus: 4, memoryMiB: 8192 });
    }
  });

  it('creates a sandbox on https://api.zddy.dev by default, runs commands, reads/writes files, pauses/resumes, and destroys', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string | null }> = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url: input, method, body, auth: headers.get('Authorization') });

      if (method === 'POST' && input === 'https://api.zddy.dev/v1/boxes') {
        return jsonResponse({ id: 'box-1', state: 'running', image: 'zddy/code', region: 'dfw1', created_at_ms: 1_700_000_000_000 }, 201);
      }
      if (method === 'POST' && input === 'https://api.zddy.dev/v1/boxes/box-1/exec') {
        return jsonResponse({ exit_code: 0, stdout: 'v22.0.0\n', stderr: '' });
      }
      if (method === 'PUT' && input.startsWith('https://api.zddy.dev/v1/boxes/box-1/fs')) {
        return jsonResponse({ ok: true });
      }
      if (method === 'GET' && input.startsWith('https://api.zddy.dev/v1/boxes/box-1/fs')) {
        return new Response('hello world', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (method === 'GET' && input === 'https://api.zddy.dev/v1/boxes/box-1') {
        return jsonResponse({ id: 'box-1', state: 'running', image: 'zddy/code', region: 'dfw1', vcpus: 2, memory_mb: 2048, created_at_ms: 1_700_000_000_000 });
      }
      if (method === 'POST' && input === 'https://api.zddy.dev/v1/boxes/box-1/expose') {
        return jsonResponse({ preview_url: 'https://preview.vm.zddy.dev/box-1' });
      }
      if (method === 'POST' && input === 'https://api.zddy.dev/v1/boxes/box-1/hibernate') {
        return jsonResponse({ state: 'hibernated' });
      }
      if (method === 'POST' && input === 'https://api.zddy.dev/v1/boxes/box-1/wake') {
        return jsonResponse({ state: 'running' });
      }
      if (method === 'DELETE' && input === 'https://api.zddy.dev/v1/boxes/box-1') {
        return jsonResponse({ deleted: true });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const prevUrl = process.env.ZDDY_API_URL;
    delete process.env.ZDDY_API_URL;
    try {
      const provider = zddy({ apiKey: 'zddy_test_secret', image: 'zddy/code', fetch: mockFetch });
      const sandbox = await provider.sandbox.create();
      expect(sandbox.sandboxId).toBe('box-1');

      const cmd = await sandbox.runCommand('node -v');
      expect(cmd.exitCode).toBe(0);
      expect(cmd.stdout).toBe('v22.0.0\n');

      await sandbox.filesystem.writeFile('/workspace/a.txt', 'hello world');
      expect(await sandbox.filesystem.readFile('/workspace/a.txt')).toBe('hello world');

      const info = await sandbox.getInfo();
      expect(info.status).toBe('running');
      expect(info.provider).toBe('zddy');
      expect(info.metadata?.vcpus).toBe(2);
      expect(info.metadata?.memoryMb).toBe(2048);

      const url = await sandbox.getUrl({ port: 3000 });
      expect(url).toBe('https://preview.vm.zddy.dev/box-1');

      expect(sandbox.pause).toBeDefined();
      expect(sandbox.resume).toBeDefined();
      await sandbox.pause!();
      await sandbox.resume!();
      await sandbox.destroy();

      const createCall = calls.find((c) => c.method === 'POST' && c.url === 'https://api.zddy.dev/v1/boxes');
      expect(createCall?.auth).toBe('Bearer zddy_test_secret');
      expect(JSON.parse(createCall?.body ?? '{}')).toEqual({
        image: 'zddy/code',
        egress: { mode: 'open' },
      });
    } finally {
      if (prevUrl !== undefined) process.env.ZDDY_API_URL = prevUrl;
    }
  });

  it('preserves ZDDY_API_URL and config.baseUrl overrides for https://vm.zddy.dev', async () => {
    const urls: string[] = [];
    const mockFetch = async (input: string): Promise<Response> => {
      urls.push(input);
      return jsonResponse({ id: 'box-vm', state: 'running' }, 201);
    };
    const prevUrl = process.env.ZDDY_API_URL;
    process.env.ZDDY_API_URL = 'https://vm.zddy.dev';
    try {
      const fromEnv = zddy({ apiKey: 'k', fetch: mockFetch });
      await fromEnv.sandbox.create();
      const fromConfig = zddy({ apiKey: 'k', baseUrl: 'https://vm.zddy.dev/v1', fetch: mockFetch });
      await fromConfig.sandbox.create();
      expect(urls).toEqual(['https://vm.zddy.dev/v1/boxes', 'https://vm.zddy.dev/v1/boxes']);
    } finally {
      if (prevUrl !== undefined) process.env.ZDDY_API_URL = prevUrl;
      else delete process.env.ZDDY_API_URL;
    }
  });

  it('forwards resolved vcpus and memory_mb for size presets, sizeClass, and raw cpu/memory options', async () => {
    const payloads: Array<Record<string, unknown>> = [];
    let seq = 0;
    const mockFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      payloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      seq++;
      return jsonResponse({ id: `box-sz-${seq}`, state: 'running' }, 201);
    };
    const provider = zddy({ apiKey: 'k', fetch: mockFetch });
    await provider.sandbox.create({ size: 'small' } as Record<string, unknown>);
    await provider.sandbox.create({ size: 'medium' } as Record<string, unknown>);
    await provider.sandbox.create({ size: 'large' } as Record<string, unknown>);
    await provider.sandbox.create({ size: 'xlarge' } as Record<string, unknown>);
    await provider.sandbox.create({ sizeClass: 'md' });
    await provider.sandbox.create({ cpu: 4, memory: 4096 } as Record<string, unknown>);

    expect(payloads).toEqual([
      { vcpus: 1, memory_mb: 1024, egress: { mode: 'open' } },
      { vcpus: 2, memory_mb: 2048, egress: { mode: 'open' } },
      { vcpus: 4, memory_mb: 4096, egress: { mode: 'open' } },
      { vcpus: 8, memory_mb: 8192, egress: { mode: 'open' } },
      { vcpus: 2, memory_mb: 4096, egress: { mode: 'open' } },
      { vcpus: 4, memory_mb: 4096, egress: { mode: 'open' } },
    ]);
  });

  it('supports snapshot creation and concurrent fanout restore without conflicting image fields', async () => {
    const createPayloads: Array<Record<string, unknown>> = [];
    let cloneSeq = 0;
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (method === 'POST' && input.endsWith('/v1/snapshots')) {
        return jsonResponse({ name: body.name, source_box_id: body.box_id, created_at_ms: 1_700_000_000_000 }, 201);
      }
      if (method === 'POST' && input.endsWith('/v1/boxes')) {
        createPayloads.push(body);
        cloneSeq++;
        return jsonResponse({ id: `clone-${cloneSeq}`, state: 'running' }, 201);
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const provider = zddy({ apiKey: 'k', image: 'zddy/code', fetch: mockFetch });
    expect(provider.snapshot).toBeDefined();
    const snap = await provider.snapshot!.create('box-src', { name: 'snap-fanout-1' });
    expect(snap.id).toBe('snap-fanout-1');
    expect(snap.sourceSandboxId).toBe('box-src');

    const clones = await Promise.all(
      Array.from({ length: 5 }, () =>
        provider.sandbox.create({ image: 'zddy/code', snapshotId: snap.id }),
      ),
    );
    expect(clones).toHaveLength(5);
    expect(createPayloads).toHaveLength(5);
    for (const payload of createPayloads) {
      expect(payload).toEqual({ from_snapshot: 'snap-fanout-1' });
    }
  });

  it('streams large workspace buffers directly via /fs without falling back to /exec', async () => {
    const stored = new Map<string, Uint8Array>();
    const paths: string[] = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      paths.push(`${method} ${input}`);
      if (method === 'POST' && input.endsWith('/v1/boxes')) {
        return jsonResponse({ id: 'box-fs', state: 'running' }, 201);
      }
      if (method === 'PUT' && input.includes('/v1/boxes/box-fs/fs')) {
        expect(init?.body).toBeInstanceOf(Uint8Array);
        stored.set(input, new Uint8Array(init?.body as Uint8Array));
        return jsonResponse({ ok: true });
      }
      if (method === 'GET' && input.includes('/v1/boxes/box-fs/fs')) {
        const bytes = stored.get(input);
        if (!bytes) return jsonResponse({ error: 'not_found' }, 404);
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const provider = zddy({ apiKey: 'k', fetch: mockFetch });
    const sandbox = await provider.sandbox.create();
    const payload = 'A'.repeat(4 * 1024 * 1024); // 4 MiB (> legacy 128 KiB threshold)
    await sandbox.filesystem.writeFile('/workspace/large.bin', payload);
    const readBack = await sandbox.filesystem.readFile('/workspace/large.bin');
    expect(readBack.length).toBe(payload.length);
    expect(paths.some((p) => p.includes('/exec'))).toBe(false);
    expect(paths.filter((p) => p.includes('/fs?path='))).toHaveLength(2);
  });

  it('throws ZddyAuthError when API key is missing and rejects insecure remote baseUrl', async () => {
    const prev = process.env.ZDDY_API_KEY;
    delete process.env.ZDDY_API_KEY;
    try {
      const provider = zddy({ baseUrl: 'https://vm.zddy.dev' });
      await expect(provider.sandbox.create()).rejects.toBeInstanceOf(ZddyAuthError);
      const insecure = zddy({ apiKey: 'k', baseUrl: 'http://vm.zddy.dev' });
      await expect(insecure.sandbox.create()).rejects.toThrow(/https/);
    } finally {
      if (prev !== undefined) process.env.ZDDY_API_KEY = prev;
    }
  });

  it('retries transient 503 and UND_ERR_SOCKET reset errors', async () => {
    let attempts = 0;
    const mockFetch = async (): Promise<Response> => {
      attempts++;
      if (attempts === 1) return jsonResponse({ error: 'busy' }, 503);
      if (attempts === 2) {
        const err = new TypeError('fetch failed');
        (err as { cause?: unknown }).cause = { code: 'UND_ERR_SOCKET' };
        throw err;
      }
      return jsonResponse({ id: 'box-retry', state: 'running', image: 'zddy/code' }, 201);
    };
    const provider = zddy({ apiKey: 'zddy_test_secret', fetch: mockFetch });
    const sandbox = await provider.sandbox.create();
    expect(sandbox.sandboxId).toBe('box-retry');
    expect(attempts).toBe(3);
  });

  it('supports persistent volume CRUD and unified create-time volume mounts', async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ method, url: input, body });

      if (method === 'POST' && input.endsWith('/v1/volumes')) {
        return jsonResponse(
          { id: 'vol_abc123', name: body?.name ?? 'vol_abc123', size_mb: body?.size_mb ?? 4096, created_at_ms: 1_700_000_000_000 },
          201,
        );
      }
      if (method === 'GET' && input.endsWith('/v1/volumes')) {
        return jsonResponse({
          volumes: [{ id: 'vol_abc123', name: 'bench-vol', size_mb: 2048, created_at_ms: 1_700_000_000_000 }],
        });
      }
      if (method === 'GET' && input.endsWith('/v1/volumes/vol_abc123')) {
        return jsonResponse({ id: 'vol_abc123', name: 'bench-vol', size_mb: 2048, created_at_ms: 1_700_000_000_000 });
      }
      if (method === 'POST' && input.endsWith('/v1/boxes')) {
        return jsonResponse({ id: 'box-vol-1', state: 'running' }, 201);
      }
      if (method === 'DELETE' && input.endsWith('/v1/volumes/vol_abc123')) {
        return jsonResponse({ deleted: true, id: 'vol_abc123' });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const provider = zddy({ apiKey: 'zddy_test_secret', fetch: mockFetch });
    expect(provider.volume).toBeDefined();
    const vol = await provider.volume!.create({ name: 'bench-vol', sizeBytes: 2 * 1024 * 1024 * 1024 });
    expect(vol.id).toBe('vol_abc123');
    expect(vol.name).toBe('bench-vol');

    const fetched = await provider.volume!.get('vol_abc123');
    expect(fetched?.id).toBe('vol_abc123');
    const listed = await provider.volume!.list!();
    expect(listed).toHaveLength(1);

    const sandbox = await provider.sandbox.create({
      volumes: [{ volume: vol, mountPath: '/mnt/bench-volume' }],
    });
    expect(sandbox.sandboxId).toBe('box-vol-1');

    const boxCreate = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/boxes'));
    expect(boxCreate?.body?.volumes).toEqual([{ id: 'vol_abc123', mount_path: '/mnt/bench-volume' }]);

    await provider.volume!.delete(vol.id);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v1/volumes/vol_abc123'))).toBe(true);
  });

  it('forwards create options.timeout as exact ttl_seconds and rejects non-positive timeouts', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    let seq = 0;
    const mockFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      createBodies.push(body);
      seq++;
      return jsonResponse({ id: `box-ttl-${seq}`, state: 'running', ttl_seconds: body.ttl_seconds }, 201);
    };

    const provider = zddy({ apiKey: 'zddy_test_secret', fetch: mockFetch });
    await provider.sandbox.create({ timeout: 240_000 });
    await provider.sandbox.create({ timeout: 500 });
    await provider.sandbox.create();

    expect(createBodies).toEqual([
      { ttl_seconds: 240, egress: { mode: 'open' } },
      { ttl_seconds: 1, egress: { mode: 'open' } },
      { egress: { mode: 'open' } },
    ]);

    await expect(provider.sandbox.create({ timeout: 0 })).rejects.toThrow(/positive/);
    await expect(provider.sandbox.create({ timeout: -1000 })).rejects.toThrow(/positive/);
  });

  it('forwards long caller runCommand timeouts up to 900_000 ms without clamping to 60_000 ms', async () => {
    const execPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (method === 'POST' && input.endsWith('/v1/boxes')) {
        return jsonResponse({ id: 'box-long', state: 'running' }, 201);
      }
      if (method === 'POST' && input.endsWith('/v1/boxes/box-long/exec')) {
        execPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ exit_code: 0, stdout: 'ok\n', stderr: '' });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    expect(zddyMetadata().sandbox.commandLimit).toEqual({ maxMs: 900_000 });

    const provider = zddy({ apiKey: 'zddy_test_secret', fetch: mockFetch });
    const sandbox = await provider.sandbox.create();

    await sandbox.runCommand('dockerd-bringup', { timeout: 600_000 });
    await sandbox.runCommand('long-build', { timeout: 900_000 });
    await sandbox.runCommand('over-cap', { timeout: 1_200_000 });
    await sandbox.runCommand('default-timeout');

    expect(execPayloads.map((p) => p.timeout_ms)).toEqual([600_000, 900_000, 900_000, 60_000]);
  });
});
