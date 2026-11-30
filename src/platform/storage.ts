/**
 * Everything the extension persists, PLAN.md §10.
 *
 * One module, one item per key, each typed, versioned and with a default, so that no
 * caller invents a key or a shape. `storage.local` for what must survive a restart,
 * `storage.session` for the guard's volatile state, which PLAN.md §10 wants lost on
 * restart. The 10 MB `local` quota is enough: no `unlimitedStorage`.
 *
 * **Adding a migration.** Every item starts at `version: 1`. When a stored shape changes,
 * bump that item's version and add the function that turns the old value into the new one:
 *
 * ```ts
 * defineVersioned<Settings>('local:settings', DEFAULT_SETTINGS, {
 *   version: 2,
 *   migrations: { 2: (old) => ({ ...(old as SettingsV1), newField: 0 }) },
 * });
 * ```
 *
 * The stored version lives in the item's metadata (`<key>$`) and missing migrations run in
 * order when the extension updates, so a user who skips a release is migrated step by step.
 *
 * **Direct `browser.storage` wrapper (not `wxt/utils/storage`).** Implements the exact subset
 * this extension uses (`getValue`, `setValue`, `watch`, batched reads/writes, and `<key>$`
 * versioned migrations) with identical storage layout, avoiding pulling `@wxt-dev/storage` and
 * `superlock` (~24 KB raw / ~6 KB gzip) into both the background worker and side panel.
 *
 * **The value you read is not yours to mutate.** The fallbacks are shared objects, so
 * every write goes through the helpers below, which build a new value instead of editing
 * the one they read.
 */

import { pruneArchiveEntries, sweepActivity } from '../core/archive';
import type { GroupProposal } from '../core/cluster';
import { keepKey } from '../core/scoring';
import { pruneYouTubeCache } from '../core/youtube';
import type {
  ActivityStore,
  ArchivedTab,
  ForegroundPeriod,
  GuardExemption,
  GuardMode,
  GuardState,
  Keeps,
  Settings,
  TabActivity,
  YouTubeDurationCache,
  YouTubeDurationEntry,
} from '../core/types';
import {
  ARCHIVE_CAP,
  DEFAULT_GUARD_SETTINGS,
  DEFAULT_GUARD_STATE,
  DEFAULT_KEEP_MS,
  DEFAULT_MATCH_OPTIONS,
  DEFAULT_SETTINGS,
  EXEMPTION_TTL_MS,
} from '../core/types';

/** `<area>:<key>`, the two storage areas PLAN.md §10 uses. */
export type StorageItemKey = `${'local' | 'session'}:${string}`;

/** One typed storage key: its fallback-aware read/write and `onChanged` watcher. */
export interface StorageItem<T> {
  readonly key: StorageItemKey;
  readonly name: string;
  readonly fallback: T;
  getValue(): Promise<T>;
  setValue(value: T): Promise<void>;
  watch(callback: (newValue: T) => void): () => void;
}

function defineItem<T>(key: StorageItemKey, fallback: T): StorageItem<T> {
  const [areaName, name] = key.split(':') as ['local' | 'session', string];
  const area = () => browser.storage[areaName];

  return {
    key,
    name,
    fallback,
    async getValue() {
      return ((await area().get(name))[name] as T | undefined) ?? fallback;
    },
    async setValue(value) {
      await (value == null ? area().remove(name) : area().set({ [name]: value as unknown }));
    },
    watch(callback) {
      const listener = (
        changes: Record<string, { readonly newValue?: unknown }>,
        changedArea: string,
      ): void => {
        if (changedArea === areaName && name in changes) {
          callback((changes[name]?.newValue ?? fallback) as T);
        }
      };
      browser.storage.onChanged.addListener(listener);
      return () => {
        browser.storage.onChanged.removeListener(listener);
      };
    },
  };
}

/** Reads multiple `local:` items in a single `browser.storage.local.get` IPC call. */
async function readLocalBatch(items: readonly StorageItem<unknown>[]): Promise<unknown[]> {
  const raw = await browser.storage.local.get(items.map((item) => item.name));
  return items.map((item) => raw[item.name] ?? item.fallback);
}

