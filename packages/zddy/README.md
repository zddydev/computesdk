# @computesdk/zddy

zddy sandbox provider for ComputeSDK — sub-second KVM microVM sandboxes with native snapshots, hibernation (`pause`/`resume`), and per-port previews.

## Installation

```bash
npm install @computesdk/zddy computesdk
```

## Setup

Set `ZDDY_API_KEY` (or pass `apiKey` to `zddy()`).

```ts
import { zddy } from '@computesdk/zddy';

const provider = zddy({
  apiKey: process.env.ZDDY_API_KEY,
  image: 'zddy/code',
});

const sandbox = await provider.sandbox.create();
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);
await sandbox.destroy();
```
