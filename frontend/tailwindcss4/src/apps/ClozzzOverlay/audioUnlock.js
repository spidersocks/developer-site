import { useEffect } from "react";

/**
 * iOS Safari / PWA autoplay unlock for Clozzz Web Audio graphs.
 * Password unlock navigates away (gesture lost); first tap after load resumes
 * every registered AudioContext. Compatible with Screen Wake Lock gestures.
 *
 * Also resumes on visibilitychange/pageshow — when Auto-Lock dims the phone,
 * WebKit suspends AudioContext; earpiece cues stay silent until resume.
 *
 * CSS-62: also attach per-context `statechange` listeners and a short
 * heartbeat while the remote is live, so Bluetooth route flaps / brief
 * interruptions do not leave cues/music suspended until the next tap.
 */

/** @type {Set<AudioContext>} */
const contexts = new Set();

/** @type {WeakMap<AudioContext, () => void>} */
const stateUnsubs = new WeakMap();

/**
 * Track an AudioContext so gesture unlock can resume it.
 * @param {AudioContext | null | undefined} ctx
 * @returns {() => void} unregister
 */
export function registerAudioContext(ctx) {
  if (!ctx) return () => {};
  contexts.add(ctx);

  // Auto-resume when WebKit flips to suspended/interrupted without a hide.
  if (typeof ctx.addEventListener === "function") {
    const onState = () => {
      try {
        if (ctx.state === "suspended" || ctx.state === "interrupted") {
          ctx.resume().catch(() => {});
        }
      } catch {
        /* closed */
      }
    };
    ctx.addEventListener("statechange", onState);
    stateUnsubs.set(ctx, () => {
      try {
        ctx.removeEventListener("statechange", onState);
      } catch {
        /* ignore */
      }
    });
  }

  return () => {
    contexts.delete(ctx);
    const off = stateUnsubs.get(ctx);
    if (off) {
      off();
      stateUnsubs.delete(ctx);
    }
  };
}

/** Resume every registered context (safe to call outside a gesture too). */
export function unlockAllAudio() {
  for (const ctx of contexts) {
    try {
      if (!ctx) continue;
      // "interrupted" appears on some WebKit builds after lock / route change.
      if (ctx.state === "suspended" || ctx.state === "interrupted") {
        ctx.resume().catch(() => {});
      }
    } catch {
      /* ignore closed contexts */
    }
  }
}

/**
 * Capture-phase gesture listeners that resume suspended AudioContexts,
 * plus visibility/pageshow resume after Auto-Lock or PWA backgrounding.
 * Mirrors wake-lock gesture retry so one tap unlocks both screen + audio.
 *
 * @param {boolean} [enabled=true]
 * @param {{ heartbeatMs?: number }} [opts]
 */
export function useAudioUnlockGesture(enabled = true, opts = {}) {
  const heartbeatMs =
    typeof opts.heartbeatMs === "number" ? opts.heartbeatMs : 2_000;

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return undefined;

    const onGesture = () => {
      unlockAllAudio();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") unlockAllAudio();
    };
    const onPageShow = () => {
      unlockAllAudio();
    };

    const optsCapture = { capture: true, passive: true };
    document.addEventListener("pointerdown", onGesture, optsCapture);
    document.addEventListener("touchstart", onGesture, optsCapture);
    document.addEventListener("keydown", onGesture, optsCapture);
    document.addEventListener("visibilitychange", onVisible);
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow);
    }

    // Opportunistic resume if a prior unlock already primed the page.
    unlockAllAudio();

    let beatId = null;
    if (
      heartbeatMs > 0 &&
      typeof window !== "undefined" &&
      typeof window.setInterval === "function"
    ) {
      beatId = window.setInterval(() => {
        if (document.visibilityState === "visible") unlockAllAudio();
      }, heartbeatMs);
    }

    return () => {
      document.removeEventListener("pointerdown", onGesture, optsCapture);
      document.removeEventListener("touchstart", onGesture, optsCapture);
      document.removeEventListener("keydown", onGesture, optsCapture);
      document.removeEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow);
      }
      if (beatId != null) window.clearInterval(beatId);
    };
  }, [enabled, heartbeatMs]);
}