/** `Record<tabId, TabActivity>`, what the tracker remembers (PLAN.md §6.1). */
export const activityItem = /*#__PURE__*/ defineItem<ActivityStore>('local:activity', {});

/** Normalized URL → when the keep runs out, `null` for "Sempre". */
export const keepsItem = /*#__PURE__*/ defineItem<Keeps>('local:keeps', {});

/** "Siti protetti" (PLAN.md §4.6): domain patterns such as `*.atlassian.net`. */
export const protectedDomainsItem = /*#__PURE__*/ defineItem<string[]>(
  'local:protectedDomains',
  [],
);

/** The closed tabs, newest first, capped at `ARCHIVE_CAP`. Write with `addToArchive`. */
export const archiveItem = /*#__PURE__*/ defineItem<ArchivedTab[]>('local:archive', []);

/** Read with `readSettings`, which fills in the keys an older release did not store. */
export const settingsItem = /*#__PURE__*/ defineItem<Settings>('local:settings', DEFAULT_SETTINGS);

/** The duplicate whitelist, as raw patterns, exactly as the user wrote them. */
export const duplicateWhitelistItem = /*#__PURE__*/ defineItem<string[]>(
  'local:duplicateWhitelist',
  [],
);

/**
 * Whether the first-run screen of PLAN.md §17 has been answered.
 *
 * An item of its own and not a setting: it is not something §4.6 offers to change, and keeping it
 * out of `Settings` leaves "the stored settings are the user's choices" true (docs/DECISIONS.md
 * M6.2). `false` for a profile that has never seen it, which is what a fresh install reads.
 */
export const onboardedItem = /*#__PURE__*/ defineItem<boolean>('local:onboarded', false);

/**
 * Which tab the foreground clock is running for, `null` when no window has focus.
 *
 * `storage.session`, because a period belongs to this run of the browser: it must outlive
 * the service worker (invariant 6) and must not outlive the browser, or a restart would
 * charge a tab for the night.
 */
export const foregroundItem = /*#__PURE__*/ defineItem<ForegroundPeriod | null>(
  'session:foreground',
  null,
);

/** The guard's volatile state. `storage.session` is cleared when the browser restarts. */
export const guardStateItem = /*#__PURE__*/ defineItem<GuardState>('session:guardState', {
  ...DEFAULT_GUARD_STATE,
  exemptions: [],
});

/**
 * The most recent on-device AI window proposal from the side panel or background autopilot.
 *
 * Stored in `storage.local` (paired with `local:aiProposalSignature`) so extension reloads and
 * updates do not wipe a valid plan and trigger a multi-minute cold `LanguageModel.create()`.
 * Every consumer validates live tab IDs, site keys, and titles against `aiProposalSignatureItem`,
 * so stale plans from a previous browser restart are automatically ignored.
 */
export const aiProposalItem = /*#__PURE__*/ defineItem<GroupProposal | null>(
  'local:aiProposal',
  null,
);

/** Per-tab content signature (tab IDs + hosts + titles) that `aiProposalItem` was generated for. */
export const aiProposalSignatureItem = /*#__PURE__*/ defineItem<string>(
  'local:aiProposalSignature',
  '',
);

/**
 * Timestamp (ms epoch) until which an on-device AI prompt is currently running in either the
 * side panel or background service worker, preventing both contexts from competing on the GPU.
 */
export const aiBusyUntilItem = /*#__PURE__*/ defineItem<number>('session:aiBusyUntil', 0);

/**
 * Timestamp (ms epoch) until which background AI refreshes cool down after a failure,
 * stored in `storage.session` so MV3 service worker restarts never trigger retry storms.
 */
export const aiBgCooldownUntilItem = /*#__PURE__*/ defineItem<number>(
  'session:aiBgCooldownUntil',
  0,
);

/** Timestamp (ms epoch) until which background `autoOrganize` pauses after the user clicks
 * Undo on a window organization, so autopilot does not immediately re-organize the tabs
 * without touching the user's persisted `autoOrganize` setting.
 */
export const organizeSnoozeUntilItem = /*#__PURE__*/ defineItem<number>(
  'session:organizeSnoozeUntil',
  0,
);

/** Timestamp (ms epoch) of the last periodic Autopilot check for liked YouTube videos. */
export const ytLikedCheckedAtItem = /*#__PURE__*/ defineItem<number>('session:ytLikedCheckedAt', 0);

