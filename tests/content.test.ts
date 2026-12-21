// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createCosmeticController, STYLE_ELEMENT_ID } from '../src/content/index.js';

describe('content script cosmetic controller', () => {
  it('injects style, counts ad slots, and removes style when disabled or allowlisted', () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `
      <article id="main-content">本文</article>
      <ins class="adsbygoogle"></ins>
      <div class="ad-banner"></div>
    `;

    const reportCount = vi.fn();
    let currentHref = 'https://news.example.com/post/1';
    const controller = createCosmeticController(document, () => currentHref, reportCount);

    controller.applyState(true, []);
    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain('ins.adsbygoogle');
    expect(reportCount).toHaveBeenLastCalledWith(2, [
      { selector: '.ad-banner', count: 1 },
      { selector: 'ins.adsbygoogle', count: 1 },
    ]);

    // Allowlist parent domain -> removes style and resets reported count to 0
    controller.applyState(true, ['example.com']);
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(reportCount).toHaveBeenLastCalledWith(0, []);

    // Re-enable by clearing allowlist -> re-injects style and recounts
    controller.applyState(true, []);
    expect(document.getElementById(STYLE_ELEMENT_ID)).not.toBeNull();
    expect(reportCount).toHaveBeenLastCalledWith(2, [
      { selector: '.ad-banner', count: 1 },
      { selector: 'ins.adsbygoogle', count: 1 },
    ]);

    // Global disable -> removes style and resets count
    controller.applyState(false, []);
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(reportCount).toHaveBeenLastCalledWith(0, []);

    controller.stopObserver();
  });
});
