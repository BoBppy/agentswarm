import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';

try {
  const t = localStorage.getItem('agentswarm_theme') === 'light' ? 'light' : 'dark';
  document.documentElement.classList.replace(t === 'light' ? 'dark' : 'light', t);
  document.documentElement.dataset.theme = t;
} catch { /* ignore */ }

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
