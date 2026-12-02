import { tipIndexForDate } from "../sleepTips";
import { PLAYLIST_ID, sleepVideos } from "../sleepVideos";
import { RUNNING_PLAYLIST_ID, runningVideos } from "../runningVideos";
import { PLAZA_API } from "../shared/plazaMeta";

export const VIDEO_CHANNELS = [
  {
    id: "sleep",
    label: "Sleep",
    videos: sleepVideos.filter((v) => v.kind === "youtube"),
    playlistId: PLAYLIST_ID,
    salt: 3,
  },
  {
    id: "run",
    label: "Running",
    videos: runningVideos.filter((v) => v.kind === "youtube" && !v.vertical),
    playlistId: RUNNING_PLAYLIST_ID,
    salt: 7,
  },
];

export function dailyVideo(channel) {
  const list = channel?.videos;
  if (!list?.length) return null;
  const idx = tipIndexForDate(list.length, channel.salt);
  return list[idx] ?? list[0];
}

export function thumbUrl(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function embedUrl(video, playlistId, autoplay = false) {
  // controls=0: YouTube's chrome is huge in a sidebar player and often sticks
  // on screen; we use a light custom overlay instead. iv_load_policy=3 hides cards.
  const params = new URLSearchParams({
    rel: "0",
    modestbranding: "1",
    controls: "0",
    iv_load_policy: "3",
    playsinline: "1",
    disablekb: "1",
    fs: "0",
  });
  if (playlistId) params.set("list", playlistId);
  if (autoplay) {
    params.set("autoplay", "1");
  }
  return `https://www.youtube-nocookie.com/embed/${video.id}?${params.toString()}`;
}

/** Fetch live playlist items; falls back to the static channel list on failure. */
export async function fetchChannelVideos(channelId) {
  const base = VIDEO_CHANNELS.find((c) => c.id === channelId) ?? VIDEO_CHANNELS[0];
  try {
    const res = await fetch(`${PLAZA_API}/videos/${base.id}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const videos = Array.isArray(data?.videos)
      ? data.videos
          .filter((v) => v && typeof v.id === "string" && v.id)
          .map((v) => ({
            kind: "youtube",
            id: v.id,
            title: typeof v.title === "string" && v.title ? v.title : "Video",
          }))
      : [];
    if (!videos.length) throw new Error("empty playlist");
    return {
      ...base,
      playlistId:
        typeof data?.playlistId === "string" && data.playlistId
          ? data.playlistId
          : base.playlistId,
      videos,
    };
  } catch {
    return base;
  }
}
