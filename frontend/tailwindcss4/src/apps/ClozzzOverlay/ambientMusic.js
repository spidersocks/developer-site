/**
 * Clozzz ambient playlist — 16 licensed instrumentals for OBS overlay.
 * Shuffled order; reshuffle when exhausted.
 *
 * Web Audio path: preload+decode ahead (countdown/idle), schedule BufferSource
 * on AudioContext.currentTime (same spirit as Mixkit cue look-ahead) so the
 * first audible frame lands on countdown end — not after HTMLAudio play()/decode
 * lag. Context stays warm via silent keep-alive.
 *
 * Audible from countdown end/skip onward (logo-only wait + exercises + breaks).
 * Not during the ticking countdown itself. musicScope API field is unused.
 */

import {
  MUSIC_SCOPE_ROUTINE,
  MUSIC_SCOPE_SESSION,
  normalizeMusicScope,
} from "./routines.js";
import { registerAudioContext } from "./audioUnlock.js";

/** @deprecated Scope UI removed; playback always uses countdown-end start. */
export { MUSIC_SCOPE_ROUTINE, MUSIC_SCOPE_SESSION, normalizeMusicScope };

export const AMBIENT_TRACKS = [
  "/clozzz/music/aves-better.mp3",
  "/clozzz/music/aves-extra-sauce.mp3",
  "/clozzz/music/curtis-cole-chillax.mp3",
  "/clozzz/music/elifas-sonaru-calm-breeze.mp3",
  "/clozzz/music/frozenjazz-mellow-sofa.mp3",
  "/clozzz/music/keston-wright-summertime.mp3",
  "/clozzz/music/kitrano-grateful.mp3",
  "/clozzz/music/lalinea-aperitif.mp3",
  "/clozzz/music/less-gravity-cloud-adventure.mp3",
  "/clozzz/music/mansij-eternal-sleep.mp3",
  "/clozzz/music/meod-soft-sand.mp3",
  "/clozzz/music/steven-beddall-heavenly-mellow.mp3",
  "/clozzz/music/warmkeys-looseleaf.mp3",
  "/clozzz/music/warmkeys-penance.mp3",
  "/clozzz/music/wav-two-fleeting-colors.mp3",
  "/clozzz/music/wav-two-ocean-hued.mp3",
];

/**
 * Default remote slider position (0–1).
 * Calibrated so 65% (mid/high slider) maps to linear gain ~0.13 — the ideal
 * stream loudness measured on SEAN's first stream.
 */
export const DEFAULT_CUE_VOLUME = 0.65;
/**
 * Gain ceiling at slider = 100% (~−6.6 dB below full scale).
 * Keeps max output loud (+11.2 dB above ideal stream) without clipping ears.
 */
export const CUE_GAIN_CEILING = 0.47;
/**
 * Perceptual dB slope: 3.2 dB per 10% slider step across 10–100% (28.8 dB span).
 * Below 10%, tapers linearly to true silence (0) at 0%.
 */
export const CUE_DB_PER_UNIT = 32;

/**
 * Map remote volume slider (0–1) to Web Audio linear gain for timer beeps.
 * Exponential dB-linear curve across 10–100% so every 10% step feels evenly
 * spaced (~3.2 dB), with 65% landing at ~0.130 linear gain.
 *
 * @param {number | null | undefined} slider
 * @returns {number}
 */
export function sliderToCueGain(slider) {
  const raw = Number(slider);
  const s = Number.isFinite(raw)
    ? Math.max(0, Math.min(1, raw))
    : DEFAULT_CUE_VOLUME;
  if (s <= 0) return 0;
  if (s < 0.1) {
    const atTen = CUE_GAIN_CEILING * Math.pow(10, -(CUE_DB_PER_UNIT * 0.9) / 20);
    return atTen * (s / 0.1);
  }
  return CUE_GAIN_CEILING * Math.pow(10, -(CUE_DB_PER_UNIT * (1 - s)) / 20);
}

/**
 * Music peak as a fraction of calibrated timer (cue) gain.
 * Beeps stay at full calibrated cue gain; music stays ~15% of timer peak.
 */
export const MUSIC_TO_TIMER_RATIO = 0.15;
/** @deprecated Use MUSIC_TO_TIMER_RATIO — kept for older call sites. */
export const MUSIC_BASE_GAIN = MUSIC_TO_TIMER_RATIO;

