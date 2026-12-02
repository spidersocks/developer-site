import { useEffect } from "react";

/**
 * Screen Wake Lock helper for /clozzz-remote (esp. iOS Safari / Add to Home Screen).
 * Gracefully no-ops when unsupported or rejected (e.g. Low Power Mode, OBS CEF, HTTP).
 */

export function isWakeLockSupported(
  nav = typeof navigator !== "undefined" ? navigator : undefined
) {
  return Boolean(
    nav &&
      "wakeLock" in nav &&
      nav.wakeLock &&
      typeof nav.wakeLock.request === "function"
  );
}

/**
 * Imperative Wake Lock lifecycle controller — isolated for deterministic testing.
 * Handles:
 * - Immediate request when visible
 * - Re-acquire on visibilitychange (visible) and pageshow (iOS bfcache / PWA resume)
 * - Release on visibilitychange (hidden), pagehide, beforeunload, and dispose
 * - Passive capture gesture retry if initial acquire was blocked (iOS strict activation)
 * - Safe disposal of late-resolving request promises
 */
export function createWakeLockController({
  nav = typeof navigator !== "undefined" ? navigator : undefined,
  doc = typeof document !== "undefined" ? document : undefined,
  win = typeof window !== "undefined" ? window : undefined,
} = {}) {
  let active = false;
  let disposed = false;
  let inFlight = false;
  let sentinel = null;
  let releaseHandler = null;

  const isVisible = () => !doc || !doc.visibilityState || doc.visibilityState === "visible";

  const clearSentinelListener = (target, handler) => {
    if (target && handler && typeof target.removeEventListener === "function") {
      try {
        target.removeEventListener("release", handler);
      } catch {
        /* ignore */
      }
    }
  };

  const release = async () => {
    const prev = sentinel;
    const prevHandler = releaseHandler;
    sentinel = null;
    releaseHandler = null;
    if (!prev) return;
    clearSentinelListener(prev, prevHandler);
    try {
      if (!prev.released && typeof prev.release === "function") {
        await prev.release();
      }
    } catch {
      /* ignore already-released sentinel */
    }
  };

  const acquire = async () => {
    if (disposed || !active || !isVisible()) return false;
    if (!isWakeLockSupported(nav)) return false;
    if (sentinel && !sentinel.released) return true;
    if (inFlight) return false;

    inFlight = true;
    try {
      const lock = await nav.wakeLock.request("screen");
      inFlight = false;

      if (disposed || !active || !isVisible()) {
        try {
          if (lock && !lock.released && typeof lock.release === "function") {
            await lock.release();
          }
        } catch {
          /* ignore */
        }
        return false;
      }

      if (sentinel && sentinel !== lock) {
        const old = sentinel;
        const oldHandler = releaseHandler;
        clearSentinelListener(old, oldHandler);
        try {
          if (!old.released && typeof old.release === "function") {
            old.release().catch(() => {});
          }
        } catch {
          /* ignore */
        }
      }

      const onRelease = () => {
        if (sentinel === lock) {
          sentinel = null;
          releaseHandler = null;
        }
      };
      sentinel = lock;
      releaseHandler = onRelease;
      if (typeof lock?.addEventListener === "function") {
        lock.addEventListener("release", onRelease);
      }
      return true;
    } catch {
      inFlight = false;
      return false;
    }
  };

  const onVisibilityChange = () => {
    if (isVisible()) {
      acquire();
    } else {
      release();
    }
  };

  const onPageShow = () => {
    if (isVisible()) acquire();
  };

  const onHide = () => {
    release();
  };

  const onUserGesture = () => {
    if (!sentinel || sentinel.released) {
      acquire();
    }
  };

  const start = () => {
    if (disposed || active || !isWakeLockSupported(nav)) return;
    active = true;
    if (doc && typeof doc.addEventListener === "function") {
      doc.addEventListener("visibilitychange", onVisibilityChange);
      doc.addEventListener("pointerdown", onUserGesture, {
        capture: true,
        passive: true,
      });
      doc.addEventListener("touchstart", onUserGesture, {
        capture: true,
        passive: true,
      });
      doc.addEventListener("keydown", onUserGesture, {
        capture: true,
        passive: true,
      });
    }
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("pageshow", onPageShow);
      win.addEventListener("pagehide", onHide);
      win.addEventListener("beforeunload", onHide);
    }
    acquire();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      doc.removeEventListener("pointerdown", onUserGesture, { capture: true });
      doc.removeEventListener("touchstart", onUserGesture, { capture: true });
      doc.removeEventListener("keydown", onUserGesture, { capture: true });
    }
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pageshow", onPageShow);
      win.removeEventListener("pagehide", onHide);
      win.removeEventListener("beforeunload", onHide);
    }
    release();
  };

  return {
    start,
    acquire,
    release,
    dispose,
    hasLock: () => Boolean(sentinel && !sentinel.released),
  };
}

/**
 * Hold a Screen Wake Lock while `enabled` is true and the page is visible.
 * No-ops gracefully when Screen Wake Lock API is unavailable.
 */
export function useWakeLock(enabled = true) {
  useEffect(() => {
    if (!enabled || !isWakeLockSupported()) return undefined;
    const ctrl = createWakeLockController();
    ctrl.start();
    return () => {
      ctrl.dispose();
    };
  }, [enabled]);
}
