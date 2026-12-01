import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FALLBACK_CATALOG,
  findSessionIn,
  formatDuration,
  normalizeCatalog,
  normalizeMusicScope,
  sessionTotalSec,
} from "./routines.js";
import {
  createAmbientPlaylist,
  MUSIC_CUE_DUCK,
  MUSIC_SCHEDULE_AHEAD_SEC,
  MUSIC_SCOPE_ROUTINE,
  MUSIC_TO_TIMER_RATIO,
  musicWantedForStatus,
} from "./ambientMusic.js";
import {
  ensureLiveToken,
  fetchCatalog,
  fetchLive,
  fetchStudioDisplay,
  rememberLiveToken,
} from "./api.js";
import Editor from "./Editor.jsx";
import Remote, {
  canonicalizeRemoteUrl,
  clearLastRoutineId,
  readLastRoutineId,
  rememberLastRoutineId,
  resolveChannelId,
} from "./Remote.jsx";
import ModeChooser from "./ModeChooser.jsx";
import { applyClozzzPwa, detectClozzzPwaSurface } from "./pwa.js";
import "./overlay.css";

const LIVE_POLL_MS = 400;
const OPEN_DISPLAY = "/clozzz-overlay";
const REMOTE_HOME = "/clozzz-remote";
const ROUTINES_HOME = "/clozzz-routines";

