import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './App.css';

if ('serviceWorker' in navigator) {
  let hadCtrl = Boolean(navigator.serviceWorker.controller);
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadCtrl && !reloaded) {
      reloaded = true;
      window.location.reload();
    }
    hadCtrl = true;
  });
}

registerSW({ immediate: true });
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
