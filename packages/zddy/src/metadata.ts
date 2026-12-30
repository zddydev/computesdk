/**
 * What zddy declares — sizes, regions, lifetime, pause — without the runtime
 * adapter. `index.ts` passes these to `defineProvider`; `zddyMetadata` is
 * published as `@computesdk/zddy/metadata` for callers that only need to
 * price, size or route.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
} from '@computesdk/provider';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ZddyConfig {
  /** zddy API key. Falls back to `ZDDY_API_KEY`. */
  apiKey?: string;
  /** API base URL. Falls back to `ZDDY_API_URL`, then `https://api.zddy.dev`. */
  baseUrl?: string;
  /** Alias of `baseUrl` for consistency with other providers. */
  apiUrl?: string;
  /** Deadline for one HTTP exchange that is not a command execution. Default 90_000 ms. */
  timeoutMs?: number;
  /** Deadline for `runCommand` when the caller gives none. Default 60_000 ms. */
  commandTimeoutMs?: number;
  /**
   * Longest command the API runs within a single request. Default 900_000 ms (15 min).
   */
  maxSyncExecMs?: number;
  /** Upper bound on the output collected per stream from a detached command. Default 16 MiB. */
  maxOutputBytes?: number;
  /** Default catalog image for new sandboxes (e.g. `zddy/code`). */
  image?: string;
  /** Default region for new sandboxes (e.g. `dfw1`). */
  region?: string;
  /** Directory served by the file endpoint. Default `/workspace`. */
  workspaceDir?: string;
  /** Directory for temporary files of staged and detached commands. Default `/tmp`. */
  scratchDir?: string;
  /** Make `getUrl` publish public previews unless the call says otherwise. Default false. */
  publicPreviews?: boolean;
  /** Custom `fetch` implementation. */
  fetch?: FetchLike;
}

export const DEFAULT_API_URL = 'https://api.zddy.dev';

/** Named zddy microVM size presets selectable via `options.size`. */
export type ZddySandboxSize = 'small' | 'medium' | 'large' | 'xlarge';

export interface ZddySizeSpec {
  readonly vcpus: number;
  readonly memoryMiB: number;
}

/**
 * Selectable zddy microVM size presets (`vcpus` / `memory_mb` in MiB):
 * - `small`: 1 vCPU / 1024 MiB
 * - `medium`: 2 vCPU / 2048 MiB
 * - `large`: 4 vCPU / 4096 MiB
 * - `xlarge`: 8 vCPU / 8192 MiB
 */
export const ZDDY_SIZE_PROFILES: Readonly<Record<ZddySandboxSize, ZddySizeSpec>> = Object.freeze({
  small: Object.freeze({ vcpus: 1, memoryMiB: 1024 }),
  medium: Object.freeze({ vcpus: 2, memoryMiB: 2048 }),
  large: Object.freeze({ vcpus: 4, memoryMiB: 4096 }),
  xlarge: Object.freeze({ vcpus: 8, memoryMiB: 8192 }),
});

/**
 * Standard ComputeSDK `InstanceSizeClass` shapes supported by zddy microVMs.
 * Each entry satisfies `@computesdk/provider`'s `isValidInstanceSizeShape` contract.
 */
export const ZDDY_STANDARD_SIZES: Readonly<Partial<Record<InstanceSizeClass, ZddySizeSpec>>> = Object.freeze({
  xs: Object.freeze({ vcpus: 1, memoryMiB: 1024 }),
  sm: Object.freeze({ vcpus: 1, memoryMiB: 2048 }),
  md: Object.freeze({ vcpus: 2, memoryMiB: 4096 }),
  lg: Object.freeze({ vcpus: 4, memoryMiB: 8192 }),
  xl: Object.freeze({ vcpus: 8, memoryMiB: 16384 }),
});

const NATIVE_SIZE_FIELDS = ['size', 'cpu', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memoryMb', 'memory_mb'] as const;

/**
 * zddy's hosted sandbox fleet runs in Dallas (`dfw1`).
 */
export const zddyRegions: RegionResolver<ZddyConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'us-south': ['dfw1'] } }),
};

/**
 * zddy provisions selectable KVM microVM shapes up to 8 vCPUs.
 */
export const zddySizes: InstanceSizeResolver<ZddyConfig> = (_config, profile, options) => {
  const native = (options ?? {}) as Record<string, unknown>;
  if (NATIVE_SIZE_FIELDS.some((field) => native[field] !== undefined)) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native zddy size/cpu/memory fields');
  }
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A zddy snapshot restore keeps its captured microVM shape; drop snapshotId to create a sized sandbox.',
    };
  }
  const shape = ZDDY_STANDARD_SIZES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `zddy microVMs support up to 8 vCPUs (xs, sm, md, lg, xl); ${profile.sizeClass} is not available.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { vcpus: shape.vcpus, memory_mb: shape.memoryMiB },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB },
  };
};

/**
 * Sandboxes stay alive until explicitly destroyed (or hibernated after idle).
 */
export const zddyLifetime = { unbounded: true } as const;

/**
 * Foreground `/v1/boxes/:id/exec` commands are bounded to `900_000` ms (15 min) on the server.
 */
export const zddyCommandLimit: DeclaredCommandLimit = {
  maxMs: 900_000,
};

/**
 * zddy supports full memory + disk hibernation via `/hibernate` and `/wake`.
 */
export const zddyPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `zddy(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.commandLimit`, and `sandbox.pause`.
 */
export function zddyMetadata(config: ZddyConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
    readonly pause?: PauseCapabilities;
  };
} {
  return {
    name: 'zddy',
    sizes: createInstanceSizeManager(config, zddySizes),
    regions: createRegionManager(config, zddyRegions),
    sandbox: {
      lifetime: { ...zddyLifetime, extendable: false },
      commandLimit: zddyCommandLimit,
      pause: zddyPauseCapabilities,
    },
  };
}