/** Timestamp (ms epoch) until which YouTube network fetches pause after a rate-limit or redirect block. */
export const ytBlockedUntilItem = /*#__PURE__*/ defineItem<number>('session:ytBlockedUntil', 0);

/** Tab IDs opened in the background from another tab (Ctrl+click, middle-click, etc.) in this session. */
export const bgOpenedTabsItem = /*#__PURE__*/ defineItem<number[]>('session:bgOpenedTabs', []);

/** Tab IDs manually dragged/reordered by the user in this session. */
export const manualMovedTabsItem = /*#__PURE__*/ defineItem<number[]>(
  'session:manualMovedTabs',
  [],
);

/** Tracks extension-initiated tab moves (`token -> expiry ms`) across contexts so `onMoved`/`onAttached` ignore them. */
export const extMoveGuardItem = /*#__PURE__*/ defineItem<Record<string, number>>(
  'session:extMoveGuard',
  {},
);

/**
 * Local cache of YouTube video durations (`videoId` → `{ seconds, fetchedAt }`), populated
 * only when the user opts into YouTube duration sorting so each video is fetched at most once.
 */
export const ytDurationsItem = /*#__PURE__*/ defineItem<YouTubeDurationCache>(
  'local:ytDurations',
  {},
);

/**
 * One read-modify-write at a time per key, coordinated across extension contexts (background
 * service worker and side panel) via the Web Locks API (`navigator.locks`) when supported,
 * falling back to an in-process promise queue in test/non-DOM environments.
 *
 * Because the browser automatically releases a Web Lock if its owning context terminates or
 * closes mid-operation, a closed side panel can never deadlock the background worker.
 */
const queues = new Map<string, Promise<unknown>>();

/** Narrow Web Locks signature compatible across DOM lib versions (avoids `Promise<Promise<T>>`). */
interface WebLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
  request<T>(
    name: string,
    options: { readonly ifAvailable: boolean },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T>;
}

function webLocks(): WebLockManager | undefined {
  return typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
    ? (navigator.locks as unknown as WebLockManager)
    : undefined;
}

function serialize<T>(
  key: StorageItemKey,
  action: () => Promise<T>,
  localOnly = false,
): Promise<T> {
  const locks = localOnly ? undefined : webLocks();
  if (locks !== undefined) return locks.request(`td:storage:${key}`, () => action());
  const next = (queues.get(key) ?? Promise.resolve()).then(action, action);
  queues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

function editItem<T, R = void>(
  item: StorageItem<T>,
  fn: (current: T) => { readonly next?: T; readonly result: R } | undefined,
  localOnly = false,
): Promise<R> {
  return serialize(
    item.key,
    async () => {
      const outcome = fn(await item.getValue());
      if (outcome === undefined) return undefined as R;
      if (outcome.next !== undefined) await item.setValue(outcome.next);
      return outcome.result;
    },
    localOnly,
  );
}

const AI_LOCK_NAME = 'td:on-device-ai';
const YT_LOCK_NAME = 'td:youtube-fetch';
const AI_CONTROL_CHANNEL = 'td:ai-control';

async function withNamedLock<T>(
  name: string,
  ifAvailable: boolean,
  action: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  const locks = webLocks();
  if (locks !== undefined) {
    return locks.request(name, { ifAvailable }, async (lock) => {
      if (lock === null) return { acquired: false as const };
      return { acquired: true as const, value: await action() };
    });
  }
  return { acquired: true, value: await action() };
}

/**
 * Coordinates exclusive access to Chrome's on-device AI (`LanguageModel`) across the side panel
 * and the background service worker using the Web Locks API. With `ifAvailable: true`, the
 * background autopilot immediately skips when another context is already using the GPU, and
 * closing the side panel mid-run automatically releases the lock without waiting on a TTL.
 */
export function withAiLock<T>(
  ifAvailable: boolean,
  action: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  return withNamedLock(AI_LOCK_NAME, ifAvailable, action);
}

/**
 * Serializes optional YouTube network fetches across the side panel and background service worker
 * so both contexts never race and double-fetch the same YouTube watch pages simultaneously.
 */
export function withYouTubeLock<T>(
  ifAvailable: boolean,
  action: () => Promise<T>,
): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
  return withNamedLock(YT_LOCK_NAME, ifAvailable, action);
}

