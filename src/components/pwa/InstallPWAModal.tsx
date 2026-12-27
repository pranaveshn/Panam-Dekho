import React, { useState, useEffect, useCallback } from 'react';
import { X, Smartphone, TrendingUp, RefreshCw, Share, PlusSquare } from 'lucide-react';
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
      <div className="relative w-full max-w-md bg-[#FFFDF5] text-[#121212] rounded-2xl border-[3px] border-[#121212] shadow-neo-xl overflow-hidden animate-scale-in">
        {/* Neo-Brutalist Header Bar */}
        <div className="flex items-center justify-between bg-gradient-to-r from-[#FFE600] to-[#FF8800] px-5 py-3 border-b-[3px] border-[#121212]">
          <span className="text-xs font-black uppercase tracking-wider text-[#121212]">
            Get the App
          </span>
          <button
            type="button"
            onClick={handleDismiss}
            className="w-8 h-8 bg-white hover:bg-[#FF4343] hover:text-white border-2 border-[#121212] shadow-neo-sm active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition-all cursor-pointer flex items-center justify-center rounded-lg"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" strokeWidth={3} />
          </button>
        </div>

        <div className="p-6 sm:p-7 flex flex-col items-center text-center">
          {/* App Logo Badge */}
          <div className="w-16 h-16 rounded-xl bg-[#FFE600] border-[3px] border-[#121212] shadow-neo-sm flex items-center justify-center mb-4 overflow-hidden">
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
          <h3 className="text-xl sm:text-2xl font-black uppercase tracking-tight text-[#121212]">
            Install Panam Dekho
          </h3>
          <p className="text-xs sm:text-sm font-bold text-neutral-600 mt-1 mb-5">
            Add to your home screen for 1-tap fast access
          </p>

          {/* Benefits List or Platform Instructions */}
          {showInstructions === 'none' ? (
            <div className="w-full space-y-3 text-left mb-6 bg-white p-4 rounded-xl border-[3px] border-[#121212] shadow-neo-sm">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-[#FFE600] text-[#121212] border-2 border-[#121212] rounded-lg shrink-0">
                  <Smartphone className="w-4 h-4" strokeWidth={2.5} />
                </div>
                <div className="text-xs sm:text-sm font-medium text-neutral-700">
                  <span className="font-black text-[#121212]">1-Tap Access</span> — Opens directly from your home screen
                </div>
              </div>

              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-[#00F0FF] text-[#121212] border-2 border-[#121212] rounded-lg shrink-0">
                  <TrendingUp className="w-4 h-4" strokeWidth={2.5} />
                </div>
                <div className="text-xs sm:text-sm font-medium text-neutral-700">
                  <span className="font-black text-[#121212]">Your Money, One View</span> — Track expenses, stocks, ETFs &amp; mutual funds in one place
                </div>
              </div>

              <div className="flex items-start gap-3">
                <div className="mt-0.5 p-1.5 bg-[#05DF72] text-[#121212] border-2 border-[#121212] rounded-lg shrink-0">
                  <RefreshCw className="w-4 h-4" strokeWidth={2.5} />
                </div>
                <div className="text-xs sm:text-sm font-medium text-neutral-700">
                  <span className="font-black text-[#121212]">Seamless Cloud Sync</span> — Keep your portfolio and expenses in sync across devices
                </div>
              </div>
            </div>
          ) : showInstructions === 'ios' ? (
            <div className="w-full text-left mb-6 bg-[#FFE600]/25 p-4 rounded-xl border-[3px] border-[#121212] shadow-neo-sm space-y-3">
              <p className="text-xs sm:text-sm text-[#121212] font-black uppercase tracking-wide">
                To install on iOS:
              </p>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm font-bold text-[#121212]">
                <span className="w-5 h-5 bg-[#FFE600] border-2 border-[#121212] rounded flex items-center justify-center text-[11px] font-black shrink-0">
                  1
                </span>
                <span>
                  Tap the <Share className="w-4 h-4 inline mx-1" strokeWidth={2.5} />
                  <strong>Share</strong> button in Safari toolbar.
                </span>
              </div>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm font-bold text-[#121212]">
                <span className="w-5 h-5 bg-[#FFE600] border-2 border-[#121212] rounded flex items-center justify-center text-[11px] font-black shrink-0">
                  2
                </span>
                <span>
                  Scroll down and select <PlusSquare className="w-4 h-4 inline mx-1" strokeWidth={2.5} />
                  <strong>Add to Home Screen</strong>.
                </span>
              </div>
            </div>
          ) : (
            <div className="w-full text-left mb-6 bg-[#FFE600]/25 p-4 rounded-xl border-[3px] border-[#121212] shadow-neo-sm space-y-2">
              <p className="text-xs sm:text-sm text-[#121212] font-black uppercase tracking-wide">
                To install Panam Dekho:
              </p>
              <p className="text-xs sm:text-sm font-bold text-neutral-800">
                Open your browser menu (<strong>⋮</strong> or <strong>Share</strong>) and choose{' '}
                <strong>Install App</strong> or <strong>Add to Home Screen</strong>.
              </p>
            </div>
          )}

          {/* Action Buttons */}
          <div className="w-full space-y-3">
            <button
              type="button"
              onClick={handleInstallClick}
              className="w-full py-3.5 px-4 bg-[#FFE600] hover:bg-[#FF8800] text-[#121212] font-black uppercase tracking-wide border-[3px] border-[#121212] rounded-xl shadow-neo active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition-all flex items-center justify-center gap-2 text-sm sm:text-base cursor-pointer"
            >
              <span>{showInstructions !== 'none' ? 'Got it' : 'Install App'}</span>
            </button>

            <button
              type="button"
              onClick={handleDismiss}
              className="w-full py-2 px-4 text-neutral-600 hover:text-[#121212] font-black uppercase tracking-wider text-xs underline underline-offset-4 transition-colors cursor-pointer"
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
