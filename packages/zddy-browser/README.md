# @computesdk/zddy-browser

zddy browser provider for ComputeSDK — hardware-isolated Chromium microVM cloud sessions exposed over an authenticated CDP WebSocket gateway.

## Installation

```bash
npm install @computesdk/zddy-browser computesdk playwright-core
```

## Setup

Set `ZDDY_BROWSER_API_KEY` (or pass `apiKey` to `zddyBrowser()`).

```ts
import { zddyBrowser } from '@computesdk/zddy-browser';
import { chromium } from 'playwright-core';

const provider = zddyBrowser({ apiKey: process.env.ZDDY_BROWSER_API_KEY });
const session = await provider.session.create();

const browser = await chromium.connectOverCDP(session.connectUrl!);
try {
  const page = browser.contexts()[0]!.pages()[0]!;
  await page.goto('https://example.com');
} finally {
  await browser.close().catch(() => {});
  await session.destroy();
}
```
