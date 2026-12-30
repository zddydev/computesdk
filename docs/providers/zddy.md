---
description: >-
  zddy provider for ComputeSDK - hardware-isolated Linux microVM sandboxes with
  sub-second cold boots, native snapshots, hibernation, persistent volumes, and
  per-port HTTPS previews.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# zddy

[zddy](https://zddy.dev) provider for ComputeSDK — hardware-isolated Linux microVM sandboxes (`@computesdk/zddy`) and isolated Chromium browser sessions (`@computesdk/zddy-browser`) billed per second of active compute with zero start, fork, or resume fees.

## Installation & Setup

```bash
npm install @computesdk/zddy
```

Generate an API key in your [zddy console](https://app.zddy.dev) and set `ZDDY_API_KEY`:

```bash
export ZDDY_API_KEY=zdy_...
```

## Quick Start

```typescript
import { zddy } from '@computesdk/zddy';

const compute = zddy({});
const sandbox = await compute.instances.create({ size: 'medium' });
const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);
await sandbox.destroy();
```

## Browser Cloud (`@computesdk/zddy-browser`)

```bash
npm install @computesdk/zddy-browser
```

```typescript
import { zddyBrowser } from '@computesdk/zddy-browser';

const browser = zddyBrowser({});
const session = await browser.create();
// Connect Playwright or Puppeteer to session.cdpUrl
await session.destroy();
```

## Sizes & Pricing

- `small`: 1 vCPU / 1 GiB
- `medium`: 2 vCPU / 2 GiB
- `large`: 4 vCPU / 8 GiB
- `xlarge`: 8 vCPU / 16 GiB

Per-second active compute (`$0.045/vCPU-hr + $0.010/GiB-hr`), `$0` idle when hibernated. See [zddy.dev/pricing](https://zddy.dev/pricing/#rates).
