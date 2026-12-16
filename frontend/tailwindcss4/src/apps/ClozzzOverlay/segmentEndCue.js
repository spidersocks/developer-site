import { useEffect, useRef } from "react";
import { DEFAULT_CUE_VOLUME, sliderToCueGain } from "./ambientMusic.js";
import { registerAudioContext, unlockAllAudio } from "./audioUnlock.js";

// Mixkit “Simple countdown” (922, Mixkit License) — original file, natural 1×.
// Cache-bust for OBS CEF after asset swaps.
export const SEGMENT_END_CUE_SRC = "/clozzz/segment-end-cue.wav?v=mixkit922orig";
/**
 * Original Mixkit 922 (stereo 44.1kHz, ~6.5s): measured RMS peaks
 * ~0.01 / 1.008 / 2.01 / 3.008s (~1s spacing). Do NOT pitch/warp/speed-rebuild.
 * playbackRate always 1. Digit sync: tone1 as painted “3” appears, then 2, 1,
 * final tone on switch (rem=0). Web Audio BufferSource — no HTMLAudio seek lag.
 */
export const CUE_PEAKS_AUDIO_SEC = [0.01, 1.008, 2.01, 3.008];
export const CUE_FOURTH_PEAK_SEC = CUE_PEAKS_AUDIO_SEC[3];
export const CUE_PLAYBACK_RATE = 1;
/** Wall-seconds from first→fourth peak (= fourth at rate 1). */
export const SEGMENT_END_CUE_SEC = CUE_FOURTH_PEAK_SEC / CUE_PLAYBACK_RATE;
/**
 * Digit sync (painted ceil clock):
 *   rem shows 3 → peak 0, shows 2 → peak 1, shows 1 → peak 2, rem=0 / switch → peak 3.
 * Do NOT bake lead into the buffer seek (that skipped peak 0 and felt late).
 *
 * Schedule on AudioContext.currentTime look-ahead (not reactive rAF start) so
 * OBS CEF frame jank cannot shift peaks relative to painted digits.
 * CUE_ARM_EARLY_SEC retained as the minimum schedule window label for proofs.
 */
export const CUE_ARM_EARLY_SEC = 0.06;
/** How far before rem≈3 we may schedule src.start(future) on the audio clock. */
export const CUE_SCHEDULE_AHEAD_SEC = 1.25;
/** Cover 4th peak + short tail (audio time) before allowing the next arm. */
export const CUE_CARRY_UNTIL_SEC = CUE_FOURTH_PEAK_SEC + 0.35;
/** Resume AudioContext this many seconds before the schedule window. */
export const CUE_PREWARM_SEC = SEGMENT_END_CUE_SEC + CUE_SCHEDULE_AHEAD_SEC + 5;

/** Buffer offset for painted remainingSec — peaks on 3 / 2 / 1 / 0. */
export function cueBufferOffset(remainingSec) {
  const rem = Number(remainingSec);
  if (!Number.isFinite(rem)) return 0;
  const wallElapsed = SEGMENT_END_CUE_SEC - rem;
  return Math.max(
    0,
    Math.min(CUE_FOURTH_PEAK_SEC, wallElapsed * CUE_PLAYBACK_RATE)
  );
}

/** @deprecated alias — proof scripts still look for cueAudioTarget. */
export function cueAudioTarget(remainingSec) {
  return cueBufferOffset(remainingSec);
}

/**
 * Ideal audio-clock start for offset-0 so peaks land on painted 3→2→1→0.
 * Positive → schedule ahead; ≤0 → already late (use catch-up offset).
 */
export function cueUntilIdealStart(remainingSec) {
  const rem = Number(remainingSec);
  if (!Number.isFinite(rem)) return 0;
  return rem - SEGMENT_END_CUE_SEC;
}

/**
 * Web Audio: decode once, keep context warm, schedule BufferSource on the
 * audio clock (look-ahead). Tone 1 on painted 3, …, final on switch.
 * Shared by OBS `/clozzz-overlay` and phone `/clozzz-remote` (earpiece).
 *
 * @param {object | null} live
 * @param {number} remainingSec
 */
