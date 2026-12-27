import React, { useState, useEffect, useCallback } from 'react';
import { X, Smartphone, Zap, ShieldCheck, Share, PlusSquare } from 'lucide-react';
import {
  BeforeInstallPromptEvent,
  PWA_INSTALLED_KEY,
  PWA_DISMISSED_SESSION_KEY,
  isPwaMarkedInstalled,
} from '../../utils/pwa';

interface InstallPWAModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInstalled?: () => void;
}

export const InstallPWAModal: React.FC<InstallPWAModalProps> = ({
  isOpen,
  onClose,
  onInstalled,
}) => {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(() => {
    return typeof window !== 'undefined' ? window.deferredPwaPrompt || null : null;
  });
  const [isIOS, setIsIOS] = useState(false);
  const [showInstructions, setShowInstructions] = useState<'none' | 'ios' | 'manual'>('none');

  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (window.deferredPwaPrompt) {
      setDeferredPrompt(window.deferredPwaPrompt);
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      const promptEvent = e as BeforeInstallPromptEvent;
      window.deferredPwaPrompt = promptEvent;
      setDeferredPrompt(promptEvent);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

    const userAgent = window.navigator.userAgent.toLowerCase();
    const isIosDevice =
      /iphone|ipad|ipod/.test(userAgent) &&
      !(window as Window & { MSStream?: unknown }).MSStream;
    setIsIOS(isIosDevice);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setShowInstructions('none');
    }
  }, [isOpen]);

  const handleDismiss = useCallback(() => {
    try {
      sessionStorage.setItem(PWA_DISMISSED_SESSION_KEY, 'true');
    } catch {}
    setShowInstructions('none');
    onClose();
  }, [onClose]);

  const handleInstallClick = async () => {
    if (showInstructions !== 'none') {
      handleDismiss();
      return;
    }

    if (isIOS) {
      setShowInstructions('ios');
      return;
    }

    const activePrompt = deferredPrompt || window.deferredPwaPrompt;
    if (!activePrompt) {
      setShowInstructions('manual');
      return;
    }

    try {
      await activePrompt.prompt();
      const choiceResult = await activePrompt.userChoice;
      if (choiceResult.outcome === 'accepted') {
        try {
          localStorage.setItem(PWA_INSTALLED_KEY, 'true');
        } catch {}
        onInstalled?.();
      }
      setDeferredPrompt(null);
      window.deferredPwaPrompt = null;
      handleDismiss();
    } catch (err) {
      console.error('[PWA] Install prompt error:', err);
      handleDismiss();
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleDismiss]);

  if (!isOpen || isPwaMarkedInstalled()) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Install Panam Dekho App"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleDismiss();
      }}
      className="fixed inset-0 z-[99990] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
    >
      <div className="relative w-full max-w-md bg-white text-neutral-900 rounded-3xl shadow-2xl overflow-hidden border border-neutral-200/80 transition-all transform scale-100">
        {/* Close Button */}
        <button
          type="button"
          onClick={handleDismiss}
          className="absolute top-4 right-4 p-2 text-neutral-400 hover:text-neutral-900 rounded-full hover:bg-neutral-100 transition-colors cursor-pointer"
          aria-label="Close modal"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="p-6 sm:p-8 flex flex-col items-center text-center">
          {/* App Logo Badge */}
          <div className="w-16 h-16 rounded-2xl bg-[#FFE600] flex items-center justify-center shadow-lg shadow-amber-500/25 mb-4 overflow-hidden">
            <img
              src="/icon-192.png"
              alt="Panam Dekho Logo"
              className="w-16 h-16 object-cover"
              onError={(e) => {
                (e.target as HTMLElement).style.display = 'none';
              }}
            />
          </div>

          {/* Title & Subtitle */}
          <h3 className="text-xl sm:text-2xl font-bold text-neutral-900 tracking-tight">
            Install Panam Dekho App
          </h3>
          <p className="text-sm text-neutral-500 mt-1 mb-6">
            Add to your home screen for 1-tap fast access
          </p>

          {/* Benefits List or Platform Instructions */}
          {showInstructions === 'none' ? (
            <div className="w-full space-y-3.5 text-left mb-8 bg-neutral-50 p-4 rounded-2xl border border-neutral-200/70">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-orange-500/10 text-orange-600 rounded-lg shrink-0">
                  <Smartphone className="w-4 h-4" />
                </div>
                <div className="text-xs sm:text-sm text-neutral-700">
                  <span className="font-semibold text-neutral-900">1-Tap Access</span> — Opens directly from home screen
                </div>
              </div>

              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-orange-500/10 text-orange-600 rounded-lg shrink-0">
                  <Zap className="w-4 h-4" />
                </div>
                <div className="text-xs sm:text-sm text-neutral-700">
                  <span className="font-semibold text-neutral-900">Full-Screen Display</span> — Zero address bar or extra browser tabs
                </div>
              </div>

              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-orange-500/10 text-orange-600 rounded-lg shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div className="text-xs sm:text-sm text-neutral-700">
                  <span className="font-semibold text-neutral-900">Real-Time Cloud Sync</span> — Instant expense & portfolio sync
                </div>
              </div>
            </div>
          ) : showInstructions === 'ios' ? (
            <div className="w-full text-left mb-6 bg-orange-50 p-4 rounded-2xl border border-orange-200 space-y-3">
              <p className="text-xs sm:text-sm text-neutral-900 font-semibold">
                To install on iOS:
              </p>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-neutral-600">
                <span className="font-bold text-orange-600">1.</span>
                <span>
                  Tap the <Share className="w-4 h-4 inline text-orange-600 mx-1" />
                  <strong>Share</strong> button in Safari toolbar.
                </span>
              </div>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-neutral-600">
                <span className="font-bold text-orange-600">2.</span>
                <span>
                  Scroll down and select <PlusSquare className="w-4 h-4 inline text-orange-600 mx-1" />
                  <strong>Add to Home Screen</strong>.
                </span>
              </div>
            </div>
          ) : (
            <div className="w-full text-left mb-6 bg-orange-50 p-4 rounded-2xl border border-orange-200 space-y-2">
              <p className="text-xs sm:text-sm text-neutral-900 font-semibold">
                To install Panam Dekho:
              </p>
              <p className="text-xs sm:text-sm text-neutral-600">
                Open your browser menu (<strong>⋮</strong> or <strong>Share</strong>) and choose{' '}
                <strong>Install App</strong> or <strong>Add to Home Screen</strong>.
              </p>
            </div>
          )}

          {/* Action Buttons */}
          <div className="w-full space-y-2.5">
            <button
              type="button"
              onClick={handleInstallClick}
              className="w-full py-3.5 px-4 bg-orange-600 hover:bg-orange-700 text-white font-semibold rounded-xl shadow-lg shadow-orange-600/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 text-sm sm:text-base cursor-pointer"
            >
              <span>{showInstructions !== 'none' ? 'Got it' : 'Install App'}</span>
            </button>

            <button
              type="button"
              onClick={handleDismiss}
              className="w-full py-2.5 px-4 text-neutral-500 hover:text-neutral-900 font-medium text-xs sm:text-sm rounded-xl transition-colors cursor-pointer"
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