/**
 * Signals any background on-device AI run in the service worker to abort and release the GPU
 * lock immediately when the user starts an interactive AI run in the side panel.
 */
export function preemptBackgroundAi(): void {
  try {
    const channel = new BroadcastChannel(AI_CONTROL_CHANNEL);
    channel.postMessage('preempt');
    channel.close();
  } catch {
    // Ignore environments where BroadcastChannel is absent or restricted.
  }
}

/**
 * Subscribes to foreground preemption requests from the side panel so background AI inference
 * aborts its session immediately instead of holding `td:on-device-ai` for up to 90 s.
 */
export function onBackgroundAiPreempt(listener: () => void): () => void {
  try {
    const channel = new BroadcastChannel(AI_CONTROL_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if (event.data === 'preempt') listener();
    };
    return () => {
      channel.close();
    };
  } catch {
    return () => undefined;
  }
}

function mergeSettings(stored: Partial<Settings> | null | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    guard: { ...DEFAULT_GUARD_SETTINGS, ...stored?.guard },
    match: { ...DEFAULT_MATCH_OPTIONS, ...stored?.match },
  };
}

function filterActiveKeeps(stored: Keeps, now: number): Keeps {
  const active: Keeps = {};
  for (const [key, until] of Object.entries(stored)) {
    if (!isExpired(until, now)) active[key] = until;
  }
  return active;
}

/**
 * The whole settings object, with every default filled in.
 *
 * A release that adds a setting finds the objects older releases stored without it, so
 * the defaults are merged in on every read rather than through a migration per field.
 * The result is a fresh object: the caller may edit it and hand it back to `saveSettings`.
 */
export async function readSettings(): Promise<Settings> {
  return mergeSettings(await settingsItem.getValue());
}

/** Everything `scoreTabs` reads from `storage.local`, fetched in a single batched IPC call. */
export interface ScoringStoreSnapshot {
  readonly activity: ActivityStore;
  readonly settings: Settings;
  readonly keeps: Keeps;
  readonly protectedSites: readonly string[];
  readonly whitelist: readonly string[];
}

export async function readScoringStore(now: number): Promise<ScoringStoreSnapshot> {
  const values = await readLocalBatch([
    activityItem,
    settingsItem,
    keepsItem,
    protectedDomainsItem,
    duplicateWhitelistItem,
  ]);
  return {
    activity: values[0] as ActivityStore,
    settings: mergeSettings(values[1] as Partial<Settings> | undefined),
    keeps: filterActiveKeeps(values[2] as Keeps, now),
    protectedSites: values[3] as string[],
    whitelist: values[4] as string[],
  };
}

/**
 * The four non-settings scoring inputs from `storage.local`, fetched in one batched IPC call
 * after a fast-path `readSettings()` check (used by `badge.ts` and `autopilot.ts` so disabled
 * features never deserialize the activity store).
 */
export async function readScoringInputs(
  now: number,
): Promise<Omit<ScoringStoreSnapshot, 'settings'>> {
  const values = await readLocalBatch([
    activityItem,
    keepsItem,
    protectedDomainsItem,
    duplicateWhitelistItem,
  ]);
  return {
    activity: values[0] as ActivityStore,
    keeps: filterActiveKeeps(values[1] as Keeps, now),
    protectedSites: values[2] as string[],
    whitelist: values[3] as string[],
  };
}

/** Settings + duplicate whitelist in one batched `storage.local.get` IPC call for `guard.ts`. */
export async function readSettingsAndWhitelist(): Promise<{
  readonly settings: Settings;
  readonly whitelist: readonly string[];
}> {
  const values = await readLocalBatch([settingsItem, duplicateWhitelistItem]);
  return {
    settings: mergeSettings(values[0] as Partial<Settings> | undefined),
    whitelist: values[1] as string[],
  };
}

/** Reads the cached AI proposal and its tab signature in one batched IPC call. */
export async function readAiProposalState(): Promise<{
  readonly proposal: GroupProposal | null;
  readonly signature: string;
}> {
  const values = await readLocalBatch([aiProposalItem, aiProposalSignatureItem]);
  return {
    proposal: values[0] as GroupProposal | null,
    signature: values[1] as string,
  };
}

