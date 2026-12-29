export type ThemeMode = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'simple-adblocker-theme';

export function resolveInitialTheme(storage: Pick<Storage, 'getItem'> | undefined = getSafeStorage()): ThemeMode {
  try {
    const saved = storage?.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return 'dark';
}

export function applyTheme(theme: ThemeMode, doc: Document = document): void {
  if (theme === 'light') {
    doc.documentElement.dataset.theme = 'light';
  } else {
    delete doc.documentElement.dataset.theme;
  }
}

export function saveTheme(theme: ThemeMode, storage: Pick<Storage, 'setItem'> | undefined = getSafeStorage()): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
}

export function subscribeThemeChange(onChange: (theme: ThemeMode) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) {
      onChange(event.newValue === 'light' ? 'light' : 'dark');
    }
  };
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener('storage', handleStorage);
  };
}

function getSafeStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}
