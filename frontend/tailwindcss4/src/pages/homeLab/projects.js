/**
 * Convert a Hong Kong wall-clock time to the visitor's local clock.
 * HKT is permanently UTC+8 (no DST) — build the instant in UTC explicitly
 * so SSR hosts / odd Date parsers can't treat 11:00 as GMT.
 */
export function localTimeFromHkt(hour = 11, minute = 0) {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  // 11:00 HKT == 03:00 UTC on the same calendar day.
  const ref = new Date(Date.UTC(2026, 0, 5, hour - 8, minute, 0));
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(ref);
  } catch {
    return `${hh}:${mm} HKT`;
  }
}

export function projectDescription(project) {
  if (typeof project.descriptionFn === "function") {
    return project.descriptionFn();
  }
  return project.description ?? "";
}

export const projects = [
  {
    title: "Before-Bed Exercise",
    short: "Before-Bed Exercise",
    descriptionFn: () =>
      `Evening exercise routines designed to help sleep. Streamed on YouTube and Twitch Monday to Friday, ${localTimeFromHkt(11, 0)}.`,
    link: "https://www.twitch.tv/clozzz_sleep",
    badge: "Livestream",
    date: "Dec 2026",
    preview: "/projects/before-bed-exercise/preview.png",
  },
  {
    title: "Clozzz Sleep Series",
    short: "Sleep Series",
    description:
      "A weekly video on the science of sleep. 100k views and counting.",
    link: "https://www.youtube.com/@clozzz_app",
    badge: "Video",
    date: "July 2026",
    preview: "/projects/clozzz-sleep-series/preview.png",
  },
  {
    title: "Clozzz",
    short: "Sleep audio app",
    description:
      "A sleep-audio app I designed and built with the DreamTune team. Personalized, lab-tested music.",
    link: "https://www.clozzz.com",
    badge: "App",
    date: "May 2026",
    preview: "/projects/clozzz/preview.png",
  },
  {
    title: "StethoScribe",
    short: "Clinical notes AI",
    description:
      "Real-time clinical notes from a conversation, using speech-to-text and a language model.",
    link: "/stethoscribe",
    badge: "Beta",
    date: "Sep 2025",
    preview: "/projects/stethoscribe/preview.jpg",
  },
  {
    title: "Podcasting the News",
    short: "News vs podcasts study",
    description:
      "A study of how news in podcasts differs from news in print and broadcast. Interactive charts.",
    link: "/podcast-project",
    badge: "Research",
    date: "Aug 2025",
    preview: "/projects/podcast/collage_preview.png",
  },
  {
    title: "Teammate Predictor",
    short: "Pokémon VGC teammate tool",
    description:
      "Suggests competitive teammates from a restricted core. Built on public battle data.",
    link: "/poke-team-predictor",
    badge: "Tool",
    date: "June 2025",
    preview: "/projects/pokemon/preview.jpg",
  },
  {
    title: "800m race & training calc.",
    short: "800m race & training calc.",
    description:
      "Plan training and race splits for the 800 meters. Used by runners and coaches.",
    link: "/en/800m-calculator",
    badge: "Tool",
    date: "May 2025",
    preview: "/projects/800m/preview.jpg",
  },
];

export function openProps(link) {
  return link.startsWith("http")
    ? { target: "_blank", rel: "noopener noreferrer" }
    : {};
}
