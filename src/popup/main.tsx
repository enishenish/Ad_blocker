import 'design-kit/styles.css';
import '../ui/common.css';
import './style.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme, resolveInitialTheme } from '../shared/theme.js';
import { PopupApp } from './PopupApp.js';

applyTheme(resolveInitialTheme());

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PopupApp search={window.location.search} />
    </StrictMode>,
  );
}
