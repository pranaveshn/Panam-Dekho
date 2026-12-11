import React, { useCallback, useEffect, useRef, useState } from 'react';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          theme?: 'light' | 'dark' | 'auto';
          callback?: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
        }
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
  }
}

interface TurnstileWidgetProps {
  onVerify: (token: string) => void;
  onExpire: () => void;
  resetSignal?: number;
}

type WidgetStatus = 'loading' | 'ready' | 'verified' | 'expired' | 'error';

const TURNSTILE_SCRIPT_ID = 'cf-turnstile-script';
const SCRIPT_LOAD_TIMEOUT_MS = 10000;

export const TurnstileWidget: React.FC<TurnstileWidgetProps> = ({
  onVerify,
  onExpire,
  resetSignal = 0,
}) => {
  const siteKey = (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined)?.trim() || '';
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  const [status, setStatus] = useState<WidgetStatus>('loading');
  const [retryCount, setRetryCount] = useState(0);

  const removeWidget = useCallback(() => {
    if (widgetIdRef.current && window.turnstile) {
      try {
        window.turnstile.remove(widgetIdRef.current);
      } catch { }
      widgetIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!siteKey) return;

    let cancelled = false;
    setStatus('loading');

    const renderWidget = () => {
      if (cancelled || !containerRef.current || !window.turnstile) return;
      removeWidget();
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          theme: 'light',
          callback: (token: string) => {
            if (!cancelled) setStatus('verified');
            onVerify(token);
          },
          'expired-callback': () => {
            if (!cancelled) setStatus('expired');
            onExpire();
          },
          'error-callback': () => {
            if (!cancelled) setStatus('error');
            onExpire();
          },
        });
        if (!cancelled) setStatus('ready');
      } catch {
        if (!cancelled) setStatus('error');
        onExpire();
      }
    };

    if (window.turnstile) {
      renderWidget();
      return () => {
        cancelled = true;
        removeWidget();
      };
    }

    const onScriptError = () => {
      if (!cancelled) setStatus('error');
      onExpire();
    };

    let script = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.id = TURNSTILE_SCRIPT_ID;
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }

    script.addEventListener('load', renderWidget);
    script.addEventListener('error', onScriptError);

    const timeoutId = window.setTimeout(() => {
      if (!cancelled && !window.turnstile) {
        setStatus('error');
        onExpire();
      }
    }, SCRIPT_LOAD_TIMEOUT_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      script?.removeEventListener('load', renderWidget);
      script?.removeEventListener('error', onScriptError);
      removeWidget();
    };
  }, [siteKey, onVerify, onExpire, removeWidget, retryCount]);

  useEffect(() => {
    if (resetSignal > 0 && widgetIdRef.current && window.turnstile) {
      try {
        setStatus('ready');
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        setStatus('error');
      }
    }
  }, [resetSignal]);

  const handleRetry = () => {
    onExpire();
    if (!window.turnstile) {
      document.getElementById(TURNSTILE_SCRIPT_ID)?.remove();
    }
    setRetryCount((c) => c + 1);
  };

  if (!siteKey) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div ref={containerRef} className="min-h-[65px] flex items-center justify-center" />
      <div className="flex items-center justify-between gap-2 text-[11px] font-bold px-1">
        {status === 'loading' && (
          <span className="text-neutral-600">Loading human verification…</span>
        )}
        {status === 'ready' && (
          <span className="text-neutral-600">Verifying browser…</span>
        )}
        {status === 'verified' && (
          <span className="text-[#059669]">Human verification complete</span>
        )}
        {status === 'expired' && (
          <span className="text-[#D97706]">Verification expired. Please retry.</span>
        )}
        {status === 'error' && (
          <span className="text-[#FF4343]">
            Verification blocked or unreachable (check ad blocker/network).
          </span>
        )}
        {(status === 'error' || status === 'expired') && (
          <button
            type="button"
            onClick={handleRetry}
            className="underline text-[#121212] hover:text-[#0066FF] shrink-0 cursor-pointer"
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
};
