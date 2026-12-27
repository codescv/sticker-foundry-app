import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installWebDiagLog } from './native/webDiagLog';
import './styles/tokens.css';
import './styles/base.css';
import { App } from './App';

installWebDiagLog();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
