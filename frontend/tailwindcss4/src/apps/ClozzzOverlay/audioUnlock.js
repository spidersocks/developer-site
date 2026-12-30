import { useEffect } from "react";

/**
 * iOS Safari / PWA autoplay unlock for Clozzz Web Audio graphs.
 * Password unlock navigates away (gesture lost); first tap after load resumes
 * every registered AudioContext. Compatible with Screen Wake Lock gestures.
 *
 * Also resumes on visibilitychange/pageshow — when Auto-Lock dims the phone,
 * WebKit suspends AudioContext; earpiece cues stay silent until resume.
 *
 * Shared AudioContext: iOS is flaky with multiple contexts (cue + ambient).
 * One graph, refcounted, kept warm across remote-audio toggle remounts.
 *
 * navigator.audioSession.type = "playback" so Web Audio is treated as media
 * (audible with the Ring/Silent switch, less likely to drop when the muted
 * keep-awake <video> starts).
 */

/** @type {Set<AudioContext>} */
const contexts = new Set();

/** @type {WeakMap<AudioContext, () => void>} */
const stateUnsubs = new WeakMap();

/** @type {AudioContext | null} */
let sharedCtx = null;
let sharedRefs = 0;
/** @type {AudioNode | null} */
let sharedKeepAlive = null;

/**
 * Tell iOS this page plays media, not ambient UI clicks.
 * Safe to call repeatedly.
 */
export function enablePlaybackAudioSession() {
  try {
    const session =
      typeof navigator !== "undefined" ? navigator.audioSession : null;
    if (session && session.type !== "playback") {
      session.type = "playback";
    }
  } catch {
    /* unsupported */
  }
}

/**
 * Track an AudioContext so gesture unlock can resume it.
 * @param {AudioContext | null | undefined} ctx
 * @returns {() => void} unregister
 */
export function registerAudioContext(ctx) {
  if (!ctx) return () => {};
  contexts.add(ctx);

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

function startSharedKeepAlive(ctx) {
  if (sharedKeepAlive) return;
  try {
    const mute = ctx.createGain();
    mute.gain.value = 0;
    mute.connect(ctx.destination);
    if (typeof ctx.createConstantSource === "function") {
      const keep = ctx.createConstantSource();
      keep.offset.value = 0;
      keep.connect(mute);
      keep.start();
      sharedKeepAlive = keep;
    } else {
      const keep = ctx.createOscillator();
      keep.frequency.value = 1;
      keep.connect(mute);
      keep.start();
      sharedKeepAlive = keep;
    }
  } catch {
    sharedKeepAlive = null;
  }
}

/**
 * Refcounted page-level AudioContext. Cue + ambient share one graph on iOS.
 * @returns {AudioContext | null}
 */
export function acquireAudioContext() {
  enablePlaybackAudioSession();
  const AC =
    typeof window !== "undefined"
      ? window.AudioContext || window.webkitAudioContext
      : null;
  if (!AC) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new AC();
    registerAudioContext(sharedCtx);
    startSharedKeepAlive(sharedCtx);
  }
  sharedRefs += 1;
  if (sharedCtx.state === "suspended" || sharedCtx.state === "interrupted") {
    sharedCtx.resume().catch(() => {});
  }
  return sharedCtx;
}

/**
 * Drop a ref. Context stays open for the page so toggling remote audio off/on
 * does not require a fresh iOS gesture.
 */
export function releaseAudioContext(ctx) {
  if (!ctx || ctx !== sharedCtx) return;
  sharedRefs = Math.max(0, sharedRefs - 1);
}

/** Resume every registered context (safe to call outside a gesture too). */
export function unlockAllAudio() {
  enablePlaybackAudioSession();
  for (const ctx of contexts) {
    try {
      if (!ctx) continue;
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
 *
 * @param {boolean} [enabled=true]
 * @param {{ heartbeatMs?: number }} [opts]
 */
export function useAudioUnlockGesture(enabled = true, opts = {}) {
  const heartbeatMs =
    typeof opts.heartbeatMs === "number" ? opts.heartbeatMs : 2_000;

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return undefined;

    enablePlaybackAudioSession();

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
