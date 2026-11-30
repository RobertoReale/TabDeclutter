/**
 * Optional YouTube metadata lookups, behind `optional_host_permissions: ['https://www.youtube.com/*']`.
 *
 * Mirrors `platform/bookmarks.ts`: the permission is never requested until the user enables an
 * optional YouTube feature in Settings, is requested synchronously inside the click handler so
 * both Chrome and Firefox honour the user gesture, and is revoked once both features are off.
 *
 * Every fetch uses `redirect: 'manual'` so cross-origin redirects (Google's `/sorry/index`
 * anti-bot wall, EU `consent.youtube.com`, or `accounts.google.com`) are NEVER followed —
 * eliminating CORS policy violations in `chrome://extensions` — and any rate-limit or redirect
 * block immediately trips a shared `storage.session` cooldown circuit breaker.
 */

import { tabUrl } from '@/core/duplicates';
import { MINUTE } from '@/core/time';
import type { TabInfo, YouTubeDurationCache, YouTubeDurationEntry } from '@/core/types';
import {
  extractYouTubeVideoId,
  hasYouTubeLikedPlaylistMore,
  isYouTubeDurationFresh,
  parseYouTubeDurationHtml,
  parseYouTubeLikedPlaylistHtml,
  parseYouTubeLikeStatusHtml,
  type ParsedYouTubeDuration,
  type ParsedYouTubeLikeStatus,
} from '@/core/youtube';
import {
  mergeYouTubeDurations,
  readYouTubeDurations,
  withYouTubeLock,
  ytBlockedUntilItem,
} from './storage';

const YT_BASE = 'https://www.youtube.com';
const LOGGED_OUT_RE = /"LOGGED_IN"\s*:\s*false\b/;
const CONSENT_HTML_RE = /consent\.youtube\.com/i;

/** The single optional host pattern declared in both manifests. */
export const YOUTUBE_ORIGIN = `${YT_BASE}/*`;

export interface OriginPermissionRequest {
  readonly origins: readonly string[];
}

const YOUTUBE_PERMISSION: OriginPermissionRequest = { origins: [YOUTUBE_ORIGIN] };

/** Polite delay between consecutive real network fetches to avoid triggering Google anti-bot limits. */
const FETCH_PACE_MS = 350;
/** Shared session cooldown after YouTube returns a rate-limit (429/403) or redirect block (`/sorry/index`). */
export const YT_BLOCKED_COOLDOWN_MS = 30 * MINUTE;
/** Spacing between bulk background duration backfill batches when many videos remain uncached. */
export const YT_BG_BATCH_COOLDOWN_MS = 2 * MINUTE;
/** In-memory negative cache TTL for single failed/unknown video lookups (never persisted to `local:ytDurations`). */
const YT_FAILED_TTL_MS = 10 * MINUTE;
/** Flush duration cache updates incrementally so partial progress survives cancellation or worker suspension. */
const CACHE_FLUSH_INTERVAL = 5;
/** Per-video network timeout so a stalled request never hangs sorting. */
const FETCH_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 3 * 1024 * 1024;
const VIDEO_DETAILS_TAIL_CHARS = 12_288;

const REDIRECT = 1 as const;
const BLOCKED = 2 as const;
type HtmlResult = string | typeof REDIRECT | typeof BLOCKED | null;

const noop = (): void => undefined;
const readBlockedUntil = (): Promise<number> => ytBlockedUntilItem.getValue().catch(() => 0);
const setBlockedUntil = (until: number): Promise<void> =>
  ytBlockedUntilItem.setValue(until).catch(noop);
const readCachedDurations = (): Promise<YouTubeDurationCache> =>
  readYouTubeDurations().catch((): YouTubeDurationCache => ({}));

function unrefTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
}

function uniqueVideoIds(tabs: readonly TabInfo[]): string[] {
  const seen = new Set<string>();
  for (const tab of tabs) {
    const id = extractYouTubeVideoId(tabUrl(tab));
    if (id !== null) seen.add(id);
  }
  return [...seen];
}