/**
 * Map remote volume slider (0–1) to Web Audio linear gain for ambient music.
 * @param {number | null | undefined} slider
 * @returns {number}
 */
export function sliderToMusicGain(slider) {
  return sliderToCueGain(slider) * MUSIC_TO_TIMER_RATIO;
}
/** Brief duck while Mixkit timer cue peaks (so beeps stay clear). */
export const MUSIC_CUE_DUCK = 0.45;
/**
 * How far before countdown→logo-wait we may schedule music start on the audio
 * clock (routine scope). Matches cue look-ahead spirit.
 */
export const MUSIC_SCHEDULE_AHEAD_SEC = 1.25;
/** Near-gapless handoff lead when scheduling the next BufferSource. */
const HANDOFF_LEAD_SEC = 0.04;

/**
 * Whether ambient music should be audible for this live status.
 * Fixed countdown-end start: logo wait + exercises + breaks (not ticking
 * countdown, not stream_ended).
 *
 * Post-countdown logo-only (waiting for Start) is status "idle" with
 * introConsumed=true.
 *
 * @param {string | undefined} status
 * @param {{ introConsumed?: boolean }} [opts]
 */
export function musicWantedForStatus(status, opts = {}) {
  const s = String(status || "");
  // Countdown end/skip → idle + introConsumed (logo-only until Start).
  const postCountdownWait = s === "idle" && Boolean(opts.introConsumed);
  return (
    postCountdownWait ||
    s === "running" ||
    s === "paused" ||
    s === "break"
  );
}

/** Fisher–Yates shuffle into a new array. */
export function shuffleTracks(list = AMBIENT_TRACKS) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/**
 * Web Audio playlist controller. Call warm() during countdown/idle; schedule
 * start on the audio clock aligned to the phase transition; setVolume to
 * timerVolume * MUSIC_TO_TIMER_RATIO; setDuck under the cue window.
 */