export function useSegmentEndCue(live, remainingSec) {
  const ctxRef = useRef(null);
  const bufferRef = useRef(null);
  const gainRef = useRef(null);
  const keepAliveRef = useRef(null);
  const sourceRef = useRef(null);
  const armedKeyRef = useRef(null);
  const carryingRef = useRef(false);
  const pausedOffsetRef = useRef(null);
  const startedAtCtxRef = useRef(0);
  const offsetAtStartRef = useRef(0);
  const readyRef = useRef(false);
  const prewarmedKeyRef = useRef(null);
  const remRef = useRef(remainingSec);
  remRef.current = remainingSec;

  useEffect(() => {
    let cancelled = false;
    let unregister = () => {};
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return undefined;

    if (
      typeof document !== "undefined" &&
      !document.querySelector('link[data-clozzz-cue-preload]')
    ) {
      const link = document.createElement("link");
      link.rel = "preload";
      link.as = "audio";
      link.href = SEGMENT_END_CUE_SRC;
      link.type = "audio/wav";
      link.setAttribute("data-clozzz-cue-preload", "1");
      document.head.appendChild(link);
    }

    const ctx = new AC();
    const gain = ctx.createGain();
    gain.gain.value = sliderToCueGain(DEFAULT_CUE_VOLUME);
    gain.connect(ctx.destination);
    ctxRef.current = ctx;
    gainRef.current = gain;
    unregister = registerAudioContext(ctx);

    // Continuous silent graph so OBS CEF does not suspend between segments.
    try {
      const mute = ctx.createGain();
      mute.gain.value = 0;
      mute.connect(ctx.destination);
      if (typeof ctx.createConstantSource === "function") {
        const keep = ctx.createConstantSource();
        keep.offset.value = 0;
        keep.connect(mute);
        keep.start();
        keepAliveRef.current = keep;
      } else {
        const keep = ctx.createOscillator();
        keep.frequency.value = 1;
        keep.connect(mute);
        keep.start();
        keepAliveRef.current = keep;
      }
    } catch {
      keepAliveRef.current = null;
    }

    (async () => {
      try {
        const res = await fetch(SEGMENT_END_CUE_SRC, {
          cache: "force-cache",
          credentials: "same-origin",
        });
        if (!res.ok) throw new Error(`cue fetch ${res.status}`);
        const raw = await res.arrayBuffer();
        if (cancelled) return;
        const buf = await ctx.decodeAudioData(raw.slice(0));
        if (cancelled) return;
        bufferRef.current = buf;
        readyRef.current = true;
        await ctx.resume().catch(() => {});
      } catch {
        readyRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
      readyRef.current = false;
      unregister();
      try {
        sourceRef.current?.stop();
      } catch {
        /* ignore */
      }
      sourceRef.current = null;
      try {
        keepAliveRef.current?.stop();
      } catch {
        /* ignore */
      }
      keepAliveRef.current = null;
      try {
        ctx.close();
      } catch {
        /* ignore */
      }
      ctxRef.current = null;
      bufferRef.current = null;
      gainRef.current = null;
    };
  }, []);

  useEffect(() => {
    const gain = gainRef.current;
    if (!gain) return;
    const muted = Boolean(live?.cueMuted);
    const slider =
      typeof live?.cueVolume === "number"
        ? live.cueVolume
        : DEFAULT_CUE_VOLUME;
    gain.gain.value = muted ? 0 : sliderToCueGain(slider);
  }, [live?.cueVolume, live?.cueMuted]);

  useEffect(() => {
    const ctx = ctxRef.current;
    const buffer = bufferRef.current;
    const gain = gainRef.current;
    if (!ctx || !buffer || !gain || !readyRef.current) return;

    const status = live?.status;
    const muted = Boolean(live?.cueMuted);
    const rem = Number(remainingSec);
    const valid = Number.isFinite(rem);
    const segKey = `${live?.segmentStartedAtMs ?? live?.breakStartedAtMs ?? "x"}:${live?.segmentIndex ?? 0}:${live?.status ?? ""}`;

    const stopSource = () => {
      try {
        sourceRef.current?.stop();
      } catch {
        /* already stopped */
      }
      sourceRef.current = null;
    };

    const stopAll = () => {
      stopSource();
      carryingRef.current = false;
      armedKeyRef.current = null;
      pausedOffsetRef.current = null;
    };

    const playedSec = () =>
      offsetAtStartRef.current +
      Math.max(0, ctx.currentTime - startedAtCtxRef.current);

    const notYetAudible = () =>
      Boolean(sourceRef.current) && ctx.currentTime < startedAtCtxRef.current;

    /** Immediate start at buffer offset (pause-resume / late catch-up). */
    const startFromOffset = (offset) => {
      stopSource();
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(gain);
      const when = ctx.currentTime;
      const off = Math.max(
        0,
        Math.min(Math.max(0, buffer.duration - 0.01), offset)
      );
      src.start(when, off);
      sourceRef.current = src;
      startedAtCtxRef.current = when;
      offsetAtStartRef.current = off;
      carryingRef.current = true;
      pausedOffsetRef.current = null;
      src.onended = () => {
        if (sourceRef.current === src) {
          sourceRef.current = null;
          carryingRef.current = false;
          armedKeyRef.current = null;
        }
      };
    };

    /**
     * Schedule offset-0 at the ideal audio time when still early; otherwise
     * catch up with cueBufferOffset so late rAF never shifts all four peaks.
     */
    const scheduleAligned = (remNow) => {
      stopSource();
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(gain);
      const until = cueUntilIdealStart(remNow);
      let when;
      let off;
      if (until > 0) {
        when = ctx.currentTime + until;
        off = 0;
        src.start(when, 0);
      } else {
        when = ctx.currentTime;
        off = cueBufferOffset(remNow);
        const clamped = Math.max(
          0,
          Math.min(Math.max(0, buffer.duration - 0.01), off)
        );
        off = clamped;
        src.start(when, off);
      }
      sourceRef.current = src;
      startedAtCtxRef.current = when;
      offsetAtStartRef.current = off;
      carryingRef.current = true;
      pausedOffsetRef.current = null;
      src.onended = () => {
        if (sourceRef.current === src) {
          sourceRef.current = null;
          carryingRef.current = false;
          armedKeyRef.current = null;
        }
      };
    };

    // Per-routine timerSoundsEnabled (default on) + remote mute.
    const timerSounds =
      live?.timerSoundsEnabled === undefined
        ? true
        : Boolean(live.timerSoundsEnabled);
    if (muted || !timerSounds) {
      stopAll();
      return;
    }

    if (
      valid &&
      rem <= CUE_PREWARM_SEC &&
      rem > SEGMENT_END_CUE_SEC + CUE_SCHEDULE_AHEAD_SEC &&
      prewarmedKeyRef.current !== segKey
    ) {
      prewarmedKeyRef.current = segKey;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
    }
    if (valid && rem > CUE_PREWARM_SEC) prewarmedKeyRef.current = null;

    if (carryingRef.current) {
      if (!notYetAudible() && playedSec() >= CUE_CARRY_UNTIL_SEC) {
        stopAll();
        return;
      }
      if (status === "idle" || status === "countdown") {
        stopAll();
        return;
      }
      const breakHeld =
        status === "break" && live?.breakStartedAtMs == null;
      if (status === "paused" || breakHeld) {
        if (sourceRef.current) {
          if (notYetAudible()) {
            // Future start not reached — cancel so rem-based re-arm works.
            stopAll();
          } else {
            pausedOffsetRef.current = playedSec();
            stopSource();
          }
        }
        return;
      }
      if (!sourceRef.current && pausedOffsetRef.current != null) {
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        startFromOffset(pausedOffsetRef.current);
      }
      return;
    }

    const breakTicking = status === "break" && live?.breakStartedAtMs != null;
    const breakHeld = status === "break" && live?.breakStartedAtMs == null;
    if (
      status !== "running" &&
      status !== "paused" &&
      !breakTicking &&
      !breakHeld
    ) {
      return;
    }

    // Schedule up to CUE_SCHEDULE_AHEAD_SEC before rem hits ~3 (audio clock).
    const inWindow =
      (status === "running" || breakTicking) &&
      valid &&
      rem <= SEGMENT_END_CUE_SEC + CUE_SCHEDULE_AHEAD_SEC &&
      rem > 0;

    if (!inWindow) return;
    if (armedKeyRef.current === segKey) return;

    armedKeyRef.current = segKey;
    const armWithRem = (remNow) => {
      if (armedKeyRef.current !== segKey) return;
      if (carryingRef.current) return;
      scheduleAligned(remNow);
    };

    // Resume every registered graph (cue + ambient) before arming — remote
    // earpiece often has one context suspended while the other looks fine.
    unlockAllAudio();
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      ctx
        .resume()
        .catch(() => {})
        .finally(() => armWithRem(remRef.current));
    } else {
      armWithRem(rem);
    }
  }, [
    remainingSec,
    live?.status,
    live?.segmentIndex,
    live?.segmentStartedAtMs,
    live?.breakStartedAtMs,
    live?.cueMuted,
    live?.cueVolume,
    live?.timerSoundsEnabled,
  ]);
}