function formatClock(totalSec) {
  const sec = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Padded MM:SS for full-screen countdown stages (TimerHub-style). */
function formatClockPad(totalSec) {
  const sec = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Stamp a live snapshot with the client receive time so remaining time can
 * advance smoothly between polls (serverNowMs alone freezes the clock).
 */
function stampLive(snap) {
  if (!snap || typeof snap !== "object") return snap;
  return { ...snap, _receivedAtMs: Date.now() };
}

function normalizePath(location = window.location) {
  return location.pathname.replace(/\/+$/, "") || "/";
}

/** Password-gated routine library + editor. */
export function isRoutinesSurface(location = window.location) {
  const path = normalizePath(location);
  return path === ROUTINES_HOME || path.startsWith(`${ROUTINES_HOME}/`);
}

/** Password-gated control surface (remote / mode). */
export function isRemoteSurface(location = window.location) {
  const path = normalizePath(location);
  return (
    path === REMOTE_HOME ||
    path.startsWith(`${REMOTE_HOME}/`) ||
    // Legacy per-routine remote under overlay → still treat as remote surface.
    /\/clozzz-overlay(?:\.html)?\/[^/]+\/remote$/i.test(path)
  );
}

/** Open dumb OBS display (no editor/remote chrome). */
export function isOpenDisplayPath(location = window.location) {
  const path = normalizePath(location);
  if (isRemoteSurface(location) || isRoutinesSurface(location)) return false;
  return (
    path === OPEN_DISPLAY ||
    path === `${OPEN_DISPLAY}.html` ||
    path.startsWith(`${OPEN_DISPLAY}/`) ||
    path.startsWith(`${OPEN_DISPLAY}.html/`)
  );
}

export function isEditorPath(location = window.location) {
  const path = normalizePath(location);
  return (
    /\/clozzz-routines\/edit$/i.test(path) ||
    /\/clozzz-remote\/edit$/i.test(path) ||
    /\/clozzz-overlay(?:\.html)?\/edit$/i.test(path)
  );
}

export function isModePath(location = window.location) {
  const path = normalizePath(location);
  return (
    /\/clozzz-remote\/mode$/i.test(path) ||
    /\/clozzz-overlay(?:\.html)?\/mode$/i.test(path)
  );
}

/** Bare `/clozzz-remote` — single control surface (channel from memory/state). */
export function isBareRemotePath(location = window.location) {
  return normalizePath(location) === REMOTE_HOME;
}

/** Decode a single path segment. */
function decodeSeg(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Deep-link / legacy routine id only — product URL is bare `/clozzz-remote`.
 * From `?session=`, `/clozzz-remote/<id>`, or legacy `/clozzz-overlay/<id>/remote`.
 */
export function readSessionKey(location = window.location) {
  const fromQuery = new URLSearchParams(location.search).get("session");
  if (fromQuery && fromQuery.trim()) return fromQuery.trim();

  const path = normalizePath(location);

  const legacyRemote = path.match(
    /\/clozzz-overlay(?:\.html)?\/([^/]+)\/remote$/i
  );
  if (legacyRemote?.[1]) return decodeSeg(legacyRemote[1]);

  const remote = path.match(/^\/clozzz-remote\/([^/]+)(?:\/remote)?$/i);
  if (remote?.[1]) {
    const key = decodeSeg(remote[1]);
    const lower = key.toLowerCase();
    if (lower === "edit" || lower === "mode") return null;
    return key;
  }

  return null;
}

/** True when path is a per-id remote deep link that should fold into bare remote. */
export function isRemoteDeepLink(location = window.location) {
  return Boolean(readSessionKey(location)) && !isBareRemotePath(location);
}

function useStageClass(mode) {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove(
      "clozzz-stage-dark",
      "clozzz-stage-preview",
      "clozzz-stage-editor",
      "clozzz-stage-remote"
    );
    if (mode === "dark") root.classList.add("clozzz-stage-dark");
    if (mode === "preview") root.classList.add("clozzz-stage-preview");
    if (mode === "editor") root.classList.add("clozzz-stage-editor");
    if (mode === "remote") root.classList.add("clozzz-stage-remote");
    return () => {
      root.classList.remove(
        "clozzz-stage-dark",
        "clozzz-stage-preview",
        "clozzz-stage-editor",
        "clozzz-stage-remote"
      );
    };
  }, [mode]);
}

function wantsPreview(location = window.location) {
  return new URLSearchParams(location.search).get("preview") === "1";
}

/** Timer urgency band from remaining fraction of the segment. */
function timerBand(progress, remainingSec, done) {
  if (done) return "done";
  if (remainingSec <= 5) return "critical";
  if (remainingSec <= 10 || progress <= 0.18) return "warn";
  if (progress <= 0.4) return "late";
  return "calm";
}

function BrandLockup({ backed = false, quiet = false, iconOnly = false }) {
  return (
    <div
      className={`clozzz-brand${backed ? " clozzz-brand--backed" : ""}${quiet ? " clozzz-brand--quiet" : ""}${iconOnly ? " clozzz-brand--icon-only" : ""}`}
      aria-label={iconOnly ? "Clozzz Sleep" : undefined}
    >
      <span className="clozzz-brand__mark" aria-hidden="true">
        <img
          className="clozzz-brand__logo"
          src="/clozzz/clozzz-logo.png"
          alt=""
          width="40"
          height="40"
          decoding="async"
        />
      </span>
      {iconOnly ? null : (
        <span className="clozzz-brand__text">
          <span className="clozzz-brand__name">Clozzz Sleep</span>
        </span>
      )}
    </div>
  );
}

/** Soft opacity crossfade for exercise name (no flash / translate pulse). */
function CrossfadeTitle({ text }) {
  const [shown, setShown] = useState(text);
  const [outgoing, setOutgoing] = useState(null);

  useEffect(() => {
    if (text === shown) return undefined;
    setOutgoing(shown);
    setShown(text);
    const t = window.setTimeout(() => setOutgoing(null), 420);
    return () => window.clearTimeout(t);
  }, [text, shown]);

  return (
    <span className="clozzz-crossfade">
      {outgoing != null ? (
        <span
          className="clozzz-current clozzz-crossfade__layer is-out"
          aria-hidden="true"
        >
          {outgoing}
        </span>
      ) : null}
      <h1 className="clozzz-current clozzz-crossfade__layer is-in">{shown}</h1>
    </span>
  );
}

function SessionNotFound({ keyTried }) {
  useStageClass("editor");
  return (
    <div className="clozzz-editor">
      <div className="clozzz-editor__shell">
        <BrandLockup />
        <p style={{ marginTop: "1rem" }}>
          Unknown session “{keyTried}”.{" "}
          <a href={ROUTINES_HOME}>Back to routines</a>
        </p>
      </div>
    </div>
  );
}

/** Elegant idle when no channel is selected yet. */
function WaitingChannel() {
  useStageClass("dark");
  return (
    <div className="clozzz-overlay clozzz-overlay--live clozzz-overlay--waiting" aria-live="polite">
      <header className="clozzz-corner clozzz-corner--tl">
        <BrandLockup backed />
      </header>
      <div className="clozzz-waiting">
        <p className="clozzz-waiting__label">Waiting for channel</p>
        <p className="clozzz-waiting__hint">
          Select a routine on the remote — this display follows.
        </p>
      </div>
    </div>
  );
}

/**
 * Client-side advance past a finished exercise/break so the painted clock
 * never flashes 0:00 while waiting on the next live poll (~400ms).
 * Mirrors unified_backend live._advance_if_needed / break insert rules.
 */
function projectLiveClock(live, serverNow) {
  const segments = Array.isArray(live.segments) ? live.segments : [];
  const breaksOn = Boolean(live.breaksEnabled);
  let breakMs = Number(live.breakSec ?? live.breakDurationSec ?? 10) * 1000;
  if (!Number.isFinite(breakMs) || breakMs < 1000) breakMs = 10_000;

  let idx = Number(live.segmentIndex) || 0;
  let phase = "exercise"; // exercise | break
  let started =
    live.status === "break" && live.breakStartedAtMs != null
      ? Number(live.breakStartedAtMs)
      : Number(live.segmentStartedAtMs);

  if (live.status === "break") {
    phase = "break";
    if (live.breakStartedAtMs == null) {
      const durationMs =
        Number(live.breakDurationSec || live.breakSec || 10) * 1000;
      const rem =
        typeof live.breakPausedRemainingMs === "number"
          ? live.breakPausedRemainingMs
          : durationMs;
      return {
        remainingMs: Math.max(0, rem),
        durationMs,
        segmentIndex: idx,
        onBreak: true,
        paused: true,
        done: false,
        armed: false,
      };
    }
  }

  // Safety bound — multi-segment overflow catch-up.
  for (let step = 0; step < segments.length * 2 + 4; step += 1) {
    if (idx < 0 || idx >= segments.length) {
      return {
        remainingMs: 0,
        durationMs: 0,
        segmentIndex: Math.max(0, segments.length - 1),
        onBreak: false,
        done: true,
        armed: false,
      };
    }

    const durationMs =
      phase === "break"
        ? breakMs
        : Math.max(1000, Number(segments[idx]?.durationSec || 0) * 1000);
    const endAt = started + durationMs;
    if (serverNow < endAt) {
      return {
        remainingMs: endAt - serverNow,
        durationMs,
        segmentIndex: idx,
        onBreak: phase === "break",
        paused: false,
        done: false,
        armed: false,
        currentLabel: segments[idx]?.label || "",
      };
    }

    const overflow = serverNow - endAt;

    if (phase === "break") {
      // Break finished → start the exercise already pointed at by idx.
      phase = "exercise";
      started = endAt;
      continue;
    }

    // Exercise finished.
    if (idx + 1 >= segments.length) {
      return {
        remainingMs: 0,
        durationMs,
        segmentIndex: idx,
        onBreak: false,
        done: true,
        armed: false,
      };
    }

    const nextIdx = idx + 1;
    if (breaksOn) {
      idx = nextIdx;
      if (overflow < breakMs) {
        phase = "break";
        started = endAt;
      } else {
        // Entire break already elapsed — open the next exercise with leftover.
        phase = "exercise";
        started = endAt + breakMs;
      }
      continue;
    }

    idx = nextIdx;
    phase = "exercise";
    started = endAt;
    continue;
  }

  return {
    remainingMs: 0,
    durationMs: 0,
    segmentIndex: idx,
    onBreak: false,
    done: true,
    armed: false,
  };
}

/**
 * Derive remaining ms from a server LiveRun snapshot + local clock.
 * Skew is fixed at poll receive time (`_receivedAtMs`); wall clock then
 * advances smoothly via rAF without waiting on the next poll.
 *
 * @param {object | null} live
 * @param {number} [nowMs]
 * @param {{ introCountdownEnabled?: boolean, introCountdownSec?: number } | null} [sessionHints]
 *        Catalog routine flags — used before the first poll and to bridge
 *        stale in-memory live runs that lag an editor toggle.
 */
export function remainingFromLive(
  live,
  nowMs = Date.now(),
  sessionHints = null
) {
  const hintIntro = Boolean(sessionHints?.introCountdownEnabled);
  const hintIntroSec =
    sessionHints?.introCountdownSec ||
    sessionHints?.countdownDurationSec ||
    1800;

  if (!live) {
    if (hintIntro) {
      const introMs = hintIntroSec * 1000;
      return {
        remainingMs: introMs,
        done: false,
        armed: false,
        countdown: true,
        countdownHeld: true,
        durationMs: introMs,
      };
    }
    return { remainingMs: 0, done: false, armed: true };
  }
  const status = live.status;
  const receivedAt =
    typeof live._receivedAtMs === "number" ? live._receivedAtMs : nowMs;
  const skew =
    typeof live.serverNowMs === "number" ? receivedAt - live.serverNowMs : 0;
  const serverNow = nowMs - skew;

  if (status === "countdown") {
    const durationMs = (live.countdownDurationSec || 180) * 1000;
    if (live.countdownStartedAtMs != null) {
      const elapsed = serverNow - live.countdownStartedAtMs;
      return {
        remainingMs: Math.max(0, durationMs - elapsed),
        done: false,
        armed: false,
        countdown: true,
        durationMs,
      };
    }
    return {
      remainingMs: durationMs,
      done: false,
      armed: false,
      countdown: true,
      durationMs,
    };
  }

  if (status === "stream_ended") {
    /* Soft cap ~1h for auto-finish; UI counts up until then / remote skip. */
    const durationMs =
      (live.streamEndedDurationSec || live.streamEndedSec || 3600) * 1000;
    if (live.streamEndedStartedAtMs != null) {
      const elapsed = Math.max(0, serverNow - live.streamEndedStartedAtMs);
      return {
        remainingMs: Math.max(0, durationMs - elapsed),
        /* Count-up display: elapsed since stream ended (not remaining). */
        elapsedMs: elapsed,
        done: false,
        armed: false,
        streamEnded: true,
        durationMs,
      };
    }
    return {
      remainingMs: durationMs,
      elapsedMs: 0,
      done: false,
      armed: false,
      streamEnded: true,
      durationMs,
    };
  }

  // Running / break: project past expiry so we never paint 0:00 mid-routine.
  if (
    (status === "running" && live.segmentStartedAtMs != null) ||
    status === "break"
  ) {
    return projectLiveClock(live, serverNow);
  }

  const durationMs = (live.segmentDurationSec || 0) * 1000;

  if (status === "done") {
    return { remainingMs: 0, done: true, armed: false };
  }
  if (status === "idle" || status === "paused") {
    // Pre-stream intro armed but not started: hold frozen countdown at max.
    // OR catalog hint when live snapshot still has a stale false flag.
    const introEnabled =
      Boolean(live.introCountdownEnabled) ||
      (status === "idle" && !live.introConsumed && hintIntro);
    if (status === "idle" && introEnabled && !live.introConsumed) {
      const introMs =
        (live.countdownDurationSec ||
          live.introCountdownSec ||
          hintIntroSec ||
          1800) * 1000;
      return {
        remainingMs: introMs,
        done: false,
        armed: false,
        countdown: true,
        countdownHeld: true,
        durationMs: introMs,
      };
    }
    const rem =
      typeof live.pausedRemainingMs === "number"
        ? live.pausedRemainingMs
        : durationMs;
    return {
      remainingMs: Math.max(0, rem),
      done: false,
      armed: status === "idle",
      paused: status === "paused",
      segmentIndex: live.segmentIndex,
    };
  }
  return { remainingMs: durationMs, done: false, armed: true };
}

/**
 * Progressive bg: gradient → frozen still (idle / held) → looping video once
 * countdown ticks. Idle keeps still only and preloads the first video chunk
 * so Start can crossfade without looping bg1 while waiting.
 */
function CountdownBackdrop({ playVideo = true }) {
  const videoRef = useRef(null);
  const [stillReady, setStillReady] = useState(false);
  const [videoReady, setVideoReady] = useState(false);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (playVideo) {
      const p = v.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      v.pause();
      try {
        if (v.currentTime > 0.05) v.currentTime = 0;
      } catch {
        /* seek before metadata */
      }
    }
  }, [playVideo]);

  const showVideo = playVideo && videoReady;

  return (
    <>
      <div className="clozzz-countdown__gradient" aria-hidden="true" />
      <img
        className={`clozzz-countdown__still${stillReady ? " is-ready" : ""}`}
        src="/clozzz/bg1.webp"
        alt=""
        decoding="async"
        fetchPriority="high"
        onLoad={() => setStillReady(true)}
      />
      <video
        ref={videoRef}
        className={`clozzz-countdown__bg${showVideo ? " is-ready" : ""}`}
        src="/clozzz/bg1.mp4"
        muted
        loop
        playsInline
        preload="auto"
        autoPlay={playVideo}
        onLoadedData={() => setVideoReady(true)}
        onCanPlay={() => setVideoReady(true)}
        onPlaying={() => setVideoReady(true)}
      />
    </>
  );
}