function waitPace(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = unrefTimer(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface YouTubePermissionApi {
  readonly permissions: {
    contains(permissions: OriginPermissionRequest): Promise<boolean>;
    request(permissions: OriginPermissionRequest): Promise<boolean>;
    remove(permissions: OriginPermissionRequest): Promise<boolean>;
  };
}

function permApi(given?: YouTubePermissionApi): YouTubePermissionApi {
  return given ?? (browser as unknown as YouTubePermissionApi);
}

/** Whether optional host access to `https://www.youtube.com/*` is currently granted. */
export async function hasYouTubePermission(given?: YouTubePermissionApi): Promise<boolean> {
  try {
    return await permApi(given).permissions.contains(YOUTUBE_PERMISSION);
  } catch {
    return false;
  }
}

/**
 * Requests optional host access to `https://www.youtube.com/*`.
 * **Call synchronously from the user click handler** before any `await`.
 */
export function requestYouTubePermission(given?: YouTubePermissionApi): Promise<boolean> {
  return permApi(given).permissions.request(YOUTUBE_PERMISSION);
}

/** Revokes optional host access to `https://www.youtube.com/*` when the feature is turned off. */
export async function removeYouTubePermission(given?: YouTubePermissionApi): Promise<boolean> {
  try {
    return await permApi(given).permissions.remove(YOUTUBE_PERMISSION);
  } catch {
    return false;
  }
}

export type YouTubeFetcher = (
  videoId: string,
  signal: AbortSignal,
) => Promise<ParsedYouTubeDuration | null>;

async function withLinkedAbort<T>(
  outer: AbortSignal | undefined,
  action: (controller: AbortController) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(outer?.reason);
  };
  if (outer?.aborted) onAbort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await action(controller);
  } finally {
    outer?.removeEventListener('abort', onAbort);
  }
}

