import { useEffect, useRef } from 'react';

export function useWakeLock(active: boolean): void {
  const lockRef = useRef<WakeLockSentinel | null>(null);

  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) {
      void lockRef.current?.release().catch(() => undefined);
      lockRef.current = null;
      return;
    }
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      if (lockRef.current && !lockRef.current.released) return;
      try {
        lockRef.current = await navigator.wakeLock.request('screen');
      } catch { /* ignore policy/battery blocks */ }
    };
    const onVis = () => { if (document.visibilityState === 'visible') void acquire(); };
    void acquire();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      void lockRef.current?.release().catch(() => undefined);
      lockRef.current = null;
    };
  }, [active]);
}
