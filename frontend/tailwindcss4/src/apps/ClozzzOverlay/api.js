import { normalizeCatalog } from "./routines.js";

const API_BASE =
  import.meta.env.VITE_CLOZZZ_API_URL ||
  "https://unified-backend.fly.dev/clozzz";

const LIVE_TOKEN_KEY = "clozzz_live_token";

async function request(path, options = {}) {
  // Pull headers out before spreading options — otherwise options.headers
  // replaces the merged object and drops Content-Type (remote commands → 422).
  const { headers: extraHeaders, ...rest } = options;
  const res = await fetch(`${API_BASE}${path}`, {
    ...rest,
    headers: {
      Accept: "application/json",
      ...(rest.body ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = data?.detail;
    const message =
      typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((d) => d.msg || JSON.stringify(d)).join("; ")
          : `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

function asCatalog(data) {
  return normalizeCatalog(data);
}

async function authedRequest(path, options = {}, explicitToken = null) {
  const token = explicitToken || (await ensureLiveToken()) || readLiveToken();
  const buildHeaders = (tok) => ({
    ...(options.headers || {}),
    ...(tok ? { "X-Clozzz-Live-Token": tok } : {}),
  });
  try {
    return await request(path, {
      ...options,
      headers: buildHeaders(token),
    });
  } catch (err) {
    if (err?.status !== 401) throw err;
    const refreshed = await ensureLiveToken({ force: true });
    if (!refreshed || refreshed === token) {
      throw err;
    }
    return await request(path, {
      ...options,
      headers: buildHeaders(refreshed),
    });
  }
}

export function fetchCatalog() {
  return request("/routines").then(asCatalog);
}

export function saveCatalog(catalog, token = null) {
  return authedRequest(
    "/routines",
    {
      method: "PUT",
      body: JSON.stringify(catalog),
    },
    token
  ).then(asCatalog);
}

export function saveRoutine(routine, options = {}) {
  const afterId = options?.afterId ? String(options.afterId).trim() : "";
  const query = afterId ? `?after=${encodeURIComponent(afterId)}` : "";
  return authedRequest(
    `/routines/${encodeURIComponent(routine.id)}${query}`,
    {
      method: "PUT",
      body: JSON.stringify(routine),
    },
    options?.token || null
  ).then(asCatalog);
}

export function deleteRoutine(id, token = null) {
  return authedRequest(
    `/routines/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    token
  ).then(asCatalog);
}

export function reorderRoutines(ids, token = null) {
  return authedRequest(
    "/routines/order",
    {
      method: "PUT",
      body: JSON.stringify({ ids }),
    },
    token
  ).then(asCatalog);
}

export function fetchLive(routineKey) {
  return request(`/live/${encodeURIComponent(routineKey)}`);
}

/** Open OBS display: active channel + live snapshot in one poll. */
export function fetchStudioDisplay() {
  return request("/studio/display");
}

export function fetchStudioChannel() {
  return request("/studio");
}

/** Remote selects which routine the open display follows. */
export function setStudioChannel(routineId, token) {
  const headers = {};
  if (token) headers["X-Clozzz-Live-Token"] = token;
  return request("/studio/channel", {
    method: "PUT",
    headers,
    body: JSON.stringify({ routineId: routineId ?? null }),
  });
}

/** Remote powers OBS overlay totally off (blank/transparent) or restores idle. */
export function setStudioPower(poweredOff, token) {
  const headers = {};
  if (token) headers["X-Clozzz-Live-Token"] = token;
  return request("/studio/power", {
    method: "PUT",
    headers,
    body: JSON.stringify({ poweredOff: Boolean(poweredOff) }),
  });
}

export function postLiveCommand(routineKey, command, token, extras = {}) {
  const headers = {};
  if (token) headers["X-Clozzz-Live-Token"] = token;
  const body = { command, ...extras };
  return request(`/live/${encodeURIComponent(routineKey)}/command`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export function rememberLiveToken(token) {
  if (!token) return;
  try {
    sessionStorage.setItem(LIVE_TOKEN_KEY, token);
    localStorage.setItem(LIVE_TOKEN_KEY, token);
  } catch {
    /* private mode */
  }
}

export function clearLiveToken() {
  try {
    sessionStorage.removeItem(LIVE_TOKEN_KEY);
    localStorage.removeItem(LIVE_TOKEN_KEY);
  } catch {
    /* private mode */
  }
}

export function readLiveToken() {
  try {
    return (
      sessionStorage.getItem(LIVE_TOKEN_KEY) ||
      localStorage.getItem(LIVE_TOKEN_KEY) ||
      ""
    );
  } catch {
    return "";
  }
}

/** Refresh live token from gate cookie when storage is empty or force=true. */
export async function ensureLiveToken({ force = false } = {}) {
  if (!force) {
    const existing = readLiveToken();
    if (existing) return existing;
  }
  try {
    const res = await fetch("/api/clozzz-overlay-auth", {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (data?.liveToken) {
      rememberLiveToken(data.liveToken);
      return data.liveToken;
    }
    if (res.ok && (data?.gate === "off" || data?.unlocked === false)) {
      clearLiveToken();
      return "";
    }
  } catch {
    /* ignore */
  }
  return force ? "" : readLiveToken();
}

export { API_BASE, LIVE_TOKEN_KEY };
