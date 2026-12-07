import { useEffect } from "react";

/**
 * iOS Safari / PWA autoplay unlock for Clozzz Web Audio graphs.
 * Password unlock navigates away (gesture lost); first tap after load resumes
 * every registered AudioContext. Compatible with Screen Wake Lock gestures.
 *
 * Also resumes on visibilitychange/pageshow — when Auto-Lock dims the phone,
 * WebKit suspends AudioContext; earpiece cues stay silent until resume.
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
 */
export function useAudioUnlockGesture(enabled = true) {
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

    const opts = { capture: true, passive: true };
    document.addEventListener("pointerdown", onGesture, opts);
    document.addEventListener("touchstart", onGesture, opts);
    document.addEventListener("keydown", onGesture, opts);
    document.addEventListener("visibilitychange", onVisible);
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow);
    }

    // Opportunistic resume if a prior unlock already primed the page.
    unlockAllAudio();

    return () => {
      document.removeEventListener("pointerdown", onGesture, opts);
      document.removeEventListener("touchstart", onGesture, opts);
      document.removeEventListener("keydown", onGesture, opts);
      document.removeEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow);
      }
    };
  }, [enabled]);
}