/** Writes the cached AI proposal and its tab signature in one atomic batched IPC call. */
export async function saveAiProposalState(
  proposal: GroupProposal | null,
  signature: string,
): Promise<void> {
  await browser.storage.local.set({
    [aiProposalItem.name]: proposal,
    [aiProposalSignatureItem.name]: signature,
  });
}

/** Reads the local cache of YouTube video durations. */
export function readYouTubeDurations(): Promise<YouTubeDurationCache> {
  return ytDurationsItem.getValue();
}

/** Merges newly fetched YouTube durations into `local:ytDurations`, pruning expired/excess entries. */
export function mergeYouTubeDurations(
  updates: Readonly<Record<string, YouTubeDurationEntry>>,
  now: number,
): Promise<YouTubeDurationCache> {
  return editItem(ytDurationsItem, (stored) => {
    const next = pruneYouTubeCache({ ...stored, ...updates }, now);
    return { next, result: next };
  });
}

/** Clears the local YouTube duration cache (e.g. when the user disables the feature). */
export function clearYouTubeDurations(): Promise<void> {
  return serialize(ytDurationsItem.key, () => ytDurationsItem.setValue({}));
}

/** Reads a session tab-ID list as a set, serialized behind any in-flight update. */
export function readTabIdSet(item: StorageItem<number[]>): Promise<ReadonlySet<number>> {
  return editItem(item, (stored) => ({ result: new Set(stored) }));
}

/** Serialized read-modify-write for a session tab-ID list; skips writes when `change` returns `false`. */
export function updateTabIdSet(
  item: StorageItem<number[]>,
  change: (ids: Set<number>) => boolean,
): Promise<void> {
  return editItem(item, (stored) => {
    const ids = new Set(stored);
    return change(ids) ? { next: [...ids], result: undefined } : undefined;
  });
}

/** Reads the combined set of session-protected tab IDs enabled by `settings` (or `undefined`). */
export async function readExcludedOrganizeTabIds(
  settings: Pick<Settings, 'skipBackgroundOpenedTabs' | 'skipManuallyMovedTabs'>,
): Promise<ReadonlySet<number> | undefined> {
  const items = [
    ...(settings.skipBackgroundOpenedTabs ? [bgOpenedTabsItem] : []),
    ...(settings.skipManuallyMovedTabs ? [manualMovedTabsItem] : []),
  ];
  return items.length === 0
    ? undefined
    : new Set((await Promise.all(items.map(readTabIdSet))).flatMap((s) => [...s]));
}

export const EXT_MOVE_GRACE_MS = 400;
const EXT_MOVE_CTX = Math.random().toString(36).slice(2, 6);
let extMoveSeq = 0;

/**
 * Wraps extension-initiated tab moves/grouping so `tabs.onMoved`/`tabs.onAttached` ignore them
 * while genuine user drags remain detected immediately after `EXT_MOVE_GRACE_MS`.
 */
export async function withExtensionMoves<T>(action: () => Promise<T>): Promise<T> {
  const token = `${EXT_MOVE_CTX}${++extMoveSeq}`;
  const mark = (ttl: number) =>
    editItem(extMoveGuardItem, (cur) => {
      const at = Date.now();
      const next: Record<string, number> = { [token]: at + ttl };
      for (const [k, u] of Object.entries(cur)) if (k !== token && u > at) next[k] = u;
      return { next, result: undefined };
    }).catch(() => undefined);
  await mark(15_000);
  try {
    return await action();
  } finally {
    await mark(EXT_MOVE_GRACE_MS);
  }
}

/**
 * Records `tabId` in `session:manualMovedTabs` only if no extension move was active at `at`,
 * serialized on `manualMovedTabsItem.key` so reads and `onRemoved` strictly follow it.
 */
export function recordManualMoveIfUser(tabId: number, at: number): Promise<void> {
  return serialize(manualMovedTabsItem.key, async () => {
    const guard = await extMoveGuardItem.getValue().catch(() => ({}));
    if (Object.values(guard).some((u) => u > at)) return;
    const ids = new Set(await manualMovedTabsItem.getValue());
    if (!ids.has(tabId)) await manualMovedTabsItem.setValue([...ids, tabId]);
  });
}