/** Premium SVG ring — 12 o'clock origin, elapsed gold fill grows clockwise. */
function TimerProgressRing({ progress, className = "clozzz-timer-ring" }) {
  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  /* Inset so round caps clear the viewBox; Calm/Fitness-style thin stroke. */
  const r = 17.1;
  return (
    <svg
      className={className}
      viewBox="0 0 40 40"
      aria-hidden="true"
      focusable="false"
    >
      <circle className="clozzz-timer-ring__track" cx="20" cy="20" r={r} />
      <circle
        className="clozzz-timer-ring__sweep"
        cx="20"
        cy="20"
        r={r}
        pathLength={1}
        style={{
          strokeDasharray: 1,
          strokeDashoffset: 1 - p,
        }}
      />
    </svg>
  );
}

function CountdownStage({
  remainingSec,
  title,
  message,
  held = false,
}) {
  const critical = !held && remainingSec <= 10;
  const trimmed = message && String(message).trim();
  const beginsLabel =
    trimmed || (title ? `${title} begins in` : "Begins in");

  return (
    <div
      className={`clozzz-countdown clozzz-countdown--soon${critical ? " is-critical" : ""}${held ? " is-held" : ""}`}
      aria-live="polite"
    >
      <CountdownBackdrop playVideo={!held} />
      <div className="clozzz-countdown__veil" aria-hidden="true" />
      <header className="clozzz-countdown__brand">
        <BrandLockup />
      </header>
      <div className="clozzz-countdown__center clozzz-countdown__center--minimal">
        <p className="clozzz-countdown__label">{beginsLabel}</p>
        <div className="clozzz-countdown__timer-block">
          <p className="clozzz-countdown__clock">{formatClockPad(remainingSec)}</p>
        </div>
      </div>
    </div>
  );
}

