import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { getMorfApi } from './bridge/tauri-api';
import './index.css';

// Attach the Tauri 2 bridge to `window.morf` before the first render so the
// store and components can use it synchronously during bootstrap.
getMorfApi();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root was not found.');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
