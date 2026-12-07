import { useEffect } from "react";

/**
 * Screen keep-awake for /clozzz-remote (iOS Safari / Add to Home Screen).
 *
 * Strategy (layered — both run while enabled):
 * 1. Screen Wake Lock API when available (Safari 16.4+ tab; Home Screen PWA
 *    only actually keeps the display on from iOS 18.4 — earlier builds expose
 *    the API but do not hold Autolock).
 * 2. NoSleep-style muted looping video (`/clozzz/keep-awake.mp4`) started on a
 *    user gesture. Needed when Wake Lock is missing, refused, or a no-op on
 *    older Home Screen web apps.
 *
 * Real iOS limits (cannot be patched around):
 * - Lock is released whenever the page is hidden (home screen, app switch,
 *   Auto-Lock). Re-request often needs a fresh tap on Safari.
 * - Low Power Mode forces Auto-Lock ≈ 30s; Wake Lock may be held in software
 *   while the OS still dims — video fallback is the practical mitigation.
 * - Silent Web Audio keep-alive does NOT prevent screen sleep on iOS.
 * - Once the display locks, earpiece Web Audio is suspended until the page
 *   is visible again and contexts are resumed.
 */

export const KEEP_AWAKE_VIDEO_SRC = "/clozzz/keep-awake.mp4";

/** Heartbeat: re-check native lock + video after long hands-free runs. */
const HEARTBEAT_MS = 20_000;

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

function isDocumentVisible(doc) {
  return !doc || !doc.visibilityState || doc.visibilityState === "visible";
}

/**
 * Imperative keep-awake controller — isolated for deterministic testing.
 * Handles:
 * - Native Wake Lock request when visible
 * - Re-acquire on visibilitychange / pageshow / sentinel release / heartbeat
 * - Release on hide / pagehide / beforeunload / dispose
 * - Gesture-first silent video fallback (start video before awaiting lock)
 * - Pending acquire queue when a request is already in flight
 */
