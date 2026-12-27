import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { ConvexClientProvider } from './context/ConvexClientProvider';
import { PinLockProvider } from './context/PinLockContext';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { BeforeInstallPromptEvent, PWA_INSTALLED_KEY } from './utils/pwa';

// Capture PWA install prompt early before React mounts
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    window.deferredPwaPrompt = e as BeforeInstallPromptEvent;
  });

  window.addEventListener('appinstalled', () => {
    window.deferredPwaPrompt = null;
    try {
      localStorage.setItem(PWA_INSTALLED_KEY, 'true');
    } catch {}
  });
}

// Global production error & unhandled rejection logging
if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    console.error('[GlobalError]', event.message, {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    console.error('[UnhandledRejection]', event.reason);
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <ConvexClientProvider>
        <PinLockProvider>
          <App />
        </PinLockProvider>
      </ConvexClientProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
