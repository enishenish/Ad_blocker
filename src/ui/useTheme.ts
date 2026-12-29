import { useCallback, useEffect, useState } from 'react';
import {
  applyTheme,
  resolveInitialTheme,
  saveTheme,
  subscribeThemeChange,
  type ThemeMode,
} from '../shared/theme.js';

export function useTheme(): { theme: ThemeMode; toggleTheme: () => void } {
  const [theme, setTheme] = useState<ThemeMode>(() => resolveInitialTheme());

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => subscribeThemeChange(setTheme), []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      saveTheme(next);
      return next;
    });
  }, []);

  return { theme, toggleTheme };
}