/** Runs `action` under an `AbortSignal` bounded by `timeoutMs` and linked to optional `outer`. */
export function withAbortTimeout<T>(
  timeoutMs: number,
  outer: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withLinkedAbort(outer, async (controller) => {
    const timer = unrefTimer(() => {
      controller.abort(new DOMException('', 'TimeoutError'));
    }, timeoutMs);
    try {
      return await action(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * Fetches `url` with `redirect: 'manual'` and a bounded timeout, streaming UTF-8 chunks and
 * stopping early once `shouldStop` returns `true` or `MAX_HTML_BYTES` is reached. Never follows
 * cross-origin redirects (`/sorry/index`, `consent.youtube.com`, `accounts.google.com`).
 */
async function fetchYouTubeHtml(
  url: string,
  credentials: RequestCredentials,
  signal: AbortSignal | undefined,
  shouldStop: (html: string, recent: string, scanFrom: number) => boolean,
  fetchFn: typeof fetch = fetch,
): Promise<HtmlResult> {
  if (signal?.aborted) return null;
  try {
    return await withAbortTimeout(FETCH_TIMEOUT_MS, signal, async (fetchSignal) => {
      const response = await fetchFn(url, {
        credentials,
        redirect: 'manual',
        signal: fetchSignal,
      });
      const { status, type } = response;
      if (type === 'opaqueredirect' || (status >= 300 && status < 400)) return REDIRECT;
      if (status === 429 || status === 403) return BLOCKED;
      if (!response.ok) return null;
      const reader = response.body?.getReader();
      if (reader === undefined) return await response.text();
      const decoder = new TextDecoder();
      let html = '';
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          const prevLen = html.length;
          html += decoder.decode(value, { stream: true });
          const scanFrom = Math.max(0, prevLen - 64);
          if (shouldStop(html, html.slice(scanFrom), scanFrom) || bytes >= MAX_HTML_BYTES) {
            void reader.cancel().catch(noop);
            break;
          }
        }
        html += decoder.decode();
      } catch {
        // Return any partial HTML collected before cancellation/abort.
      }
      return html;
    });
  } catch {
    return null;
  }
}

const failedUntil = new Map<string, number>();
let anonymousNeedsSession = false;
let bgBatchUntil = 0;

async function fetchDurationOutcome(
  videoId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedYouTubeDuration | typeof BLOCKED | null> {
  const attempt = (credentials: RequestCredentials): Promise<HtmlResult> => {
    let lenAt = -1;
    return fetchYouTubeHtml(
      `${YT_BASE}/watch?v=${videoId}`,
      credentials,
      signal,
      (full, recent, scanFrom) => {
        if (lenAt === -1) {
          const m = /"lengthSeconds"\s*:\s*"\d+"/.exec(recent);
          if (m !== null) lenAt = scanFrom + m.index;
        }
        return (
          /"isLive"\s*:\s*true\b|"isLiveNow"\s*:\s*true\b/.test(recent) ||
          (lenAt !== -1 &&
            (/"isLiveContent"\s*:\s*(?:true|false)\b/.test(full.slice(lenAt)) ||
              full.length - lenAt >= VIDEO_DETAILS_TAIL_CHARS))
        );
      },
      fetchFn,
    );
  };

  let consent = false;
  if (!anonymousNeedsSession) {
    const anon = await attempt('omit');
    if (anon === BLOCKED || anon === null) return anon;
    if (typeof anon === 'string') {
      const parsed = parseYouTubeDurationHtml(anon);
      if (parsed.kind !== 'unknown') return parsed;
      consent = CONSENT_HTML_RE.test(anon);
    } else {
      consent = true;
    }
    if (signal?.aborted) return null;
  }

  const authed = await attempt('include');
  if (typeof authed !== 'string') return authed === null ? null : BLOCKED;
  const parsed = parseYouTubeDurationHtml(authed);
  if (consent && parsed.kind !== 'unknown') anonymousNeedsSession = true;
  return parsed;
}

/**
 * Fetches duration metadata for a single YouTube video id: anonymous (`credentials: 'omit'`)
 * first, retrying once with `credentials: 'include'` on consent redirects or unknown HTML.
 */
export async function fetchYouTubeVideoDuration(
  videoId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedYouTubeDuration | null> {
  const res = await fetchDurationOutcome(videoId, signal, fetchFn);
  return res === BLOCKED ? null : res;
}

export interface ResolveYouTubeOptions {
  /** Whether to fetch uncached video ids from YouTube (false = cache-only, zero network). */
  readonly allowNetwork?: boolean;
  /** Whether to honour `session:ytBlockedUntil` cooldown and transient failure skips (default `true`). */
  readonly respectCooldown?: boolean;
  /** When `true`, uses a non-blocking cross-context lock and spaces bulk background backfills. */
  readonly background?: boolean;
  /** Optional cap on network fetches performed in a single sweep (used by background Autopilot). */
  readonly maxFetches?: number;
  /** Optional override for inter-request pacing delay in ms. */
  readonly paceMs?: number;
  readonly now?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (done: number, total: number) => void;
  readonly permissionApi?: YouTubePermissionApi;
  readonly fetcher?: YouTubeFetcher;
}

/**
 * Resolves video durations (in seconds, or `null` for live/unavailable) for all YouTube video
 * tabs in `tabs`, hitting `local:ytDurations` first and politely fetching missing/stale video ids
 * sequentially with pacing, cross-context locking, incremental cache saves, and a shared session
 * circuit breaker on rate-limits/redirects.
 */
export async function resolveYouTubeDurations(
  tabs: readonly TabInfo[],
  options: ResolveYouTubeOptions = {},
): Promise<Map<string, number | null>> {
  const { now = Date.now(), signal, onProgress, fetcher, maxFetches } = options;
  const bg = options.background === true;
  const videoIds = uniqueVideoIds(tabs);
  const resolved = new Map<string, number | null>();
  if (videoIds.length === 0) return resolved;

  const hydrate = (cached: YouTubeDurationCache): string[] => {
    const missing: string[] = [];
    for (const id of videoIds) {
      const entry = cached[id];
      if (isYouTubeDurationFresh(entry, now)) resolved.set(id, entry!.seconds);
      else missing.push(id);
    }
    return missing;
  };

  const initialMissing = hydrate(await readCachedDurations());
  if (initialMissing.length === 0 || options.allowNetwork === false || signal?.aborted) {
    return resolved;
  }

  const real = fetcher === undefined;
  const respectCooldown = options.respectCooldown !== false;
  if (
    real &&
    (!(await hasYouTubePermission(options.permissionApi)) ||
      (respectCooldown && bg && bgBatchUntil > now))
  ) {
    return resolved;
  }

  const runFetch = async (): Promise<void> => {
    if (signal?.aborted) return;
    let blockedUntil = real ? await readBlockedUntil() : 0;
    if (real && respectCooldown && blockedUntil > now) return;
    const missing = real ? hydrate(await readCachedDurations()) : initialMissing;
    const candidates = respectCooldown
      ? missing.filter((id) => (failedUntil.get(id) ?? 0) <= now)
      : missing;
    if (candidates.length === 0) return;

    const batch = maxFetches !== undefined ? candidates.slice(0, maxFetches) : candidates;
    const paceMs = options.paceMs ?? (real ? FETCH_PACE_MS : 0);
    let done = videoIds.length - missing.length;
    onProgress?.(done, videoIds.length);

    let pending: Record<string, YouTubeDurationEntry> = {};
    let pendingCount = 0;
    let blocked = false;
    const flush = async (): Promise<void> => {
      if (pendingCount === 0) return;
      await mergeYouTubeDurations(pending, now).catch(noop);
      pending = {};
      pendingCount = 0;
    };

    try {
      for (let i = 0; i < batch.length; i += 1) {
        if (signal?.aborted) break;
        if (i > 0 && paceMs > 0) {
          await waitPace(paceMs, signal);
          if (signal?.aborted) break;
        }
        const id = batch[i]!;
        const res = real
          ? await fetchDurationOutcome(id, signal)
          : await fetcher(id, signal ?? new AbortController().signal);
        onProgress?.(++done, videoIds.length);
        if (res === BLOCKED) {
          blocked = true;
          await setBlockedUntil(now + YT_BLOCKED_COOLDOWN_MS);
          break;
        }
        if (res === null || res.kind === 'unknown') {
          if (!signal?.aborted) failedUntil.set(id, now + YT_FAILED_TTL_MS);
          continue;
        }
        if (blockedUntil > now) {
          blockedUntil = 0;
          void setBlockedUntil(0);
        }
        failedUntil.delete(id);
        const seconds = res.kind === 'duration' ? res.seconds : null;
        resolved.set(id, seconds);
        pending[id] = { seconds, fetchedAt: now };
        if (++pendingCount >= CACHE_FLUSH_INTERVAL) await flush();
      }
    } finally {
      await flush();
    }

    if (
      !blocked &&
      !signal?.aborted &&
      bg &&
      maxFetches !== undefined &&
      candidates.length > maxFetches
    ) {
      bgBatchUntil = now + YT_BG_BATCH_COOLDOWN_MS;
    }
  };

  if (real) await withYouTubeLock(bg, runFetch);
  else await runFetch();

  return resolved;
}

/** Clears transient negative cache, EU consent state, and batch cooldown (used by tests). */
export function resetYouTubeFetcher(): void {
  failedUntil.clear();
  anonymousNeedsSession = false;
  bgBatchUntil = 0;
}

export type YouTubeLikedPlaylistFetcher = (
  signal: AbortSignal,
) => Promise<{ readonly loggedIn: boolean | null; readonly likedIds: ReadonlySet<string> } | null>;

export type YouTubeLikeStatusFetcher = (
  videoId: string,
  signal: AbortSignal,
) => Promise<ParsedYouTubeLikeStatus | null>;

async function fetchLikedPlaylistHtml(
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<string | typeof BLOCKED | null> {
  const res = await fetchYouTubeHtml(
    `${YT_BASE}/playlist?list=LL`,
    'include',
    signal,
    (_full, recent) => LOGGED_OUT_RE.test(recent),
    fetchFn,
  );
  return res === REDIRECT ? BLOCKED : res;
}

/**
 * Tier 1 fast-path: fetches `https://www.youtube.com/playlist?list=LL` with the browser's
 * YouTube session cookies, stopping early at ~63 KB if `"LOGGED_IN":false` appears.
 */
export async function fetchYouTubeLikedPlaylist(
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<{ readonly loggedIn: boolean | null; readonly likedIds: ReadonlySet<string> } | null> {
  const res = await fetchLikedPlaylistHtml(signal, fetchFn);
  return typeof res === 'string' ? parseYouTubeLikedPlaylistHtml(res) : null;
}

async function fetchLikeStatusHtml(
  videoId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<string | typeof BLOCKED | null> {
  const res = await fetchYouTubeHtml(
    `${YT_BASE}/watch?v=${videoId}`,
    'include',
    signal,
    (_full, recent) =>
      LOGGED_OUT_RE.test(recent) ||
      /"likeStatusEntity"\s*:\s*\{[^}]*"likeStatus"\s*:\s*"(?:LIKE|INDIFFERENT|DISLIKE)"/.test(
        recent,
      ),
    fetchFn,
  );
  return res === REDIRECT ? BLOCKED : res;
}

/**
 * Tier 2 per-video check: streams `https://www.youtube.com/watch?v=<id>` with session cookies
 * and stops as soon as `"LOGGED_IN":false` or `"likeStatusEntity":{...}` arrives.
 */
export async function fetchYouTubeVideoLikeStatus(
  videoId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedYouTubeLikeStatus | null> {
  const res = await fetchLikeStatusHtml(videoId, signal, fetchFn);
  return typeof res === 'string' ? parseYouTubeLikeStatusHtml(res, videoId) : null;
}

export interface ResolveLikedYouTubeOptions {
  readonly now?: number;
  readonly respectCooldown?: boolean;
  readonly paceMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (done: number, total: number) => void;
  readonly permissionApi?: YouTubePermissionApi;
  readonly playlistFetcher?: YouTubeLikedPlaylistFetcher;
  readonly videoFetcher?: YouTubeLikeStatusFetcher;
}

export interface ResolveLikedYouTubeResult {
  readonly status: 'ok' | 'logged-out' | 'no-permission' | 'unavailable';
  readonly likedVideoIds: ReadonlySet<string>;
  readonly checkedCount: number;
}

const emptyLiked = (status: ResolveLikedYouTubeResult['status']): ResolveLikedYouTubeResult => ({
  status,
  likedVideoIds: new Set(),
  checkedCount: 0,
});

/**
 * Lightweight Tier-1-only liked-video check for background Autopilot: makes at most ONE request
 * (`https://www.youtube.com/playlist?list=LL`, covering the ~100 most recent likes) and returns
 * the matching video IDs without ever scraping individual `/watch?v=<id>` pages in the background.
 */
export async function resolveLikedYouTubePlaylist(
  tabs: readonly TabInfo[],
  options: Pick<ResolveLikedYouTubeOptions, 'now' | 'signal' | 'permissionApi'> = {},
): Promise<ReadonlySet<string>> {
  const { now = Date.now(), signal, permissionApi } = options;
  const videoIds = uniqueVideoIds(tabs);
  const empty = new Set<string>();
  if (videoIds.length === 0 || signal?.aborted || !(await hasYouTubePermission(permissionApi))) {
    return empty;
  }

  const locked = await withYouTubeLock(true, async (): Promise<ReadonlySet<string>> => {
    if ((await readBlockedUntil()) > now) return empty;
    const res = await fetchLikedPlaylistHtml(signal);
    if (res === BLOCKED) await setBlockedUntil(now + YT_BLOCKED_COOLDOWN_MS);
    if (typeof res !== 'string') return empty;
    const parsed = parseYouTubeLikedPlaylistHtml(res);
    return parsed.loggedIn === false
      ? empty
      : new Set(videoIds.filter((id) => parsed.likedIds.has(id)));
  });
  return locked.acquired ? locked.value : empty;
}

/**
 * Resolves which YouTube video IDs among `tabs` (including suspended/discarded tabs without
 * waking them) are currently liked by the signed-in YouTube user:
 *
 * 1. Fetches the `LL` ("Liked videos") playlist in 1 request to catch the ~100 most recent likes
 *    and immediately detect signed-out browsers (`"LOGGED_IN":false`). Skips Tier 2 completely
 *    when the user's entire liked playlist fits on page 1.
 * 2. Checks remaining video IDs sequentially with polite pacing via streaming `/watch?v=<id>`
 *    requests (`likeStatusEntity`), tripping the shared session cooldown immediately on any
 *    redirect/rate-limit block while preserving likes already found.
 */
export async function resolveLikedYouTubeVideos(
  tabs: readonly TabInfo[],
  options: ResolveLikedYouTubeOptions = {},
): Promise<ResolveLikedYouTubeResult> {
  const now = options.now ?? Date.now();
  const videoIds = uniqueVideoIds(tabs);
  if (videoIds.length === 0) return emptyLiked('ok');
  const real = options.playlistFetcher === undefined && options.videoFetcher === undefined;
  if (real && !(await hasYouTubePermission(options.permissionApi))) {
    return emptyLiked('no-permission');
  }
  if (options.signal?.aborted) return emptyLiked('unavailable');

  let blockedUntil = real ? await readBlockedUntil() : 0;
  if (real && options.respectCooldown !== false && blockedUntil > now) {
    return emptyLiked('unavailable');
  }

  const run = async (): Promise<ResolveLikedYouTubeResult> => {
    const likedVideoIds = new Set<string>();
    const total = videoIds.length;
    let done = 0;
    let checkedCount = 0;
    let loggedOut = false;
    let blocked = false;

    const status = await withLinkedAbort(options.signal, async (controller) => {
      options.onProgress?.(0, total);
      const rawTier1 =
        options.playlistFetcher !== undefined
          ? await options.playlistFetcher(controller.signal)
          : await fetchLikedPlaylistHtml(controller.signal);
      if (controller.signal.aborted) return 'aborted' as const;
      if (rawTier1 === BLOCKED) {
        blocked = true;
        await setBlockedUntil(now + YT_BLOCKED_COOLDOWN_MS);
        return null;
      }
      if (rawTier1 !== null) {
        const playlist =
          typeof rawTier1 === 'string' ? parseYouTubeLikedPlaylistHtml(rawTier1) : rawTier1;
        if (playlist.loggedIn === false) return 'logged-out' as const;
        if (blockedUntil > now) {
          blockedUntil = 0;
          void setBlockedUntil(0);
        }
        for (const id of videoIds) {
          if (playlist.likedIds.has(id)) {
            likedVideoIds.add(id);
            checkedCount += 1;
            done += 1;
          }
        }
        const completeSinglePage =
          typeof rawTier1 === 'string' &&
          playlist.loggedIn === true &&
          playlist.likedIds.size < 100 &&
          !hasYouTubeLikedPlaylistMore(rawTier1);
        if (completeSinglePage) {
          checkedCount = total;
          options.onProgress?.(total, total);
          return null;
        }
        options.onProgress?.(done, total);
      }

      const remaining = videoIds.filter((id) => !likedVideoIds.has(id));
      const paceMs = options.paceMs ?? (options.videoFetcher === undefined ? FETCH_PACE_MS : 0);
      for (let i = 0; i < remaining.length; i += 1) {
        if (controller.signal.aborted) return 'aborted' as const;
        if (i > 0 && paceMs > 0) {
          await waitPace(paceMs, controller.signal);
          if (controller.signal.aborted) return 'aborted' as const;
        }
        const id = remaining[i]!;
        const raw =
          options.videoFetcher !== undefined
            ? await options.videoFetcher(id, controller.signal)
            : await fetchLikeStatusHtml(id, controller.signal);
        options.onProgress?.(++done, total);
        if (raw === BLOCKED) {
          blocked = true;
          await setBlockedUntil(now + YT_BLOCKED_COOLDOWN_MS);
          break;
        }
        if (raw === null) continue;
        if (blockedUntil > now) {
          blockedUntil = 0;
          void setBlockedUntil(0);
        }
        const parsed = typeof raw === 'string' ? parseYouTubeLikeStatusHtml(raw, id) : raw;
        if (parsed.kind === 'logged-out') {
          loggedOut = true;
          break;
        }
        if (parsed.kind !== 'unknown') {
          if (parsed.kind === 'liked') likedVideoIds.add(id);
          checkedCount += 1;
        }
      }
      return null;
    });

    if (status === 'aborted' || options.signal?.aborted) {
      return { status: 'unavailable', likedVideoIds, checkedCount };
    }
    if (status === 'logged-out' || loggedOut) return emptyLiked('logged-out');
    if (blocked) {
      return likedVideoIds.size > 0
        ? { status: 'ok', likedVideoIds, checkedCount }
        : { status: 'unavailable', likedVideoIds, checkedCount };
    }
    if (checkedCount === 0 && likedVideoIds.size === 0) return emptyLiked('unavailable');
    return { status: 'ok', likedVideoIds, checkedCount };
  };

  if (!real) return run();
  const locked = await withYouTubeLock(false, run);
  return locked.acquired ? locked.value : emptyLiked('unavailable');
}