/** Stores the settings as one value, serialized so rapid updates never clobber each other. */
export function saveSettings(next: Settings): Promise<void> {
  return serialize(settingsItem.key, () => settingsItem.setValue(next));
}

/**
 * Serialized read-modify-write for `local:settings`: two toggles clicked back to back
 * (e.g. "By topic" and "Use the on-device AI") always observe each other's write.
 */
export function updateSettings(change: (current: Settings) => Settings): Promise<Settings> {
  return editItem(settingsItem, (raw) => {
    const current = mergeSettings(raw);
    const next = change(current);
    return { next: next === current ? undefined : next, result: next };
  });
}

/**
 * Archives a whole action's tabs in **one** write (PLAN.md §10), newest first.
 *
 * The batch keeps the order it was given and goes in front of everything older. Over
 * `ARCHIVE_CAP` the oldest entries are dropped, which is the FIFO cap of §10.
 */
export function addToArchive(entries: readonly ArchivedTab[]): Promise<void> {
  return editItem(archiveItem, (stored) =>
    entries.length === 0
      ? undefined
      : { next: [...entries, ...stored].slice(0, ARCHIVE_CAP), result: undefined },
  );
}

/** The whole archive, newest first: what the Archive view lists (PLAN.md §4.5). */
export function readArchive(): Promise<readonly ArchivedTab[]> {
  return archiveItem.getValue();
}

/** Removes entries by `ArchivedTab.id`, in one write: a restore ends here (PLAN.md §9). */
export function removeFromArchive(ids: readonly string[]): Promise<void> {
  return editItem(archiveItem, (stored) => {
    if (ids.length === 0) return undefined;
    const wanted = new Set(ids);
    const kept = stored.filter((entry) => !wanted.has(entry.id));
    return kept.length === stored.length ? undefined : { next: kept, result: undefined };
  });
}

/**
 * "Svuota archivio" (PLAN.md §4.5), in one write.
 *
 * It writes even when the archive is already empty, unlike the helpers above: the view
 * asked a question and got an answer, and the `onChanged` that follows is what tells the
 * panel the answer was carried out.
 */
export function emptyArchive(): Promise<void> {
  return serialize(archiveItem.key, () => archiveItem.setValue([]));
}

/**
 * Drops the archive entries past retention or past the cap, in one write, and says how
 * many went.
 *
 * The `archive` third of the 6 h cleanup of PLAN.md §10. What to keep is
 * `pruneArchiveEntries`' answer: this only reads, writes and counts.
 */
export function pruneArchive(now: number, retentionDays: number): Promise<number> {
  return editItem(archiveItem, (stored) => {
    const { kept, dropped } = pruneArchiveEntries(stored, { now, retentionDays });
    return { next: dropped > 0 ? [...kept] : undefined, result: dropped };
  });
}

/**
 * Drops the activity records of tabs that are no longer open, in one write, and says how
 * many went.
 *
 * The `activity` third of the 6 h cleanup of PLAN.md §10. `openTabIds` comes from the
 * caller rather than from `tabs.query` here, so this stays one read and one write of one
 * key, and the caller decides the moment both halves describe.
 */
export function pruneActivity(openTabIds: readonly number[]): Promise<number> {
  // `local:activity` is written exclusively by the background worker (`tracker.ts` + `cleanup.ts`),
  // so in-process serialization avoids `navigator.locks` Mojo IPC contention on high-frequency tab events.
  return editItem(
    activityItem,
    (stored) => {
      const { kept, dropped } = sweepActivity(stored, openTabIds);
      return { next: dropped > 0 ? kept : undefined, result: dropped };
    },
    true,
  );
}

/**
 * Applies a set of per-tab activity updates/deletions on top of the latest stored `local:activity`
 * under the same in-process queue as `pruneActivity`, so incremental tracker flushes never
 * resurrect pruned tabs or clobber concurrent writes.
 */