export function createWakeLockController({
  nav = typeof navigator !== "undefined" ? navigator : undefined,
  doc = typeof document !== "undefined" ? document : undefined,
  win = typeof window !== "undefined" ? window : undefined,
  videoSrc = KEEP_AWAKE_VIDEO_SRC,
  heartbeatMs = HEARTBEAT_MS,
} = {}) {
  let active = false;
  let disposed = false;
  let inFlight = false;
  let pendingAcquire = false;
  let sentinel = null;
  let releaseHandler = null;
  let video = null;
  let heartbeatId = null;
  let videoWanted = false;

  const clearSentinelListener = (target, handler) => {
    if (target && handler && typeof target.removeEventListener === "function") {
      try {
        target.removeEventListener("release", handler);
      } catch {
        /* ignore */
      }
    }
  };

  const ensureVideo = () => {
    if (!doc || typeof doc.createElement !== "function") return null;
    if (video && video.isConnected !== false) return video;

    const existing =
      typeof doc.querySelector === "function"
        ? doc.querySelector("[data-clozzz-keep-awake]")
        : null;
    if (existing) {
      video = existing;
      return video;
    }

    const el = doc.createElement("video");
    el.setAttribute("data-clozzz-keep-awake", "1");
    el.setAttribute("playsinline", "");
    el.setAttribute("webkit-playsinline", "");
    el.setAttribute("aria-hidden", "true");
    el.muted = true;
    el.defaultMuted = true;
    el.loop = true;
    el.playsInline = true;
    el.preload = "auto";
    el.tabIndex = -1;
    Object.assign(el.style, {
      position: "fixed",
      width: "1px",
      height: "1px",
      left: "-9999px",
      top: "0",
      opacity: "0",
      pointerEvents: "none",
    });
    el.src = videoSrc;
    try {
      doc.body?.appendChild(el);
    } catch {
      /* ignore missing body */
    }
    video = el;
    return video;
  };

  const playVideo = () => {
    if (!videoWanted || disposed || !active) return false;
    if (!isDocumentVisible(doc)) return false;
    const el = ensureVideo();
    if (!el) return false;
    try {
      el.muted = true;
      const p = el.play?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const pauseVideo = () => {
    if (!video) return;
    try {
      video.pause?.();
    } catch {
      /* ignore */
    }
  };

  const removeVideo = () => {
    pauseVideo();
    if (video && typeof video.remove === "function") {
      try {
        video.remove();
      } catch {
        /* ignore */
      }
    }
    video = null;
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
    if (disposed || !active) return false;
    if (!isDocumentVisible(doc)) return false;

    // Keep the video fallback warm whenever we intend to stay awake.
    if (videoWanted) playVideo();

    if (!isWakeLockSupported(nav)) return Boolean(video && !video.paused);
    if (sentinel && !sentinel.released) return true;
    if (inFlight) {
      pendingAcquire = true;
      return false;
    }

    inFlight = true;
    try {
      const lock = await nav.wakeLock.request("screen");
      inFlight = false;

      if (disposed || !active || !isDocumentVisible(doc)) {
        try {
          if (lock && !lock.released && typeof lock.release === "function") {
            await lock.release();
          }
        } catch {
          /* ignore */
        }
        if (pendingAcquire && !disposed && active && isDocumentVisible(doc)) {
          pendingAcquire = false;
          acquire();
        } else {
          pendingAcquire = false;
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
        // OS dropped the lock while we still want it (visibility flicker,
        // Autolock quirk). Re-request + nudge video without waiting for a tap.
        if (!disposed && active && isDocumentVisible(doc)) {
          if (typeof win !== "undefined" && typeof win.setTimeout === "function") {
            win.setTimeout(() => {
              if (!disposed && active && isDocumentVisible(doc)) acquire();
            }, 0);
          } else {
            acquire();
          }
        }
      };
      sentinel = lock;
      releaseHandler = onRelease;
      if (typeof lock?.addEventListener === "function") {
        lock.addEventListener("release", onRelease);
      }

      if (pendingAcquire) {
        pendingAcquire = false;
        // Already holding; nothing extra unless the new request replaced us.
      }

      return true;
    } catch {
      inFlight = false;
      // Native lock refused — video fallback is the recovery path.
      playVideo();
      if (pendingAcquire && !disposed && active && isDocumentVisible(doc)) {
        pendingAcquire = false;
        // Don't immediately loop on hard NotAllowedError; wait for gesture /
        // visibility / heartbeat. Still leave pending cleared.
      } else {
        pendingAcquire = false;
      }
      return false;
    }
  };

  const onVisibilityChange = () => {
    if (isDocumentVisible(doc)) {
      acquire();
    } else {
      // Spec: browser already released the sentinel; mirror that locally and
      // pause the video so we don't fight background media policies.
      release();
      pauseVideo();
    }
  };

  const onPageShow = () => {
    if (isDocumentVisible(doc)) acquire();
  };

  const onHide = () => {
    release();
    pauseVideo();
  };

  const onUserGesture = () => {
    // Start video first while the gesture is still transient-activation-
    // valid; awaiting wakeLock.request() first can burn the gesture on iOS.
    videoWanted = true;
    playVideo();
    if (!sentinel || sentinel.released) {
      acquire();
    }
  };

  const onHeartbeat = () => {
    if (disposed || !active || !isDocumentVisible(doc)) return;
    if (videoWanted) {
      const el = video || ensureVideo();
      if (el && el.paused) playVideo();
    }
    if (!sentinel || sentinel.released) acquire();
  };

  const start = () => {
    if (disposed || active) return;
    active = true;
    // Enable video path immediately; first successful play still needs a
    // gesture on iOS, which onUserGesture supplies.
    videoWanted = true;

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
    if (win && typeof win.setInterval === "function" && heartbeatMs > 0) {
      heartbeatId = win.setInterval(onHeartbeat, heartbeatMs);
    }

    // Opportunistic native acquire (may need a later gesture on Safari).
    acquire();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    videoWanted = false;
    pendingAcquire = false;
    if (heartbeatId != null && win && typeof win.clearInterval === "function") {
      win.clearInterval(heartbeatId);
      heartbeatId = null;
    }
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
    removeVideo();
  };

  return {
    start,
    acquire,
    release,
    dispose,
    playVideo,
    hasLock: () => Boolean(sentinel && !sentinel.released),
    hasVideo: () => Boolean(video && !video.paused),
  };
}

/**
 * Hold screen keep-awake while `enabled` is true and the page is visible.
 * Uses Wake Lock when present and always arms the silent-video fallback.
 */
export function useWakeLock(enabled = true) {
  useEffect(() => {
    if (!enabled) return undefined;
    const ctrl = createWakeLockController();
    ctrl.start();
    return () => {
      ctrl.dispose();
    };
  }, [enabled]);
}
