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

export async function chooseSelectOption(
  trigger: HTMLButtonElement,
  optionText: string,
): Promise<void> {
  await act(async () => {
    trigger.click();
  });
  const listboxId = trigger.getAttribute('aria-controls');
  const listbox = listboxId ? document.getElementById(listboxId) : null;
  if (!listbox) {
    throw new Error(`Listbox not found for select trigger #${trigger.id}`);
  }
  const options = Array.from(listbox.querySelectorAll<HTMLElement>('[role="option"]'));
  const target = options.find((opt) => {
    const labelSpan = opt.querySelector('span');
    return labelSpan?.textContent?.trim() === optionText || opt.textContent?.includes(optionText);
  });
  if (!target) {
    throw new Error(`Option "${optionText}" not found in listbox #${listbox.id}`);
  }
  await act(async () => {
    target.click();
  });
}

export function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
