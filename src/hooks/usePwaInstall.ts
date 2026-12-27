import { useState, useEffect, useCallback } from 'react';
import {
  BeforeInstallPromptEvent,
  PWA_INSTALLED_KEY,
  PWA_DISMISSED_SESSION_KEY,
  checkIsRunningStandalone,
  isPwaMarkedInstalled,
  isPwaDismissedForSession,
} from '../utils/pwa';

declare global {
  interface Window {
    deferredPwaPrompt?: BeforeInstallPromptEvent | null;
  }
}

export function usePwaInstall() {
  const [isInstalled, setIsInstalled] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return isPwaMarkedInstalled();
  });

  const [dismissedSession, setDismissedSession] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return isPwaDismissedForSession();
  });

  const [pwaInstallAvailable, setPwaInstallAvailable] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return Boolean(window.deferredPwaPrompt);
  });

  useEffect(() => {
    // Signal 1: appinstalled
    const handleAppInstalled = () => {
      try {
        localStorage.setItem(PWA_INSTALLED_KEY, 'true');
      } catch {}
      window.deferredPwaPrompt = null;
      setPwaInstallAvailable(false);
      setIsInstalled(true);
    };

    // Signal 2: beforeinstallprompt (fires when NOT installed or after uninstall)
    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      window.deferredPwaPrompt = e as BeforeInstallPromptEvent;
      setPwaInstallAvailable(true);
      if (!checkIsRunningStandalone()) {
        try {
          localStorage.removeItem(PWA_INSTALLED_KEY);
          sessionStorage.removeItem(PWA_DISMISSED_SESSION_KEY);
        } catch {}
        setIsInstalled(false);
        setDismissedSession(false);
      }
    };

    // Signal 3: display-mode change
    const mediaQuery = window.matchMedia
      ? window.matchMedia('(display-mode: standalone)')
      : null;
    const handleMediaChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        try {
          localStorage.setItem(PWA_INSTALLED_KEY, 'true');
        } catch {}
        setIsInstalled(true);
      }
    };

    window.addEventListener('appinstalled', handleAppInstalled);
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    mediaQuery?.addEventListener?.('change', handleMediaChange);

    return () => {
      window.removeEventListener('appinstalled', handleAppInstalled);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      mediaQuery?.removeEventListener?.('change', handleMediaChange);
    };
  }, []);

  const markInstalled = useCallback(() => {
    try {
      localStorage.setItem(PWA_INSTALLED_KEY, 'true');
    } catch {}
    setIsInstalled(true);
  }, []);

  const dismissForSession = useCallback(() => {
    try {
      sessionStorage.setItem(PWA_DISMISSED_SESSION_KEY, 'true');
    } catch {}
    setDismissedSession(true);
  }, []);

  return {
    isInstalled,
    isRunningStandalone: checkIsRunningStandalone(),
    dismissedSession,
    pwaInstallAvailable,
    markInstalled,
    dismissForSession,
  };
}
