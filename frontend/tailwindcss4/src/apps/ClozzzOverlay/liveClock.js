/**
 * Pure live-clock derivation shared by the OBS overlay and phone/dock remote.
 * Keeps countdown digits, break transitions, and server clock-skew math
 * identical across both surfaces.
 */

export function formatClock(totalSec) {
  const sec = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Padded MM:SS for full-screen / intro countdown and stream-ended stages. */
export function formatClockPad(totalSec) {
  const sec = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Stamp a live snapshot with the client receive time so remaining time can
 * advance smoothly between polls (serverNowMs alone freezes the clock).
 */
export function stampLive(snap) {
  if (!snap || typeof snap !== "object") return snap;
  return { ...snap, _receivedAtMs: Date.now() };
}

/**
 * Phase identity for smooth remote display — changes on real transitions
 * (status / segment / start stamps / pause hold), not on every poll skew.
 *
 * @param {object | null | undefined} live
 * @param {{ isCountdown?: boolean, isPaused?: boolean }} [flags]
 */
export function livePhaseKey(live, flags = {}) {
  if (!live) return "none";
  const status = String(live.status || "");
  const paused = Boolean(flags.isPaused) || status === "paused";
  const breakHeld =
    status === "break" && live.breakStartedAtMs == null;
  const stamp = (v) =>
    v == null || v === "" ? "" : String(Number(v) || v);
  return [
    status,
    live.segmentIndex ?? "",
    stamp(live.segmentStartedAtMs),
    stamp(live.breakStartedAtMs),
    stamp(live.countdownStartedAtMs),
    paused || breakHeld ? "held" : "tick",
    paused || breakHeld
      ? live.pausedRemainingMs ?? live.breakPausedRemainingMs ?? ""
      : "",
  ].join(":");
}

/**
 * Milliseconds until `Math.ceil(remainingMs/1000)` drops by one.
 * Used so the remote paints on real second boundaries instead of a 250ms poll.
 *
 * @param {number} remainingMs
 * @returns {number}
 */
export function msUntilNextPaintedSecond(remainingMs) {
  const rem = Math.max(0, Number(remainingMs) || 0);
  if (rem <= 0) return 1000;
  const painted = Math.ceil(rem / 1000);
  const boundary = Math.max(0, (painted - 1) * 1000);
  const wait = rem - boundary;
  if (wait <= 0.5) return 1000;
  return Math.max(16, wait);
}

/**
 * UI-first remaining clock for `/clozzz-remote`.
 * Anchors once per phase, advances on wall clock, ignores sub-second poll
 * skew, and only re-snaps when drift exceeds `snapThresholdMs` (skip/seek)
 * or the phase identity changes.
 *
 * @param {{ snapThresholdMs?: number }} [opts]
 */
export function createSmoothRemainingClock({ snapThresholdMs = 1500 } = {}) {
  let phaseKey = null;
  let anchorRem = 0;
  let anchorAt = 0;
  let frozen = false;
  let frozenRem = 0;

  return {
    /**
     * @param {{
     *   phaseKey: string,
     *   derivedRemainingMs: number,
     *   nowMs?: number,
     *   paused?: boolean,
     * }} sample
     * @returns {number}
     */
    sample({
      phaseKey: key,
      derivedRemainingMs,
      nowMs = Date.now(),
      paused = false,
    }) {
      const derived = Math.max(0, Number(derivedRemainingMs) || 0);

      if (paused) {
        if (!frozen || key !== phaseKey) {
          frozen = true;
          phaseKey = key;
          frozenRem = derived;
          return frozenRem;
        }
        if (Math.abs(derived - frozenRem) > snapThresholdMs) {
          frozenRem = derived;
        }
        return frozenRem;
      }

      if (frozen || key !== phaseKey) {
        frozen = false;
        phaseKey = key;
        anchorRem = derived;
        anchorAt = nowMs;
        return anchorRem;
      }

      const local = Math.max(0, anchorRem - (nowMs - anchorAt));
      // Never let poll latency yank the painted clock backward/forward
      // unless the jump is a real skip / seek.
      if (Math.abs(derived - local) > snapThresholdMs) {
        anchorRem = derived;
        anchorAt = nowMs;
        return anchorRem;
      }
      return local;
    },

    /** @returns {{ phaseKey: string | null, frozen: boolean }} */
    state() {
      return { phaseKey, frozen };
    },
  };
}

/** Timer urgency band from remaining fraction of the segment. */
export function timerBand(progress, remainingSec, done) {
  if (done) return "done";
  if (remainingSec <= 5) return "critical";
  if (remainingSec <= 10 || progress <= 0.18) return "warn";
  if (progress <= 0.4) return "late";
  return "calm";
}

/**
 * Client-side advance past a finished exercise/break so the painted clock
 * never flashes 0:00 while waiting on the next live poll (~400ms).
 * Mirrors unified_backend live._advance_if_needed / break insert rules.
 */
export function projectLiveClock(live, serverNow) {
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
 * advances smoothly without waiting on the next poll.
 *
 * @param {object | null} live
 * @param {number} [nowMs]
 * @param {{ introCountdownEnabled?: boolean, introCountdownSec?: number } | null} [sessionHints]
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