function StreamEndedStage({ elapsedSec, title, message }) {
  /* Same typography language as stream-starting: message/routine line + ivory timer. */
  const trimmed = message && String(message).trim();
  const label =
    trimmed ||
    (title ? `${title} has ended` : "Stream ended");

  return (
    <div
      className="clozzz-countdown clozzz-countdown--ended"
      aria-live="polite"
    >
      <CountdownBackdrop playVideo />
      <div className="clozzz-countdown__veil" aria-hidden="true" />
      <header className="clozzz-countdown__brand">
        <BrandLockup />
      </header>
      <div className="clozzz-countdown__center clozzz-countdown__center--minimal">
        <p className="clozzz-countdown__label">{label}</p>
        <div className="clozzz-countdown__timer-block">
          <p className="clozzz-countdown__clock">
            {formatClockPad(elapsedSec)}
          </p>
        </div>
      </div>
    </div>
  );
}

// Mixkit “Simple countdown” (922, Mixkit License) — original file, natural 1×.
// Cache-bust for OBS CEF after asset swaps.
const SEGMENT_END_CUE_SRC = "/clozzz/segment-end-cue.wav?v=mixkit922orig";
/**
 * Original Mixkit 922 (stereo 44.1kHz, ~6.5s): measured RMS peaks
 * ~0.01 / 1.008 / 2.01 / 3.008s (~1s spacing). Do NOT pitch/warp/speed-rebuild.
 * playbackRate always 1. Digit sync: tone1 as painted “3” appears, then 2, 1,
 * final tone on switch (rem=0). Web Audio BufferSource — no HTMLAudio seek lag.
 */
const CUE_PEAKS_AUDIO_SEC = [0.01, 1.008, 2.01, 3.008];
const CUE_FOURTH_PEAK_SEC = CUE_PEAKS_AUDIO_SEC[3];
const CUE_PLAYBACK_RATE = 1;
/** Wall-seconds from first→fourth peak (= fourth at rate 1). */
const SEGMENT_END_CUE_SEC = CUE_FOURTH_PEAK_SEC / CUE_PLAYBACK_RATE;
/**
 * Digit sync (painted ceil clock):
 *   rem shows 3 → peak 0, shows 2 → peak 1, shows 1 → peak 2, rem=0 / switch → peak 3.
 * Do NOT bake lead into the buffer seek (that skipped peak 0 and felt late).
 *
 * Schedule on AudioContext.currentTime look-ahead (not reactive rAF start) so
 * OBS CEF frame jank cannot shift peaks relative to painted digits.
 * CUE_ARM_EARLY_SEC retained as the minimum schedule window label for proofs.
 */
const CUE_ARM_EARLY_SEC = 0.06;
/** How far before rem≈3 we may schedule src.start(future) on the audio clock. */
const CUE_SCHEDULE_AHEAD_SEC = 1.25;
/** Cover 4th peak + short tail (audio time) before allowing the next arm. */
const CUE_CARRY_UNTIL_SEC = CUE_FOURTH_PEAK_SEC + 0.35;
/** Resume AudioContext this many seconds before the schedule window. */
const CUE_PREWARM_SEC = SEGMENT_END_CUE_SEC + CUE_SCHEDULE_AHEAD_SEC + 5;

/** Buffer offset for painted remainingSec — peaks on 3 / 2 / 1 / 0. */
function cueBufferOffset(remainingSec) {
  const rem = Number(remainingSec);
  if (!Number.isFinite(rem)) return 0;
  const wallElapsed = SEGMENT_END_CUE_SEC - rem;
  return Math.max(
    0,
    Math.min(CUE_FOURTH_PEAK_SEC, wallElapsed * CUE_PLAYBACK_RATE)
  );
}

