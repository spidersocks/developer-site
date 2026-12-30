import { useEffect, useRef } from "react";
import {
  createAmbientPlaylist,
  DEFAULT_CUE_VOLUME,
  MUSIC_CUE_DUCK,
  MUSIC_SCHEDULE_AHEAD_SEC,
  musicWantedForStatus,
  sliderToMusicGain,
} from "./ambientMusic.js";
import { unlockAllAudio } from "./audioUnlock.js";
import { nudgeKeepAwake } from "./useWakeLock.js";
import {
  CUE_SCHEDULE_AHEAD_SEC,
  SEGMENT_END_CUE_SEC,
} from "./segmentEndCue.js";

/**
 * Shuffled ambient playlist. Respects music on/off + remote mute/volume.
 * Preload+decode during countdown/idle; schedule start on AudioContext.currentTime
 * aligned to the countdown-end → logo-wait transition (fixed — no editor scope).
 * Music peak tracks remote timer volume at MUSIC_TO_TIMER_RATIO; light duck under
 * the Mixkit cue window.
 *
 * Shared by OBS `/clozzz-overlay` and phone `/clozzz-remote` (earpiece).
 * Ambient keeps playing through live Pause / break-held — SEAN pauses to read
 * chat; silence felt wrong. Mixkit timer cues still freeze with the timer.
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
export function useAmbientMusic(live, remainingSec, session, phase = {}) {
  const playerRef = useRef(null);
  const musicWasWantedRef = useRef(false);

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

    if (!live) {
      player.setActive(false);
      musicWasWantedRef.current = false;
      return;
    }

    const musicOn =
      live?.musicEnabled !== undefined
        ? Boolean(live.musicEnabled)
        : Boolean(session?.musicEnabled);
    const muted = Boolean(live?.cueMuted);
    const slider =
      typeof live?.cueVolume === "number"
        ? live.cueVolume
        : DEFAULT_CUE_VOLUME;
    // Calibrated exponential curve; music stays ~15% of timer beep peak.
    const musicPeak = sliderToMusicGain(slider);
    const status = live?.status;
    const introConsumed = Boolean(live?.introConsumed);
    // Break-held = paused mid-break (status still "break", no breakStartedAtMs).
    const breakHeld =
      status === "break" && live?.breakStartedAtMs == null;
    const livePaused =
      status === "paused" || breakHeld || Boolean(phase?.paused);
    // Always countdown-end start (CSS-46); musicScope from API is ignored.
    const inScope = musicWantedForStatus(status, { introConsumed });
    const wanted =
      musicOn && !muted && musicPeak > 0 && inScope;

    const timerSounds =
      live?.timerSoundsEnabled === undefined
        ? true
        : Boolean(live.timerSoundsEnabled);
    const rem = Number(remainingSec);
    // Duck under cues only while the timer is actually ticking (not paused).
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

    // Keep ambient context running — remote BT / Autolock flaps suspend it.
    if (musicOn && !muted && musicPeak > 0) {
      unlockAllAudio();
    }

    // Decode ahead while idle/countdown so the first frame is not delayed.
    if (musicOn && !muted && musicPeak > 0) {
      player.warm();
    }

    const countdownRem = Number(phase?.countdownRemainingSec);
    const inCountdown = Boolean(phase?.inCountdown);
    const countdownHeld = Boolean(phase?.countdownHeld);

    // Schedule on the audio clock for countdown→logo-wait so music begins on
    // the dot at countdown end/skip — before Start routine.
    if (
      musicOn &&
      !muted &&
      musicPeak > 0 &&
      !livePaused &&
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

    // Keep ambient rolling through Pause / break-held (wanted includes paused).
    if (wanted) {
      player.setActive(true);
      if (player.isTransportPaused()) {
        // Recover from any prior pause-transport path (older builds).
        player.resumeTransport();
      } else {
        player.resume();
      }
      // Music starts at countdown end — iOS may pause keep-awake video then.
      if (!musicWasWantedRef.current) nudgeKeepAwake();
      musicWasWantedRef.current = true;
    } else if (
      !(
        musicOn &&
        !muted &&
        !livePaused &&
        inCountdown &&
        !countdownHeld &&
        Number.isFinite(countdownRem) &&
        countdownRem <= MUSIC_SCHEDULE_AHEAD_SEC
      )
    ) {
      // Keep a soon-to-fire countdown-end schedule armed; otherwise stop.
      player.setActive(false);
      musicWasWantedRef.current = false;
    }
  }, [
    live,
    live?.status,
    live?.introConsumed,
    live?.breakStartedAtMs,
    live?.musicEnabled,
    live?.cueMuted,
    live?.cueVolume,
    live?.timerSoundsEnabled,
    session?.musicEnabled,
    remainingSec,
    phase?.inCountdown,
    phase?.countdownRemainingSec,
    phase?.countdownHeld,
    phase?.paused,
  ]);
}
