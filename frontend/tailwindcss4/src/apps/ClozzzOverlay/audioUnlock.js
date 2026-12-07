import { useEffect } from "react";

/**
 * iOS Safari / PWA autoplay unlock for Clozzz Web Audio graphs.
 * Password unlock navigates away (gesture lost); first tap after load resumes
 * every registered AudioContext. Compatible with Screen Wake Lock gestures.
 */

/** @type {Set<AudioContext>} */
const contexts = new Set();

/**
 * Track an AudioContext so gesture unlock can resume it.
 * @param {AudioContext | null | undefined} ctx
 * @returns {() => void} unregister
 */
export function registerAudioContext(ctx) {
  if (!ctx) return () => {};
  contexts.add(ctx);
  return () => {
    contexts.delete(ctx);
  };
}

/** Resume every registered context (safe to call outside a gesture too). */
export function unlockAllAudio() {
  for (const ctx of contexts) {
    try {
      if (ctx && ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
    } catch {
      /* ignore closed contexts */
    }
  }
}

/**
 * Capture-phase gesture listeners that resume suspended AudioContexts.
 * Mirrors wake-lock gesture retry so one tap unlocks both screen + audio.
 *
 * @param {boolean} [enabled=true]
 */
export function useAudioUnlockGesture(enabled = true) {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return undefined;

    const onGesture = () => {
      unlockAllAudio();
    };

    const opts = { capture: true, passive: true };
    document.addEventListener("pointerdown", onGesture, opts);
    document.addEventListener("touchstart", onGesture, opts);
    document.addEventListener("keydown", onGesture, opts);

    // Opportunistic resume if a prior unlock already primed the page.
    unlockAllAudio();

    return () => {
      document.removeEventListener("pointerdown", onGesture, opts);
      document.removeEventListener("touchstart", onGesture, opts);
      document.removeEventListener("keydown", onGesture, opts);
    };
  }, [enabled]);
}