export function createAmbientPlaylist({ tracks = AMBIENT_TRACKS } = {}) {
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} */
  let gain = null;
  /** @type {AudioNode | null} */
  let keepAlive = null;
  /** @type {Map<string, AudioBuffer | Promise<AudioBuffer>>} */
  const cache = new Map();

  let playlist = shuffleTracks(tracks);
  let index = 0;
  /** @type {AudioBufferSourceNode | null} */
  let source = null;
  /** @type {AudioBufferSourceNode | null} */
  let pendingSource = null;
  /** @type {AudioBuffer | null} */
  let currentBuf = null;
  let wanted = false;
  let volume = sliderToMusicGain(DEFAULT_CUE_VOLUME);
  let duck = 1;
  let playing = false;
  /** Transport paused (legacy API) — keep playlist + buffer offset.
   * Live Pause no longer uses this for ambient (music keeps playing). */
  let transportPaused = false;
  /** Seconds into currentBuf when transport paused. */
  let pausedOffset = 0;
  /** Buffer offset used at the last src.start(when, offset). */
  let offsetAtStart = 0;
  /** Ctx time when the current (or armed) source should begin. */
  let startAtCtx = 0;
  /** Ctx time when the current buffer ends (for handoff). */
  let endAtCtx = 0;
  let disposed = false;
  let warmPromise = null;
  /** Generation token so stale decode/start callbacks no-op. */
  let gen = 0;
  /** @type {(() => void) | null} */
  let unregisterCtx = null;

  const ensureGraph = () => {
    if (disposed) return null;
    if (ctx && gain) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(1, volume * duck));
    gain.connect(ctx.destination);
    unregisterCtx = registerAudioContext(ctx);

    // Silent keep-alive so OBS CEF does not suspend between starts.
    try {
      const mute = ctx.createGain();
      mute.gain.value = 0;
      mute.connect(ctx.destination);
      if (typeof ctx.createConstantSource === "function") {
        const keep = ctx.createConstantSource();
        keep.offset.value = 0;
        keep.connect(mute);
        keep.start();
        keepAlive = keep;
      } else {
        const keep = ctx.createOscillator();
        keep.frequency.value = 1;
        keep.connect(mute);
        keep.start();
        keepAlive = keep;
      }
    } catch {
      keepAlive = null;
    }
    return ctx;
  };

  const applyGain = () => {
    if (!gain) return;
    gain.gain.value = Math.max(0, Math.min(1, volume * duck));
  };

  const stopNode = (node) => {
    if (!node) return;
    try {
      node.onended = null;
      node.stop();
    } catch {
      /* already stopped */
    }
    try {
      node.disconnect();
    } catch {
      /* ignore */
    }
  };

  const stopAll = () => {
    gen += 1;
    stopNode(source);
    stopNode(pendingSource);
    source = null;
    pendingSource = null;
    playing = false;
    startAtCtx = 0;
    endAtCtx = 0;
    offsetAtStart = 0;
    // Full stop (not transport pause): drop resume offset.
    transportPaused = false;
    pausedOffset = 0;
    currentBuf = null;
  };

  /** Elapsed seconds into the current buffer (audio clock). */
  const playedSec = () => {
    if (!ctx) return pausedOffset;
    if (!source) return pausedOffset;
    if (ctx.currentTime < startAtCtx) return offsetAtStart;
    return offsetAtStart + Math.max(0, ctx.currentTime - startAtCtx);
  };

  const reshuffleIfNeeded = () => {
    if (index + 1 >= playlist.length) {
      const last = playlist[playlist.length - 1];
      let next = shuffleTracks(tracks);
      if (next.length > 1 && next[0] === last) {
        const swap = next[1];
        next[1] = next[0];
        next[0] = swap;
      }
      playlist = next;
      index = -1;
    }
  };

  /**
   * @param {string} url
   * @returns {Promise<AudioBuffer | null>}
   */
  const decode = (url) => {
    if (disposed) return Promise.resolve(null);
    const hit = cache.get(url);
    if (hit instanceof AudioBuffer) return Promise.resolve(hit);
    if (hit && typeof hit.then === "function") return hit;

    const audio = ensureGraph();
    if (!audio) return Promise.resolve(null);

    const p = (async () => {
      const res = await fetch(url, {
        cache: "force-cache",
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(`music fetch ${res.status}`);
      const raw = await res.arrayBuffer();
      if (disposed) throw new Error("disposed");
      const buf = await audio.decodeAudioData(raw.slice(0));
      cache.set(url, buf);
      return buf;
    })().catch((err) => {
      cache.delete(url);
      throw err;
    });

    cache.set(url, p);
    return p;
  };

  const prefetchNext = () => {
    if (disposed || playlist.length < 2) return;
    const nextIdx = (index + 1) % playlist.length;
    decode(playlist[nextIdx]).catch(() => {});
  };

  /**
   * Schedule the following track to start just before current ends.
   * @param {number} myGen
   */
  const armHandoff = (myGen) => {
    if (
      disposed ||
      myGen !== gen ||
      !wanted ||
      transportPaused ||
      !ctx ||
      !gain
    ) {
      return;
    }
    reshuffleIfNeeded();
    const nextIdx = (index + 1) % playlist.length;
    const nextUrl = playlist[nextIdx];
    const when = Math.max(ctx.currentTime, endAtCtx - HANDOFF_LEAD_SEC);

    decode(nextUrl)
      .then((buf) => {
        if (!buf || disposed || myGen !== gen || !wanted || !ctx || !gain) return;
        // Only one pending handoff at a time.
        stopNode(pendingSource);
        pendingSource = null;

        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(gain);
        const startAt = Math.max(ctx.currentTime, when);
        src.start(startAt);
        pendingSource = src;

        src.onended = () => {
          if (pendingSource === src) pendingSource = null;
        };

        // Promote at start time via a short timer aligned to audio clock.
        const promoteDelayMs = Math.max(0, (startAt - ctx.currentTime) * 1000 - 5);
        window.setTimeout(() => {
          if (disposed || myGen !== gen || !wanted || transportPaused) return;
          if (pendingSource !== src) return;
          stopNode(source);
          source = src;
          pendingSource = null;
          index = nextIdx;
          currentBuf = buf;
          offsetAtStart = 0;
          startAtCtx = startAt;
          endAtCtx = startAt + buf.duration;
          playing = true;
          prefetchNext();
          armHandoff(myGen);
        }, promoteDelayMs);
      })
      .catch(() => {
        /* ended handler will advance as fallback */
      });
  };

  /**
   * @param {AudioBuffer} buf
   * @param {number} whenCtx
   * @param {number} myGen
   * @param {number} [offsetSec]
   */
  const startBuffer = (buf, whenCtx, myGen, offsetSec = 0) => {
    if (
      disposed ||
      myGen !== gen ||
      !wanted ||
      transportPaused ||
      !ctx ||
      !gain
    ) {
      return;
    }
    stopNode(source);
    stopNode(pendingSource);
    source = null;
    pendingSource = null;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);

    let when = Number(whenCtx);
    if (!Number.isFinite(when) || when < ctx.currentTime) {
      when = ctx.currentTime;
    }
    const off = Math.max(
      0,
      Math.min(Math.max(0, buf.duration - 0.01), Number(offsetSec) || 0)
    );
    src.start(when, off);
    source = src;
    currentBuf = buf;
    playing = true;
    transportPaused = false;
    pausedOffset = 0;
    offsetAtStart = off;
    startAtCtx = when;
    endAtCtx = when + (buf.duration - off);

    src.onended = () => {
      if (source !== src) return;
      source = null;
      if (!wanted || disposed || transportPaused) {
        playing = false;
        return;
      }
      // Fallback advance if handoff did not promote.
      if (!pendingSource) {
        reshuffleIfNeeded();
        index = (index + 1) % playlist.length;
        const url = playlist[index];
        const g = gen;
        decode(url)
          .then((nextBuf) => {
            if (nextBuf) startBuffer(nextBuf, ctx.currentTime, g, 0);
          })
          .catch(() => {
            playing = false;
          });
      }
    };

    prefetchNext();
    armHandoff(myGen);
  };

  /**
   * Begin (or re-arm) playback at an AudioContext time.
   * @param {number} [atCtxTime]
   * @param {number} [offsetSec]
   */
  const scheduleStart = (atCtxTime, offsetSec = 0) => {
    if (disposed) return;
    const audio = ensureGraph();
    if (!audio || !gain) return;
    wanted = true;
    transportPaused = false;

    // Already audible — leave it alone.
    if (
      playing &&
      source &&
      audio.currentTime >= startAtCtx - 0.001 &&
      !(Number(offsetSec) > 0)
    ) {
      return;
    }

    // Future-armed for roughly the same instant — keep it.
    if (
      playing &&
      source &&
      startAtCtx > audio.currentTime &&
      Number.isFinite(atCtxTime) &&
      Math.abs(startAtCtx - atCtxTime) < 0.05
    ) {
      return;
    }

    // Future-armed but caller wants "now" (skip countdown) — cancel & restart.
    if (playing && source && startAtCtx > audio.currentTime + 0.02) {
      const wantNow =
        !Number.isFinite(atCtxTime) || atCtxTime <= audio.currentTime + 0.02;
      if (wantNow) {
        stopAll();
        wanted = true;
      }
    }

    const myGen = (gen += 1);
    const when =
      Number.isFinite(atCtxTime) && atCtxTime > audio.currentTime
        ? atCtxTime
        : audio.currentTime;

    if (audio.state === "suspended") {
      audio.resume().catch(() => {});
    }

    const url = playlist[Math.max(0, index)];
    decode(url)
      .then((buf) => {
        if (!buf || disposed || myGen !== gen || !wanted || transportPaused) {
          return;
        }
        startBuffer(buf, when, myGen, offsetSec);
      })
      .catch(() => {
        /* tick/warm will retry */
      });
  };

  /**
   * Instant transport pause — stop sources, keep playlist + buffer offset.
   * Used for live status paused / break-held.
   */
  const pauseTransport = () => {
    if (disposed || transportPaused) return;
    const audio = ensureGraph();
    // Future-armed (countdown look-ahead): cancel without inventing an offset.
    if (source && audio && startAtCtx > audio.currentTime + 0.01) {
      gen += 1;
      stopNode(source);
      stopNode(pendingSource);
      source = null;
      pendingSource = null;
      playing = false;
      pausedOffset = 0;
      offsetAtStart = 0;
      startAtCtx = 0;
      endAtCtx = 0;
      transportPaused = true;
      return;
    }
    const off = playedSec();
    const dur = currentBuf?.duration;
    pausedOffset =
      Number.isFinite(dur) && dur > 0
        ? Math.max(0, Math.min(dur - 0.01, off))
        : Math.max(0, off);
    gen += 1;
    stopNode(source);
    stopNode(pendingSource);
    source = null;
    pendingSource = null;
    playing = false;
    startAtCtx = 0;
    endAtCtx = 0;
    transportPaused = true;
  };

  /** Resume from pauseTransport offset (or start if never played). */
  const resumeTransport = () => {
    if (disposed || !wanted) return;
    const wasPaused = transportPaused;
    const off = wasPaused ? pausedOffset : 0;
    transportPaused = false;
    const audio = ensureGraph();
    if (!audio) return;
    if (audio.state === "suspended") audio.resume().catch(() => {});

    if (playing && source) return;

    if (currentBuf && wasPaused) {
      const myGen = (gen += 1);
      startBuffer(currentBuf, audio.currentTime, myGen, off);
      return;
    }
    scheduleStart(audio.currentTime, wasPaused ? off : 0);
  };

  return {
    /**
     * Preload+decode the current (and next) track; resume AudioContext.
     * Safe to call repeatedly during countdown/idle.
     * @returns {Promise<void>}
     */
    warm() {
      if (disposed) return Promise.resolve();
      const audio = ensureGraph();
      if (!audio) return Promise.resolve();
      if (!warmPromise) {
        warmPromise = (async () => {
          await audio.resume().catch(() => {});
          if (playlist.length === 0) {
            playlist = shuffleTracks(tracks);
            index = 0;
          }
          await decode(playlist[Math.max(0, index)]).catch(() => null);
          prefetchNext();
        })().finally(() => {
          warmPromise = null;
        });
      }
      return warmPromise;
    },

    /** AudioContext.currentTime (0 if graph not ready). */
    currentTime() {
      return ctx && !disposed ? ctx.currentTime : 0;
    },

    /**
     * Schedule first audible frame at an audio-clock time.
     * @param {number} [atCtxTime]
     */
    scheduleStart(atCtxTime) {
      if (transportPaused) return;
      scheduleStart(atCtxTime);
    },

    setActive(nextWanted) {
      if (disposed) return;
      const on = Boolean(nextWanted);
      if (!on) {
        wanted = false;
        stopAll();
        return;
      }
      wanted = true;
      if (transportPaused) {
        // Stay armed but silent until resumeTransport / explicit unpause.
        return;
      }
      if (!playing || !source) {
        if (!playing && !currentBuf) {
          // Fresh start: reshuffle only when fully stopped.
          playlist = shuffleTracks(tracks);
          index = 0;
        }
        scheduleStart(ensureGraph()?.currentTime);
        return;
      }
      // Playing but context suspended — nudge.
      if (ctx?.state === "suspended") ctx.resume().catch(() => {});
    },

    /**
     * Instant mute of playback for live pause / break-held.
     * Preserves track + offset for resumeTransport().
     */
    pause() {
      pauseTransport();
    },

    /** Continue after pause() from the same buffer offset. */
    resumeTransport() {
      resumeTransport();
    },

    /** @returns {boolean} */
    isTransportPaused() {
      return transportPaused;
    },

    setVolume(next) {
      const n = Number(next);
      volume = Number.isFinite(n)
        ? Math.max(0, Math.min(1, n))
        : sliderToMusicGain(DEFAULT_CUE_VOLUME);
      ensureGraph();
      applyGain();
    },

    setDuck(factor) {
      const n = Number(factor);
      duck = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
      applyGain();
    },

    /** Keep graph alive / retry after autoplay policy (no-op while paused). */
    resume() {
      if (disposed || !wanted || transportPaused) return;
      const audio = ensureGraph();
      if (!audio) return;
      if (audio.state === "suspended") audio.resume().catch(() => {});
      if (!playing || !source) scheduleStart(audio.currentTime);
    },

    dispose() {
      disposed = true;
      wanted = false;
      stopAll();
      try {
        unregisterCtx?.();
      } catch {
        /* ignore */
      }
      unregisterCtx = null;
      try {
        keepAlive?.stop();
      } catch {
        /* ignore */
      }
      keepAlive = null;
      try {
        ctx?.close();
      } catch {
        /* ignore */
      }
      ctx = null;
      gain = null;
      cache.clear();
    },
  };
}