/** @deprecated alias — proof scripts still look for cueAudioTarget. */
function cueAudioTarget(remainingSec) {
  return cueBufferOffset(remainingSec);
}

/**
 * Ideal audio-clock start for offset-0 so peaks land on painted 3→2→1→0.
 * Positive → schedule ahead; ≤0 → already late (use catch-up offset).
 */
function cueUntilIdealStart(remainingSec) {
  const rem = Number(remainingSec);
  if (!Number.isFinite(rem)) return 0;
  return rem - SEGMENT_END_CUE_SEC;
}

/**
 * Web Audio: decode once, keep context warm, schedule BufferSource on the
 * audio clock (look-ahead). Tone 1 on painted 3, …, final on switch.
 */
function useSegmentEndCue(live, remainingSec) {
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
    gain.gain.value = 0.75;
    gain.connect(ctx.destination);
    ctxRef.current = ctx;
    gainRef.current = gain;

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
    const vol =
      typeof live?.cueVolume === "number" ? live.cueVolume : 0.75;
    const nextVol = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.75));
    gain.gain.value = muted ? 0 : nextVol > 0 ? nextVol : 0.75;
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

    if (ctx.state === "suspended") {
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

/**
 * Shuffled ambient playlist for OBS. Respects routine music prefs + remote mute/volume.
 * Preload+decode during countdown/idle; schedule start on AudioContext.currentTime
 * aligned to the countdown-end → logo-wait transition (routine scope), or play
 * through countdown itself (whole-session scope). Music peak tracks remote timer
 * volume at MUSIC_TO_TIMER_RATIO; light duck under the Mixkit cue window.
 *
 * @param {object | null} live
 * @param {number} remainingSec  Exercise/break remaining (Infinity when N/A).
 * @param {object | null} session
 * @param {{
 *   inCountdown?: boolean,
 *   countdownRemainingSec?: number,
 *   countdownHeld?: boolean,
 *   paused?: boolean,
 * }} [phase]
 */
function useAmbientMusic(live, remainingSec, session, phase = {}) {
  const playerRef = useRef(null);

  useEffect(() => {
    const player = createAmbientPlaylist();
    playerRef.current = player;
    return () => {
      player.dispose();
      playerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;

    const musicOn =
      live?.musicEnabled !== undefined
        ? Boolean(live.musicEnabled)
        : Boolean(session?.musicEnabled);
    const scope = normalizeMusicScope(
      live?.musicScope ?? session?.musicScope
    );
    const muted = Boolean(live?.cueMuted);
    const cueVol =
      typeof live?.cueVolume === "number" ? live.cueVolume : 0.75;
    const timerVol = Math.max(
      0,
      Math.min(1, Number.isFinite(cueVol) ? cueVol : 0.75)
    );
    // Beeps use full timerVol; music never exceeds this fixed fraction.
    const musicPeak = timerVol * MUSIC_TO_TIMER_RATIO;
    const status = live?.status;
    const introConsumed = Boolean(live?.introConsumed);
    // Break-held = paused mid-break (status still "break", no breakStartedAtMs).
    const breakHeld =
      status === "break" && live?.breakStartedAtMs == null;
    const livePaused =
      status === "paused" || breakHeld || Boolean(phase?.paused);
    const inScope = musicWantedForStatus(status, scope, { introConsumed });
    const wanted =
      musicOn && !muted && timerVol > 0 && inScope;

    const timerSounds =
      live?.timerSoundsEnabled === undefined
        ? true
        : Boolean(live.timerSoundsEnabled);
    const rem = Number(remainingSec);
    const inCueWindow =
      timerSounds &&
      !muted &&
      !livePaused &&
      Number.isFinite(rem) &&
      rem > 0 &&
      rem <= SEGMENT_END_CUE_SEC + CUE_SCHEDULE_AHEAD_SEC &&
      (status === "running" || status === "break");

    player.setVolume(muted ? 0 : musicPeak);
    player.setDuck(inCueWindow ? MUSIC_CUE_DUCK : 1);

    // Decode ahead while idle/countdown so the first frame is not delayed.
    if (musicOn && !muted && timerVol > 0) {
      player.warm();
    }

    const countdownRem = Number(phase?.countdownRemainingSec);
    const inCountdown = Boolean(phase?.inCountdown);
    const countdownHeld = Boolean(phase?.countdownHeld);
    const routineScope = scope === MUSIC_SCOPE_ROUTINE;

    // Routine scope: schedule on the audio clock for countdown→logo-wait so
    // music begins on the dot at countdown end/skip — before Start routine.
    if (
      musicOn &&
      !muted &&
      timerVol > 0 &&
      !livePaused &&
      routineScope &&
      inCountdown &&
      !countdownHeld &&
      Number.isFinite(countdownRem)
    ) {
      if (countdownRem <= 0) {
        player.scheduleStart(player.currentTime());
      } else if (countdownRem <= MUSIC_SCHEDULE_AHEAD_SEC) {
        player.scheduleStart(player.currentTime() + countdownRem);
      }
    }

    if (wanted && livePaused) {
      // Pause first so setActive cannot blip a start; resumeTransport on unpause.
      player.pause();
      player.setActive(true);
    } else if (wanted) {
      player.setActive(true);
      if (player.isTransportPaused()) {
        player.resumeTransport();
      } else {
        player.resume();
      }
    } else if (
      !(
        musicOn &&
        !muted &&
        !livePaused &&
        routineScope &&
        inCountdown &&
        !countdownHeld &&
        Number.isFinite(countdownRem) &&
        countdownRem <= MUSIC_SCHEDULE_AHEAD_SEC
      )
    ) {
      // Keep a soon-to-fire routine schedule armed; otherwise stop.
      player.setActive(false);
    }
  }, [
    live?.status,
    live?.introConsumed,
    live?.breakStartedAtMs,
    live?.musicEnabled,
    live?.musicScope,
    live?.cueMuted,
    live?.cueVolume,
    live?.timerSoundsEnabled,
    session?.musicEnabled,
    session?.musicScope,
    remainingSec,
    phase?.inCountdown,
    phase?.countdownRemainingSec,
    phase?.countdownHeld,
    phase?.paused,
  ]);
}

function RunningOverlay({ session, sessionKey }) {
  useStageClass(wantsPreview() ? "preview" : null);
  const [live, setLive] = useState(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      fetchLive(sessionKey)
        .then((snap) => {
          if (!cancelled) setLive(stampLive(snap));
        })
        .catch(() => {
          /* keep last snapshot */
        });
    };
    pull();
    const poll = setInterval(pull, LIVE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, [sessionKey]);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      setNow(Date.now());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const derived = remainingFromLive(live, now, session);
  const segments = live?.segments?.length
    ? live.segments
    : session.segments;
  const done = derived.done || live?.status === "done";
  const onBreak = Boolean(derived.onBreak);
  const index =
    typeof derived.segmentIndex === "number"
      ? derived.segmentIndex
      : live?.segmentIndex ?? 0;
  const current = segments[index] || session.segments[0];
  const next = done || onBreak ? null : segments[index + 1] ?? null;
  const durationMs = onBreak
    ? derived.durationMs || (live?.breakDurationSec || 10) * 1000
    : derived.durationMs ||
      (current?.durationSec || live?.segmentDurationSec || 0) * 1000;
  const remainingFrac =
    !done && durationMs > 0
      ? Math.min(1, Math.max(0, derived.remainingMs / durationMs))
      : 0;
  /** Elapsed fraction — gold arc grows from 12:00 clockwise as time passes. */
  const elapsedFrac =
    !done && durationMs > 0 ? 1 - remainingFrac : done ? 1 : 0;
  const remainingSec = derived.remainingMs / 1000;
  const band = timerBand(remainingFrac, remainingSec, done);
  const armed = derived.armed && !done;
  const chromeVisible = live?.chromeVisible !== false;
  const inCountdown = Boolean(derived.countdown);
  const inStreamEnded = Boolean(derived.streamEnded);

  useSegmentEndCue(
    live,
    inCountdown || inStreamEnded || done ? Infinity : remainingSec
  );
  useAmbientMusic(
    live,
    inCountdown || inStreamEnded || done ? Infinity : remainingSec,
    session,
    {
      inCountdown,
      countdownRemainingSec: inCountdown ? remainingSec : null,
      countdownHeld: Boolean(derived.countdownHeld),
      // Projected pause (exercise paused + break-held) — same frame as clock.
      paused: Boolean(derived.paused),
    }
  );

  if (inCountdown) {
    return (
      <CountdownStage
        remainingSec={remainingSec}
        title={live?.title || session.title || session.name}
        message={
          live?.introCountdownMessage ?? session.introCountdownMessage
        }
        held={Boolean(derived.countdownHeld)}
      />
    );
  }

  if (inStreamEnded) {
    return (
      <StreamEndedStage
        elapsedSec={(derived.elapsedMs || 0) / 1000}
        title={live?.title || session.title || session.name}
        message={live?.streamEndedMessage}
      />
    );
  }

  const moveLabel = onBreak
    ? "Break"
    : derived.currentLabel || current?.label || live?.currentLabel || "…";
  // Final exercise: Next cue is Finish — never Rest / break / next-exercise copy.
  const nextCue = onBreak
    ? derived.currentLabel || current?.label || live?.currentLabel || "…"
    : next?.label || "Finish";
  const timerText = done ? "0:00" : formatClock(remainingSec);

  return (
    <div className="clozzz-overlay clozzz-overlay--live" aria-live="polite">
      <header className="clozzz-corner clozzz-corner--tl">
        <BrandLockup quiet iconOnly />
      </header>

      {chromeVisible ? (
        <section className="clozzz-corner clozzz-corner--bl clozzz-current-panel">
          {done ? (
            <>
              <div className="clozzz-move-copy">
                <p className="clozzz-exercise-count">
                  {segments.length} exercises ·{" "}
                  {formatDuration(sessionTotalSec({ segments }))}
                </p>
                <h1 className="clozzz-current">Routine complete</h1>
              </div>
              <span
                className={`clozzz-card-timer clozzz-card-timer--${band}`}
                style={{ "--clozzz-timer-p": 1 }}
              >
                <TimerProgressRing progress={1} />
                <span className="clozzz-card-timer__digits">{timerText}</span>
              </span>
            </>
          ) : (
            <>
              <div className="clozzz-move-copy">
                <p className="clozzz-exercise-count">
                  {onBreak
                    ? `Break · up next ${index + 1} of ${segments.length}`
                    : `Exercise ${index + 1} of ${segments.length}`}
                  {derived.paused ? " · Paused" : ""}
                </p>
                <CrossfadeTitle text={moveLabel} />
                <p className="clozzz-up-next">Next: {nextCue}</p>
              </div>
              <span
                className={`clozzz-card-timer clozzz-card-timer--${band}${armed ? " is-armed" : ""}${derived.paused ? " is-paused" : ""}${onBreak ? " is-break" : ""}`}
                style={{ "--clozzz-timer-p": elapsedFrac }}
              >
                <TimerProgressRing progress={elapsedFrac} />
                <span className="clozzz-card-timer__digits">{timerText}</span>
              </span>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}

function useCatalog({ refreshKey = 0 } = {}) {
  const [catalog, setCatalog] = useState(() => normalizeCatalog(FALLBACK_CATALOG));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchCatalog()
      .then((data) => {
        // Accept empty lists too — otherwise a deleted seed/fallback id can linger.
        if (!cancelled && data && Array.isArray(data.routines)) {
          setCatalog(normalizeCatalog(data));
        }
      })
      .catch(() => {
        /* keep bundled fallback */
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  return { catalog, ready, setCatalog };
}

function LibraryApp({ catalog: initial }) {
  useStageClass("editor");
  return <Editor initialCatalog={initial} />;
}

/**
 * Branded boot screen for remote + routines (not the OBS overlay).
 * @param {{ surface?: "remote" | "routines", label?: string }} props
 */
function SurfaceLoading({ surface = "routines", label }) {
  const isRemote = surface === "remote";
  useStageClass(isRemote ? "remote" : "editor");
  const copy =
    label || (isRemote ? "Preparing remote…" : "Loading routines…");
  return (
    <div
      className={`clozzz-boot${isRemote ? " clozzz-boot--remote" : " clozzz-boot--routines"}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="clozzz-boot__orb" aria-hidden="true">
        <span className="clozzz-boot__ring" />
        <span className="clozzz-boot__ring clozzz-boot__ring--lag" />
        <img
          className="clozzz-boot__logo"
          src="/clozzz/clozzz-logo.png"
          alt=""
          width="52"
          height="52"
          decoding="async"
        />
      </div>
      <p className="clozzz-boot__brand">Clozzz Sleep</p>
      <p className="clozzz-boot__label">{copy}</p>
    </div>
  );
}

function LibraryLoading() {
  return <SurfaceLoading surface="routines" />;
}

function RemoteLoading() {
  return <SurfaceLoading surface="remote" />;
}

function RemoteApp({ sessionKey, catalog, onChannelChange }) {
  useStageClass("remote");
  useEffect(() => {
    ensureLiveToken();
  }, []);
  const routines = catalog.routines || [];
  const session = findSessionIn(routines, sessionKey);
  // If the active id vanished between renders, hop to a real channel.
  useEffect(() => {
    if (session) return;
    const fallback = resolveChannelId(null, routines);
    onChannelChange(fallback);
  }, [session, sessionKey, catalog.routines, onChannelChange]);
  if (!session) return <RemoteLoading />;
  return (
    <Remote
      sessionKey={session.id}
      sessionTitle={session.title}
      introCountdownEnabled={Boolean(session.introCountdownEnabled)}
      routines={routines}
      onChannelChange={onChannelChange}
    />
  );
}

function ChooserApp({ catalog }) {
  useStageClass("editor");
  return <ModeChooser catalog={catalog} />;
}

/**
 * Open dumb display — always follows server active channel.
 * Fixed URL for OBS; no editor / remote / mode chooser here.
 * Polls /studio/display so a remote channel switch remounts without
 * changing the Browser Source URL.
 */
function OpenDisplayApp() {
  const [payload, setPayload] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      fetchStudioDisplay()
        .then((data) => {
          if (!cancelled) setPayload(data);
        })
        .catch(() => {
          /* keep last */
        });
    };
    pull();
    const poll = setInterval(pull, LIVE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, []);

  if (!payload) {
    return <div className="clozzz-overlay clozzz-overlay--live" aria-busy="true" />;
  }

  const rid = payload.activeRoutineId;
  const routine = payload.routine;
  if (!rid || !routine) {
    return <WaitingChannel />;
  }

  const session = {
    id: routine.id,
    name: routine.name || routine.id,
    title: routine.title || routine.name || routine.id,
    introCountdownEnabled: Boolean(routine.introCountdownEnabled),
    introCountdownSec: routine.introCountdownSec,
    introCountdownMessage: routine.introCountdownMessage || "",
    streamEndedEnabled: Boolean(routine.streamEndedEnabled),
    streamEndedMessage: routine.streamEndedMessage || "",
    breaksEnabled: Boolean(routine.breaksEnabled),
    breakSec: routine.breakSec,
    timerSoundsEnabled:
      routine.timerSoundsEnabled === undefined
        ? true
        : Boolean(routine.timerSoundsEnabled),
    musicEnabled: Boolean(routine.musicEnabled),
    musicScope: normalizeMusicScope(routine.musicScope),
    segments: routine.segments || [],
  };

  return (
    <RunningOverlay
      key={session.id}
      session={session}
      sessionKey={session.id}
    />
  );
}

export default function Overlay() {
  const deepLinkKey = readSessionKey();
  const [sessionKey, setSessionKey] = useState(() => deepLinkKey || null);
  const [remoteSurface, setRemoteSurface] = useState(() => isRemoteSurface());
  const [bareRemote, setBareRemote] = useState(() => isBareRemotePath());
  const [routinesPage, setRoutinesPage] = useState(() => isRoutinesSurface());
  const [modePage, setModePage] = useState(() => isModePath());
  const [openDisplay, setOpenDisplay] = useState(() => isOpenDisplayPath());
  /** True once a channel is chosen for the single remote surface. */
  const [remoteReady, setRemoteReady] = useState(() => Boolean(deepLinkKey));
  // Refetch catalog when entering remote so deletes from the library aren't ghosts.
  const catalogRefreshKey = remoteSurface || bareRemote ? "remote" : "other";
  const { catalog, ready } = useCatalog({ refreshKey: catalogRefreshKey });

  const onChannelChange = useCallback((id) => {
    if (!id) {
      clearLastRoutineId();
      setSessionKey(null);
      setRemoteReady(false);
      setModePage(true);
      window.history.replaceState({}, "", `${REMOTE_HOME}/mode`);
      return;
    }
    rememberLastRoutineId(id);
    canonicalizeRemoteUrl();
    setSessionKey(id);
    setRemoteReady(true);
    setBareRemote(true);
    setModePage(false);
  }, []);

  useEffect(() => {
    ensureLiveToken().then((token) => {
      if (token) rememberLiveToken(token);
    });
  }, []);

  useEffect(() => {
    applyClozzzPwa(detectClozzzPwaSurface());
  }, [remoteSurface, bareRemote, routinesPage, modePage, openDisplay, sessionKey]);

  useEffect(() => {
    // Canonicalize legacy / deep-link URLs onto single surfaces.
    const path = normalizePath();
    if (isEditorPath()) {
      window.history.replaceState({}, "", ROUTINES_HOME);
      setSessionKey(null);
      setRemoteSurface(false);
      setBareRemote(false);
      setRoutinesPage(true);
      setModePage(false);
      setOpenDisplay(false);
      setRemoteReady(false);
    } else if (
      /\/clozzz-overlay(?:\.html)?\/[^/]+\/remote$/i.test(path) ||
      isRemoteDeepLink()
    ) {
      const key = readSessionKey();
      if (key) {
        rememberLastRoutineId(key);
        setSessionKey(key);
        setRemoteReady(true);
      }
      canonicalizeRemoteUrl();
      setRemoteSurface(true);
      setBareRemote(true);
      setRoutinesPage(false);
      setOpenDisplay(false);
      setModePage(false);
    } else if (
      isOpenDisplayPath() &&
      path !== OPEN_DISPLAY &&
      path !== `${OPEN_DISPLAY}.html`
    ) {
      // /clozzz-overlay/<id> → fixed open display (channel comes from remote).
      window.history.replaceState({}, "", OPEN_DISPLAY);
      setOpenDisplay(true);
      setRemoteSurface(false);
      setBareRemote(false);
      setRoutinesPage(false);
      setModePage(false);
      setSessionKey(null);
      setRemoteReady(false);
    } else if (path === "/clozzz-overlay/mode") {
      window.history.replaceState({}, "", `${REMOTE_HOME}/mode`);
      setModePage(true);
      setOpenDisplay(false);
      setRoutinesPage(false);
      setRemoteSurface(true);
    }

    const sync = () => {
      const key = readSessionKey();
      const bare = isBareRemotePath();
      const deep = isRemoteDeepLink();
      if (deep && key) {
        rememberLastRoutineId(key);
        canonicalizeRemoteUrl();
        setSessionKey(key);
        setRemoteReady(true);
        setBareRemote(true);
        setModePage(false);
      } else {
        setBareRemote(bare);
        if (key) {
          setSessionKey(key);
          setRemoteReady(true);
        }
        setModePage(isModePath());
      }
      setRemoteSurface(isRemoteSurface());
      setRoutinesPage(isRoutinesSurface());
      setOpenDisplay(isOpenDisplayPath());
      applyClozzzPwa(detectClozzzPwaSurface());
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  // Bare /clozzz-remote → last channel (localStorage), else studio, else first
  // remaining / mode. Never keep a deleted/missing routine id.
  useEffect(() => {
    if (!ready || !bareRemote || modePage || routinesPage || !remoteSurface) {
      return;
    }
    const routines = catalog.routines || [];
    if (sessionKey && findSessionIn(routines, sessionKey)) {
      setRemoteReady(true);
      return;
    }
    // Ghost id (deleted Demo, etc.) — drop memory immediately.
    if (sessionKey) clearLastRoutineId(sessionKey);

    let cancelled = false;
    (async () => {
      const fromMemory = readLastRoutineId();
      let pick = null;
      if (fromMemory) {
        const memHit = findSessionIn(routines, fromMemory);
        if (memHit) pick = memHit.id;
        else clearLastRoutineId(fromMemory);
      }
      if (!pick) {
        try {
          const studio = await fetchStudioDisplay();
          const active = studio?.activeRoutineId;
          if (active) {
            const studioHit = findSessionIn(routines, active);
            if (studioHit) pick = studioHit.id;
          }
        } catch {
          /* ignore */
        }
      }
      if (!pick) pick = resolveChannelId(null, routines);
      if (cancelled) return;
      if (pick) {
        rememberLastRoutineId(pick);
        canonicalizeRemoteUrl();
        setSessionKey(pick);
        setRemoteReady(true);
        return;
      }
      clearLastRoutineId();
      setSessionKey(null);
      setRemoteReady(false);
      window.history.replaceState({}, "", `${REMOTE_HOME}/mode`);
      setModePage(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    ready,
    bareRemote,
    modePage,
    routinesPage,
    remoteSurface,
    catalog,
    sessionKey,
  ]);

  const resolvedSession = useMemo(() => {
    if (!sessionKey) return null;
    return findSessionIn(catalog.routines, sessionKey);
  }, [catalog, sessionKey]);

  // Open OBS display — never shows library/remote.
  if (openDisplay && !remoteSurface && !modePage && !routinesPage) {
    return <OpenDisplayApp />;
  }

  if (!ready) {
    if (remoteSurface || bareRemote) return <RemoteLoading />;
    return <LibraryLoading />;
  }

  if (routinesPage) {
    return <LibraryApp catalog={catalog} />;
  }

  if (modePage) {
    return <ChooserApp catalog={catalog} />;
  }

  if (remoteSurface && remoteReady && resolvedSession) {
    return (
      <RemoteApp
        sessionKey={resolvedSession.id}
        catalog={catalog}
        onChannelChange={onChannelChange}
      />
    );
  }

  // Deleted/missing channel — never leave the user on “unknown routine”.
  // The restore effect above prunes localStorage + falls back; show loading
  // (or mode via that effect) instead of SessionNotFound.
  if (remoteSurface && remoteReady && sessionKey && !resolvedSession) {
    return <RemoteLoading />;
  }

  // Bare remote restoring channel…
  if (remoteSurface && bareRemote) {
    return <RemoteLoading />;
  }

  // Fallback: routine library
  return <LibraryApp catalog={catalog} />;
}
