import 'design-kit/styles.css';
import '../ui/common.css';
import './style.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme, resolveInitialTheme } from '../shared/theme.js';
import { LogsApp } from './LogsApp.js';

applyTheme(resolveInitialTheme());

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <LogsApp search={window.location.search} />
    </StrictMode>,
  );
}
