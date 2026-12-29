import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

let activeRoot: Root | null = null;

export function resetUiTestEnvironment(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
}

export async function renderIntoDocument(node: ReactNode): Promise<void> {
  if (activeRoot) {
    await unmountUi();
  }
  document.body.innerHTML = '';
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeRoot = createRoot(container);
  await act(async () => {
    activeRoot?.render(node);
  });
}

export async function unmountUi(): Promise<void> {
  if (activeRoot) {
    const rootToUnmount = activeRoot;
    activeRoot = null;
    await act(async () => {
      rootToUnmount.unmount();
    });
  }
}

export function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

export function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
