import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BrowserContext, chromium, expect, test } from '@playwright/test';

const TEST_HTML = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <title>AdBlocker E2E Test Page</title>
  </head>
  <body>
    <article id="main-content">正常な記事本文</article>
    <ins class="adsbygoogle" id="test-adsense" style="display:block;width:300px;height:250px;">AdSense</ins>
    <div id="div-gpt-ad-1" style="display:block;width:300px;height:250px;">GPT</div>
    <div class="ad-banner" id="test-banner" style="display:block;width:300px;height:100px;">Banner</div>
    <script src="https://doubleclick.net/test-ad.js?token=secret123" async></script>
  </body>
</html>`;

async function startTestServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TEST_HTML);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server.');
  }

  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test.describe('Simple AdBlocker Chrome MV3 E2E', () => {
  let context: BrowserContext;
  let userDataDir: string;
  let server: { url: string; close: () => Promise<void> };
  let extensionId: string;

  test.beforeAll(async () => {
    const distPath = path.resolve(process.cwd(), 'dist');
    if (!fs.existsSync(path.join(distPath, 'manifest.json'))) {
      throw new Error('dist/manifest.json is missing. Run "npm run build" before E2E tests.');
    }

    server = await startTestServer();
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblocker-e2e-'));

    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.HEADED !== '1',
      args: [
        `--disable-extensions-except=${distPath}`,
        `--load-extension=${distPath}`,
      ],
    });

    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker');
    }
    extensionId = new URL(serviceWorker.url()).host;

    await expect
      .poll(
        () =>
          serviceWorker.evaluate(() => {
            const hasTabs = chrome.tabs.onUpdated.hasListeners();
            const hasRuntime = chrome.runtime.onMessage.hasListeners();
            const hasDnr =
              !chrome.declarativeNetRequest.onRuleMatchedDebug ||
              chrome.declarativeNetRequest.onRuleMatchedDebug.hasListeners();
            return hasTabs && hasRuntime && hasDnr;
          }),
        { timeout: 10000 },
      )
      .toBe(true);
  });

  test.afterAll(async () => {
    await context?.close();
    await server?.close();
    if (userDataDir) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows file lock on Chromium profile cleanup.
      }
    }
  });

  test('blocks third-party ad requests, hides ad slots, and syncs popup controls', async () => {
    const page = await context.newPage();
    const blockedRequests: string[] = [];

    page.on('requestfailed', (req) => {
      if (req.url().includes('doubleclick.net')) {
        blockedRequests.push(`${req.url()}::${req.failure()?.errorText ?? ''}`);
      }
    });

    await page.goto(server.url, { waitUntil: 'load' });

    await expect(page.locator('#main-content')).toBeVisible();
    await expect(page.locator('#test-adsense')).toBeHidden();
    await expect(page.locator('#div-gpt-ad-1')).toBeHidden();
    await expect(page.locator('#test-banner')).toBeHidden();

    await expect
      .poll(() => blockedRequests.some((entry) => entry.includes('ERR_BLOCKED_BY_CLIENT')))
      .toBe(true);

    const [serviceWorker] = context.serviceWorkers();
    const tabId = await serviceWorker.evaluate(async (targetUrl) => {
      const tabs = await chrome.tabs.query({ url: `${targetUrl}*` });
      return tabs[0]?.id ?? null;
    }, server.url);
    expect(tabId).not.toBeNull();

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 320, height: 640 });
    await popup.goto(`chrome-extension://${extensionId}/popup/index.html?tabId=${tabId}`, {
      waitUntil: 'domcontentloaded',
    });

    await expect(popup.locator('#status-badge')).toContainText('保護中');
    await expect(popup.locator('#current-domain')).toHaveText('127.0.0.1');
    const popupHasNoHorizontalOverflow = await popup.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(popupHasNoHorizontalOverflow).toBe(true);
    await expect
      .poll(async () => Number((await popup.locator('#page-blocked-total').textContent()) ?? '0'))
      .toBeGreaterThanOrEqual(3);

    await expect(popup.locator('#blocked-preview-list')).toContainText('ins.adsbygoogle');
    await expect(popup.locator('#open-logs-btn')).toBeVisible();

    // Theme toggle switches from dark (default) to light and persists to logs page
    expect(
      await popup.evaluate(() => document.documentElement.dataset.theme ?? 'dark'),
    ).toBe('dark');
    await popup.locator('#theme-toggle-btn').click();
    await expect
      .poll(() => popup.evaluate(() => document.documentElement.dataset.theme ?? 'dark'))
      .toBe('light');

    // Open dedicated blocked-logs page and verify theme persistence, network + cosmetic entries & filtering
    const logsPage = await context.newPage();
    await logsPage.goto(`chrome-extension://${extensionId}/logs/index.html?tabId=${tabId}`, {
      waitUntil: 'domcontentloaded',
    });

    await expect(logsPage.locator('#log-domain')).toHaveText('127.0.0.1');
    expect(
      await logsPage.evaluate(() => document.documentElement.dataset.theme ?? 'dark'),
    ).toBe('light');
    await expect
      .poll(async () => (await logsPage.locator('#network-log-list').textContent()) ?? '')
      .toContain('doubleclick.net');
    await expect(logsPage.locator('#network-log-list')).not.toContainText('token=secret123');
    await expect(logsPage.locator('#cosmetic-detail-list')).toContainText('ins.adsbygoogle');
    await expect(logsPage.locator('#cosmetic-detail-list')).toContainText('div[id^="div-gpt-ad"]');
    await expect(logsPage.locator('#cosmetic-detail-list')).toContainText('.ad-banner');

    await logsPage.locator('#category-filter').click();
    await logsPage
      .locator('#category-filter-listbox [role="option"]', { hasText: '広告枠非表示' })
      .click();
    await expect(logsPage.locator('#network-section')).toBeHidden();
    await expect(logsPage.locator('#cosmetic-section')).toBeVisible();

    await logsPage.locator('#category-filter').click();
    await logsPage
      .locator('#category-filter-listbox [role="option"]', { hasText: 'すべて' })
      .click();
    await logsPage.locator('#search-input').fill('doubleclick');
    await expect(logsPage.locator('#network-log-list')).toContainText('doubleclick.net');
    await expect(logsPage.locator('#cosmetic-detail-list li')).toHaveCount(0);

    await logsPage.close();

    // 1. Allowlist current site -> ad slots become visible immediately & reload banner appears
    await popup.locator('#allowlist-toggle').click();
    await expect(popup.locator('#status-badge')).toContainText('このサイトを許可中');
    await expect(popup.locator('#reload-banner')).toBeVisible();
    await expect(popup.locator('#allowlist-items')).toContainText('127.0.0.1');
    await expect(page.locator('#test-adsense')).toBeVisible();

    // 2. Remove from allowlist -> ad slots become hidden again
    await popup.locator('.remove-btn').first().click();
    await expect(popup.locator('#status-badge')).toContainText('保護中');
    await expect(page.locator('#test-adsense')).toBeHidden();

    // 3. Global OFF -> ad slots become visible, Global ON -> hidden again
    await popup.locator('#global-toggle').click();
    await expect(popup.locator('#status-badge')).toContainText('停止中');
    await expect(page.locator('#test-adsense')).toBeVisible();

    await popup.locator('#global-toggle').click();
    await expect(popup.locator('#status-badge')).toContainText('保護中');
    await expect(page.locator('#test-adsense')).toBeHidden();

    // 4. SPA pushState navigation must preserve counts and continue tracking new ad blocks
    const beforeSpaCount = Number(
      (await popup.locator('#page-blocked-total').textContent()) ?? '0',
    );
    const spaBlocked = new Promise<void>((resolve) => {
      const onFail = (req: { url: () => string }) => {
        if (req.url().includes('spa-ad.js')) {
          page.off('requestfailed', onFail);
          resolve();
        }
      };
      page.on('requestfailed', onFail);
    });
    await page.evaluate(() => {
      window.history.pushState({}, '', '/spa-step-2');
      const s = document.createElement('script');
      s.src = 'https://doubleclick.net/spa-ad.js';
      s.async = true;
      document.body.appendChild(s);
    });
    await spaBlocked;
    await expect
      .poll(async () => {
        await popup.reload({ waitUntil: 'domcontentloaded' });
        return Number((await popup.locator('#page-blocked-total').textContent()) ?? '0');
      })
      .toBeGreaterThanOrEqual(beforeSpaCount + 1);

    await popup.close();
    await page.close();
  });
});
