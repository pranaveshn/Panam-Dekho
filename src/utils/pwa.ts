/**
 * PWA Utility Functions
 * Centralizes standalone display mode detection and storage keys across Panam Dekho.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const PWA_INSTALLED_KEY = 'panam_pwa_installed';
export const PWA_DISMISSED_SESSION_KEY = 'panam_pwa_dismissed_session';

export const checkIsRunningStandalone = (): boolean => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  try {
    const isStandalone = window.matchMedia
      ? window.matchMedia('(display-mode: standalone)').matches
      : false;
    const isOverlay = window.matchMedia
      ? window.matchMedia('(display-mode: window-controls-overlay)').matches
      : false;
    const isNavStandalone = (navigator as Navigator & { standalone?: boolean })?.standalone === true;
    const isAndroidApp = Boolean(
      document.referrer &&
        typeof document.referrer === 'string' &&
        document.referrer.includes('android-app://')
    );
    return isStandalone || isOverlay || isNavStandalone || isAndroidApp;
  } catch {
    return false;
  }
};

export const isPwaMarkedInstalled = (): boolean => {
  if (checkIsRunningStandalone()) return true;
  try {
    return localStorage.getItem(PWA_INSTALLED_KEY) === 'true';
  } catch {
    return false;
  }
};

export const isPwaDismissedForSession = (): boolean => {
  try {
    return sessionStorage.getItem(PWA_DISMISSED_SESSION_KEY) === 'true';
  } catch {
    return false;
  }
};
