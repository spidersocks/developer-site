import { useEffect } from "react";
import { unlockAllAudio } from "./audioUnlock.js";

/**
 * Screen keep-awake for /clozzz-remote (iOS Safari / Add to Home Screen).
 *
 * Strategy (layered — both run while enabled):
 * 1. Screen Wake Lock API when available (Safari 16.4+ tab; Home Screen PWA
 *    only actually keeps the display on from iOS 18.4 — earlier builds expose
 *    the API but do not hold Autolock; some later builds have regressed).
 * 2. NoSleep-style muted looping video (`/clozzz/keep-awake.mp4`) started on a
 *    user gesture. Required when Wake Lock is missing, refused, or a silent
 *    no-op in standalone.
 *
 * Aggressive video rules (CSS-62 — prior CSS-61 still dimmed in real use):
 * - Keep the element **in the viewport** (Apple: out-of-viewport video pauses).
 * - Video-only asset (no AAC) so it does not fight earpiece Web Audio / BT.
 * - Do not trust `loop` alone — `ended` / stall / pause restarts.
 * - Recreate the element after hide→show (iOS often needs a fresh play()).
 * - Fast heartbeat + playhead watchdog while hands-free.
 * - Stay armed for the whole remote session while the page is visible — not
 *   only countdown / live ticking. Countdown→logo-wait starts ambient music,
 *   which can pause the muted keep-awake video; restart it without unmuting.
 *
 * Real iOS limits (cannot be patched around):
 * - Lock is released whenever the page is hidden (home screen, app switch,
 *   Auto-Lock). Re-request often needs a fresh tap on Safari / PWA.
 * - Low Power Mode forces Auto-Lock ≈ 30s; Wake Lock may look held while the
 *   OS still dims — video is mitigation, not a guarantee.
 * - Silent Web Audio keep-alive does NOT prevent screen sleep on iOS.
 * - Once the display locks, earpiece Web Audio is suspended until the page
 *   is visible again and contexts are resumed.
 */

export const KEEP_AWAKE_VIDEO_SRC = "/clozzz/keep-awake.mp4";

/** Heartbeat: re-check native lock + video after long hands-free runs. */
const HEARTBEAT_MS = 4_000;
/** If currentTime does not advance across this many heartbeats, force restart. */
const STALL_TICKS = 2;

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

/** True in Add to Home Screen / installed PWA (iOS reads display-mode). */
export function isStandaloneDisplayMode(
  win = typeof window !== "undefined" ? window : undefined,
  nav = typeof navigator !== "undefined" ? navigator : undefined
) {
  if (!win) return false;
  try {
    if (typeof win.matchMedia === "function") {
      if (win.matchMedia("(display-mode: standalone)").matches) return true;
      if (win.matchMedia("(display-mode: fullscreen)").matches) return true;
      if (win.matchMedia("(display-mode: minimal-ui)").matches) return true;
    }
  } catch {
    /* ignore */
  }
  // Legacy iOS Safari “Add to Home Screen”.
  return Boolean(nav && "standalone" in nav && nav.standalone);
}

function isDocumentVisible(doc) {
  return !doc || !doc.visibilityState || doc.visibilityState === "visible";
}

/** @type {{ playVideo: Function, acquire: Function } | null} */
let activeKeepAwake = null;

/**
 * Re-arm keep-awake after a live phase change or music start.
 * Safe to call when no controller is mounted.
 */
export function nudgeKeepAwake() {
  if (!activeKeepAwake) return;
  try {
    activeKeepAwake.playVideo({ force: true });
  } catch {
    /* ignore */
  }
  try {
    activeKeepAwake.acquire();
  } catch {
    /* ignore */
  }
  unlockAllAudio();
}

