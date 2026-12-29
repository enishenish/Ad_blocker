// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import {
  bindContentRuntime,
  createCosmeticController,
  MAX_STYLE_REINJECTIONS,
  STYLE_ELEMENT_ID,
} from '../src/content/index.js';

describe('content script cosmetic controller', () => {
  it('injects style, counts ad slots, and removes style when disabled', () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `
      <article id="main-content">本文</article>
      <ins class="adsbygoogle"></ins>
      <div class="ad-banner"></div>
    `;

    const reportCount = vi.fn();
    const controller = createCosmeticController(
      document,
      () => 'https://news.example.com/post/1',
      reportCount,
    );

    controller.applyState(true);
    const styleEl = document.querySelector('style[data-simple-adblocker="cosmetic"]');
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain('ins.adsbygoogle');
    expect(reportCount).toHaveBeenLastCalledWith(2, [
      { selector: '.ad-banner', count: 1 },
      { selector: 'ins.adsbygoogle', count: 1 },
    ]);

    controller.applyState(false);
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).toBeNull();
    expect(reportCount).toHaveBeenLastCalledWith(0, []);

    controller.applyState(true);
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).not.toBeNull();

    controller.stopObserver();
  });

  it('never modifies or deletes a colliding page element and bounds style reinjection', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `<div id="${STYLE_ELEMENT_ID}" data-page-owned="yes">keep</div>`;

    const controller = createCosmeticController(
      document,
      () => 'https://news.example.com/post/1',
      vi.fn(),
    );

    controller.applyState(true);
    const pageEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(pageEl?.getAttribute('data-page-owned')).toBe('yes');
    expect(pageEl?.textContent).toBe('keep');

    const ourStyle = document.querySelector('style[data-simple-adblocker="cosmetic"]');
    expect(ourStyle).not.toBeNull();
    expect(ourStyle?.id).toBe('');

    // Removing our style triggers reinjection up to MAX_STYLE_REINJECTIONS
    for (let i = 0; i < MAX_STYLE_REINJECTIONS + 2; i += 1) {
      const current = document.querySelector('style[data-simple-adblocker="cosmetic"]');
      if (current) {
        current.remove();
        await Promise.resolve();
      }
    }
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).toBeNull();

    controller.applyState(false);
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('keep');
    controller.stopObserver();
  });

  it('ignores stale initial GET_CONTENT_STATE response after APPLY_CONTENT_STATE push', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = '<ins class="adsbygoogle"></ins>';

    let pushListener!: (message: unknown, sender: { id?: string }) => void;
    let resolveInit!: (value: { shouldHide: boolean }) => void;

    const runtime = {
      id: 'ext-id-123',
      onMessage: {
        addListener: (fn: (message: unknown, sender: { id?: string }) => void) => {
          pushListener = fn;
        },
      },
      sendMessage: vi.fn((msg: { type: string }) => {
        if (msg.type === 'GET_CONTENT_STATE') {
          return new Promise<{ shouldHide: boolean }>((resolve) => {
            resolveInit = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      }),
    };

    const { controller, initPromise } = bindContentRuntime(
      document,
      runtime,
      () => 'https://news.example.com/',
    );

    // Push arrives first (shouldHide: true)
    pushListener({ type: 'APPLY_CONTENT_STATE', shouldHide: true }, { id: 'ext-id-123' });
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).not.toBeNull();

    // Late initial GET response (shouldHide: false) must be discarded
    resolveInit({ shouldHide: false });
    await initPromise;
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).not.toBeNull();

    controller.stopObserver();
  });

  it('ignores APPLY_CONTENT_STATE push when targetHostname does not match current page host', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = '<ins class="adsbygoogle"></ins>';

    let pushListener!: (message: unknown, sender: { id?: string }) => void;
    let resolveInit!: (value: { shouldHide: boolean }) => void;

    const runtime = {
      id: 'ext-id-123',
      onMessage: {
        addListener: (fn: (message: unknown, sender: { id?: string }) => void) => {
          pushListener = fn;
        },
      },
      sendMessage: vi.fn((msg: { type: string }) => {
        if (msg.type === 'GET_CONTENT_STATE') {
          return new Promise<{ shouldHide: boolean }>((resolve) => {
            resolveInit = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      }),
    };

    const { controller, initPromise } = bindContentRuntime(
      document,
      runtime,
      () => 'https://b.example/article',
    );

    // Stale push for previous host must NOT set hasReceivedPushState or hide/disable current host
    pushListener(
      { type: 'APPLY_CONTENT_STATE', shouldHide: false, targetHostname: 'a.example' },
      { id: 'ext-id-123' },
    );

    resolveInit({ shouldHide: true });
    await initPromise;
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).not.toBeNull();

    // Mismatched, non-string, and empty targetHostname pushes must all be ignored
    for (const targetHostname of ['a.example', 123, '']) {
      pushListener(
        { type: 'APPLY_CONTENT_STATE', shouldHide: false, targetHostname },
        { id: 'ext-id-123' },
      );
      expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).not.toBeNull();
    }

    // Matching targetHostname push applies normally
    pushListener(
      { type: 'APPLY_CONTENT_STATE', shouldHide: false, targetHostname: 'b.example' },
      { id: 'ext-id-123' },
    );
    expect(document.querySelector('style[data-simple-adblocker="cosmetic"]')).toBeNull();

    controller.stopObserver();
  });
});