export function patchActivity(
  changes: ReadonlyMap<number, TabActivity | undefined>,
): Promise<ActivityStore> {
  return editItem(
    activityItem,
    (stored) => {
      const next: ActivityStore = { ...stored };
      for (const [tabId, record] of changes) {
        if (record === undefined) delete next[tabId];
        else next[tabId] = record;
      }
      return { next, result: next };
    },
    true,
  );
}

/** Replaces `local:activity` atomically under the activity queue (startup / install rebuild). */
export function replaceActivity(next: ActivityStore): Promise<void> {
  return serialize(activityItem.key, () => activityItem.setValue(next), true);
}

/** A keep is over when its moment has come: the scoring reads it the same way. */
function isExpired(until: number | null, now: number): boolean {
  return until !== null && until <= now;
}

/**
 * "Mantieni" (PLAN.md §9): `durationMs` defaults to the 7 days of §6.4, `null` is "Sempre".
 *
 * The URL is keyed with `keepKey`, never with the user's comparison options, so changing
 * one of those settings cannot silently forget a keep (DECISIONS, M1.6).
 */
export function addKeep(
  url: string,
  now: number,
  durationMs: number | null = DEFAULT_KEEP_MS,
): Promise<void> {
  return editItem(keepsItem, (stored) => ({
    next: { ...stored, [keepKey(url)]: durationMs === null ? null : now + durationMs },
    result: undefined,
  }));
}

/** Forgets a keep, whether it had expired or not. */
export function removeKeep(url: string): Promise<void> {
  return editItem(keepsItem, (stored) => {
    const key = keepKey(url);
    if (!(key in stored)) return undefined;
    const next = { ...stored };
    delete next[key];
    return { next, result: undefined };
  });
}

/** The keeps still standing at `now`. A read never writes: `pruneKeeps` does that. */
export async function readKeeps(now: number): Promise<Keeps> {
  return filterActiveKeeps(await keepsItem.getValue(), now);
}

export async function isKept(url: string, now: number): Promise<boolean> {
  const stored = await keepsItem.getValue();
  const key = keepKey(url);
  return key in stored && !isExpired(stored[key] ?? null, now);
}

/**
 * Drops the expired keeps in one write and says how many went.
 *
 * The `keeps` third of the 6 h cleanup of PLAN.md §10, called — with `pruneArchive` and
 * `pruneActivity` — from `entrypoints/background/cleanup.ts`.
 */
export function pruneKeeps(now: number): Promise<number> {
  return editItem(keepsItem, (stored) => {
    const next = filterActiveKeeps(stored, now);
    const dropped = Object.keys(stored).length - Object.keys(next).length;
    return { next: dropped > 0 ? next : undefined, result: dropped };
  });
}

function updateGuardState(change: (state: GuardState) => GuardState): Promise<void> {
  return editItem(guardStateItem, (state) => ({ next: change(state), result: undefined }));
}

/** A tab the guard must leave alone, by id or by URL (PLAN.md §8.6). */
export type ExemptionTarget = Pick<GuardExemption, 'tabId' | 'url'>;

/**
 * Exempts a whole action's tabs in **one** write, for `EXEMPTION_TTL_MS` by default
 * (PLAN.md §8.6).
 *
 * An undo of twenty tabs is one action and must cost one write, like the archive's
 * (PLAN.md §10). The same write drops the exemptions that have already run out, so the
 * set cannot grow without an alarm to collect it.
 */
export function addExemptions(
  targets: readonly ExemptionTarget[],
  now: number,
  ttlMs: number = EXEMPTION_TTL_MS,
): Promise<void> {
  if (targets.length === 0) return Promise.resolve();
  return updateGuardState((state) => ({
    ...state,
    exemptions: [
      ...state.exemptions.filter((e) => e.until > now),
      ...targets.map((target) => ({ ...target, until: now + ttlMs })),
    ],
  }));
}

/** Exempts one tab the extension itself opened or restored (PLAN.md §8.6). */
export function addExemption(
  target: ExemptionTarget,
  now: number,
  ttlMs: number = EXEMPTION_TTL_MS,
): Promise<void> {
  return addExemptions([target], now, ttlMs);
}

function appendUnique(
  item: typeof protectedDomainsItem,
  raw: string,
  ignoreCase: boolean,
): Promise<void> {
  const norm = (s: string) => (ignoreCase ? s.trim().toLowerCase() : s.trim());
  const wanted = norm(raw);
  return editItem(item, (stored) =>
    wanted === '' || stored.some((e) => norm(e) === wanted)
      ? undefined
      : { next: [...stored, wanted], result: undefined },
  );
}