/**
 * Imperative keep-awake controller — isolated for deterministic testing.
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
  let lastVideoTime = -1;
  let stallTicks = 0;
  let videoEpoch = 0;
  let playRetryId = null;
  let playRetryLeft = 0;
  /** @type {Array<() => void>} */
  let videoListeners = [];

  const clearSentinelListener = (target, handler) => {
    if (target && handler && typeof target.removeEventListener === "function") {
      try {
        target.removeEventListener("release", handler);
      } catch {
        /* ignore */
      }
    }
  };

  const detachVideoListeners = () => {
    if (!video) {
      videoListeners = [];
      return;
    }
    for (const off of videoListeners) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    videoListeners = [];
  };

  const bindVideoListener = (el, type, fn) => {
    if (!el || typeof el.addEventListener !== "function") return;
    el.addEventListener(type, fn);
    videoListeners.push(() => {
      try {
        el.removeEventListener(type, fn);
      } catch {
        /* ignore */
      }
    });
  };

  const applyVideoAttrs = (el) => {
    el.setAttribute("data-clozzz-keep-awake", "1");
    el.setAttribute("playsinline", "");
    el.setAttribute("webkit-playsinline", "");
    el.setAttribute("muted", "");
    el.setAttribute("loop", "");
    el.setAttribute("autoplay", "");
    el.setAttribute("disablepictureinpicture", "");
    el.setAttribute("disableremoteplayback", "");
    el.setAttribute("x-webkit-airplay", "deny");
    el.setAttribute("aria-hidden", "true");
    el.muted = true;
    el.defaultMuted = true;
    el.loop = true;
    el.playsInline = true;
    el.autoplay = true;
    el.preload = "auto";
    el.controls = false;
    el.tabIndex = -1;
    try {
      el.volume = 0;
    } catch {
      /* ignore */
    }
    try {
      el.disablePictureInPicture = true;
    } catch {
      /* ignore */
    }
    try {
      if (typeof el.disableRemotePlayback === "boolean") {
        el.disableRemotePlayback = true;
      }
    } catch {
      /* ignore */
    }
    // MUST stay inside the viewport — iOS pauses off-screen / out-of-view video.
    Object.assign(el.style, {
      position: "fixed",
      width: "2px",
      height: "2px",
      left: "0",
      bottom: "0",
      opacity: "0.01",
      pointerEvents: "none",
      zIndex: "-1",
      border: "0",
      margin: "0",
      padding: "0",
      overflow: "hidden",
      // Avoid compositing quirks that can drop tiny layers.
      transform: "translateZ(0)",
    });
  };

  const wireVideoRecovery = (el) => {
    detachVideoListeners();
    const bump = () => {
      if (!videoWanted || disposed || !active) return;
      playVideo({ force: true });
    };
    bindVideoListener(el, "ended", () => {
      try {
        el.currentTime = 0;
      } catch {
        /* ignore */
      }
      bump();
    });
    bindVideoListener(el, "pause", () => {
      if (!videoWanted || disposed || !active) return;
      if (!isDocumentVisible(doc)) return;
      // iOS often fires pause at loop boundaries even with loop=true.
      bump();
    });
    bindVideoListener(el, "stalled", bump);
    bindVideoListener(el, "suspend", bump);
    bindVideoListener(el, "waiting", bump);
    bindVideoListener(el, "error", () => {
      // Corrupt / aborted decode — rebuild element on next play.
      removeVideo({ keepWanted: true });
      bump();
    });
    bindVideoListener(el, "timeupdate", () => {
      if (!videoWanted || disposed || !active) return;
      const t = Number(el.currentTime);
      if (Number.isFinite(t) && t >= 0) lastVideoTime = t;
    });
  };

  const ensureVideo = ({ recreate = false } = {}) => {
    if (!doc || typeof doc.createElement !== "function") return null;

    if (recreate) {
      removeVideo({ keepWanted: true });
    }

    if (video && video.isConnected !== false) return video;

    const existing =
      typeof doc.querySelector === "function"
        ? doc.querySelector("[data-clozzz-keep-awake]")
        : null;
    if (existing && !recreate) {
      video = existing;
      applyVideoAttrs(video);
      if (!video.getAttribute("src") && videoSrc) {
        video.src = videoSrc;
      }
      wireVideoRecovery(video);
      return video;
    }

    const el = doc.createElement("video");
    applyVideoAttrs(el);
    el.src = videoSrc;
    try {
      doc.body?.appendChild(el);
    } catch {
      /* ignore missing body */
    }
    video = el;
    videoEpoch += 1;
    wireVideoRecovery(video);
    return video;
  };

  const playVideo = ({ force = false } = {}) => {
    if (!videoWanted || disposed || !active) return false;
    if (!isDocumentVisible(doc)) return false;
    const el = ensureVideo();
    if (!el) return false;
    try {
      el.muted = true;
      el.defaultMuted = true;
      try {
        el.volume = 0;
      } catch {
        /* ignore */
      }
      if (!force && !el.paused && !el.ended) {
        unlockAllAudio();
        return true;
      }
      if (force) {
        try {
          if (el.ended || (Number.isFinite(el.duration) && el.currentTime >= el.duration - 0.05)) {
            el.currentTime = 0;
          }
        } catch {
          /* ignore */
        }
      }
      const p = el.play?.();
      if (p && typeof p.then === "function") {
        p.then(() => {
          stallTicks = 0;
          clearPlayRetry();
          // Muted video start can interrupt iOS Web Audio — resume immediately.
          unlockAllAudio();
        }).catch(() => {
          // Music start / phase change often pauses the video; iOS then
          // rejects play() without a gesture. Keep retrying while visible.
          armPlayRetry();
        });
      } else {
        unlockAllAudio();
      }
      return true;
    } catch {
      armPlayRetry();
      return false;
    }
  };

  const clearPlayRetry = () => {
    if (playRetryId != null && win && typeof win.clearInterval === "function") {
      win.clearInterval(playRetryId);
    }
    playRetryId = null;
    playRetryLeft = 0;
  };

  const armPlayRetry = () => {
    if (disposed || !active || !videoWanted) return;
    if (!win || typeof win.setInterval !== "function") return;
    playRetryLeft = Math.max(playRetryLeft, 20);
    if (playRetryId != null) return;
    playRetryId = win.setInterval(() => {
      if (disposed || !active || !videoWanted || !isDocumentVisible(doc)) {
        clearPlayRetry();
        return;
      }
      playRetryLeft -= 1;
      if (video && !video.paused && !video.ended) {
        clearPlayRetry();
        unlockAllAudio();
        return;
      }
      playVideo({ force: true });
      acquire();
      if (playRetryLeft <= 0) clearPlayRetry();
    }, 750);
  };

  const pauseVideo = () => {
    if (!video) return;
    try {
      video.pause?.();
    } catch {
      /* ignore */
    }
  };

  const removeVideo = ({ keepWanted = false } = {}) => {
    detachVideoListeners();
    pauseVideo();
    if (video && typeof video.remove === "function") {
      try {
        video.remove();
      } catch {
        /* ignore */
      }
    }
    video = null;
    lastVideoTime = -1;
    stallTicks = 0;
    if (!keepWanted) {
      /* caller may clear videoWanted */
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
          playVideo({ force: true });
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
      }

      return true;
    } catch {
      inFlight = false;
      // Native lock refused — video fallback is the recovery path.
      playVideo({ force: true });
      pendingAcquire = false;
      return false;
    }
  };

  const onVisibilityChange = () => {
    if (isDocumentVisible(doc)) {
      if (videoWanted) {
        playVideo({ force: true });
        const el = video;
        if (el && el.paused) {
          // iOS often won't resume the old element after hide.
          ensureVideo({ recreate: true });
          playVideo({ force: true });
        }
      }
      unlockAllAudio();
      acquire();
    } else {
      // Spec: browser already released the sentinel; mirror that locally and
      // pause the video so we don't fight background media policies.
      release();
      pauseVideo();
    }
  };

  const onPageShow = () => {
    if (isDocumentVisible(doc)) {
      if (videoWanted) {
        playVideo({ force: true });
        const el = video;
        if (el && el.paused) {
          ensureVideo({ recreate: true });
          playVideo({ force: true });
        }
      }
      unlockAllAudio();
      acquire();
    }
  };

  const onHide = () => {
    release();
    pauseVideo();
  };

  const onUserGesture = () => {
    // Start video first while the gesture is still transient-activation-
    // valid; awaiting wakeLock.request() first can burn the gesture on iOS.
    videoWanted = true;
    playVideo({ force: true });
    if (!sentinel || sentinel.released) {
      acquire();
    }
  };

  const onHeartbeat = () => {
    if (disposed || !active || !isDocumentVisible(doc)) return;

    if (videoWanted) {
      const el = video || ensureVideo();
      if (!el) {
        /* nothing */
      } else if (el.paused || el.ended) {
        playVideo({ force: true });
        stallTicks = 0;
      } else {
        const t = Number(el.currentTime);
        if (
          Number.isFinite(t) &&
          lastVideoTime >= 0 &&
          Math.abs(t - lastVideoTime) < 0.01
        ) {
          stallTicks += 1;
          if (stallTicks >= STALL_TICKS) {
            // Playhead frozen while "playing" — classic iOS NoSleep failure.
            try {
              el.currentTime = 0;
            } catch {
              /* ignore */
            }
            playVideo({ force: true });
            if (stallTicks >= STALL_TICKS + 1) {
              ensureVideo({ recreate: true });
              playVideo({ force: true });
            }
          }
        } else {
          stallTicks = 0;
        }
        if (Number.isFinite(t)) lastVideoTime = t;
      }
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

    // Mount video early (still needs gesture to actually play on iOS).
    ensureVideo();
    // Opportunistic native acquire (may need a later gesture on Safari).
    acquire();
    activeKeepAwake = api;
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
    clearPlayRetry();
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
    if (activeKeepAwake === api) activeKeepAwake = null;
  };

  const api = {
    start,
    acquire,
    release,
    dispose,
    playVideo,
    ensureVideo,
    nudge: () => {
      playVideo({ force: true });
      acquire();
      unlockAllAudio();
    },
    hasLock: () => Boolean(sentinel && !sentinel.released),
    hasVideo: () => Boolean(video && !video.paused),
    getVideo: () => video,
    getVideoEpoch: () => videoEpoch,
  };
  return api;
}

/**
 * Hold screen keep-awake while `enabled` is true and the page is visible.
 * Uses Wake Lock when present and always arms the silent-video fallback.
 * `enabled` should stay true for the whole remote session unless powered off.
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
