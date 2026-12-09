import { useEffect, useRef } from 'react';

/**
 * Runs a polling callback at `delayMs` while the browser tab is visible,
 * and triggers a cooldown-gated refresh when the tab regains focus.
 */
export function useVisibilityPolling(
  callback,
  delayMs,
  { enabled = true, immediate = false, focusCooldownMs = 5000 } = {}
) {
  const callbackRef = useRef(callback);
  const lastRunRef = useRef(immediate ? 0 : Date.now());
  const hasRunInitiallyRef = useRef(false);

  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled || !delayMs) return;

    const invoke = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      lastRunRef.current = Date.now();
      callbackRef.current?.();
    };

    if (immediate) {
      if (!hasRunInitiallyRef.current || Date.now() - lastRunRef.current >= focusCooldownMs) {
        hasRunInitiallyRef.current = true;
        invoke();
      }
    } else {
      lastRunRef.current = Date.now();
    }

    const intervalId = setInterval(invoke, delayMs);

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (Date.now() - lastRunRef.current >= focusCooldownMs) {
          invoke();
        }
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      clearInterval(intervalId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [enabled, delayMs, immediate, focusCooldownMs]);
}