/**
 * "Protect site" (PLAN.md §9): the domain joins "Siti protetti", once.
 *
 * Stored trimmed and lower-cased, which is how `core/scoring.ts` compares the list
 * against a host; a domain already in it is not written again, so pressing the row's menu
 * item twice costs one write.
 */
export function addProtectedDomain(domain: string): Promise<void> {
  return appendUnique(protectedDomainsItem, domain, true);
}

/**
 * "Consenti duplicati per questo sito" (PLAN.md §4.1): one pattern joins the duplicate
 * whitelist, once.
 *
 * Stored **exactly as it was given**, unlike a protected domain: a whitelist line is
 * matched case-sensitively and may be a regular expression (`core/patterns.ts`), so
 * lower-casing it here would change what it matches. Only the surrounding spaces go, and
 * a pattern already in the list is not written again — pressing the menu item twice on
 * the same site costs one write.
 */
export function addDuplicateWhitelistPattern(pattern: string): Promise<void> {
  return appendUnique(duplicateWhitelistItem, pattern, false);
}

/**
 * The guard's whole volatile state: the pause, the grace period, the exemptions and the
 * last automatic close, in one read.
 *
 * The live guard needs all four on every event it evaluates (PLAN.md §8.2), and they are
 * one stored object, so asking for them separately would be four reads for one answer.
 */
export function readGuardState(): Promise<GuardState> {
  return guardStateItem.getValue();
}

/**
 * "In pausa" (PLAN.md §8.1): nothing closes until `until`, and the mode the user was in is
 * written down next to it.
 *
 * **The stored mode is not touched.** Writing `off` into the settings and putting the old
 * value back later would be a pause that outlives the browser: `storage.session` is cleared
 * by a restart while `storage.local` is not, so a restart during a pause would leave the
 * guard off for good, with nothing left to say why. The pause is therefore a deadline the
 * guard reads, and `resumeMode` is only what the icon menu shows ("torna a: …").
 */
export function pauseGuard(until: number, resumeMode: GuardMode): Promise<void> {
  return updateGuardState((state) => ({ ...state, pausedUntil: until, resumeMode }));
}

/** The end of a pause, whether the alarm brought it or the user did (PLAN.md §8.1). */
export function resumeGuard(): Promise<void> {
  return updateGuardState((state) => {
    const next = { ...state };
    delete next.pausedUntil;
    delete next.resumeMode;
    return next;
  });
}

/** The start-up grace period of PLAN.md §8.6 begins: no automatic close before `until`. */
export function startGuardGrace(until: number): Promise<void> {
  return updateGuardState((state) => ({ ...state, graceUntil: until }));
}

/**
 * Which archive entry the last automatic close wrote, for "Riapri l'ultimo duplicato
 * chiuso" (PLAN.md §8.5).
 *
 * Only the guard knows which of the entries in the archive was its own, and only the one
 * most recent matters: the menu item reopens the last tab, not a history.
 */
export function rememberAutoClosed(archiveId: string): Promise<void> {
  return updateGuardState((state) => ({ ...state, lastAutoClosedId: archiveId }));
}

/** The exemptions still standing at `now`. */
export async function readExemptions(now: number): Promise<GuardExemption[]> {
  return (await guardStateItem.getValue()).exemptions.filter((e) => e.until > now);
}

/**
 * Whether the guard must leave this tab alone.
 *
 * The id and the URL are two ways of recognising the same tab, so either is enough: a
 * restored tab gets a new id, and a tab that navigated keeps its id. URLs are compared
 * with `keepKey`, like every other store keyed by URL.
 */
export async function isExempt(target: ExemptionTarget, now: number): Promise<boolean> {
  const exemptions = await readExemptions(now);
  const url = target.url === undefined ? undefined : keepKey(target.url);
  return exemptions.some(
    (exemption) =>
      (exemption.tabId !== undefined && exemption.tabId === target.tabId) ||
      (exemption.url !== undefined && url !== undefined && keepKey(exemption.url) === url),
  );
}
