/**
 * The decision behind an automatic duplicate close: given the tab that just appeared or
 * navigated, and the tabs that might be duplicates of it, which one closes and what
 * happens to the one that stays (PLAN.md §8.4).
 *
 * Pure, and the only part of the guard that is (TASKS.md §2.4): `now`, the settings, the
 * session state and the compiled whitelist all come in through `ctx`, so every row of
 * §8.4's table is a unit test and not a browser session. The background
 * (`entrypoints/background/guard.ts`, M3b.2) owns the events, the index, the queue and
 * the API calls; it asks this function *whether* to close and obeys the answer.
 *
 * What "duplicate" means and which of two duplicates wins are **not** decided here:
 * `duplicateKey` and `compareKeepPriority` of `core/duplicates.ts` answer both, once, for
 * Declutter and for the guard alike (TASKS.md §2.9). This module adds the two things that
 * are the guard's own: the exit filters of §8.4.1 and §8.6 — the cases where closing a tab
 * by itself would be wrong — and the action that follows a close (§8.4.4).
 *
 * The shape of the answer is deliberately small. A resolution names two tab ids and an
 * intention; it never holds a `TabInfo`, so it cannot go stale between the decision and
 * the `tabs.remove` that carries it out, and the caller re-reads the tab it is about to
 * touch (§8.6: "Tab closed in the meantime").
 */

import { canonicalUrl, classify } from './classify';
import {
  compareKeepPriority,
  chooseTabToKeep,
  duplicateKey,
  duplicateOptions,
  findDuplicateSets,
  tabUrl,
  type KeepContext,
} from './duplicates';
import type { GuardAfterAction, GuardExemption, MatchOptions, TabInfo } from './types';

/**
 * Everything the decision needs beyond the tabs, on top of what choosing between two
 * duplicates already needed (`KeepContext`: the guard settings, the ages the tracker
 * remembers, which tabs navigated, the focused window).
 *
 * Extending `KeepContext` is what lets this be handed straight to `compareKeepPriority`,
 * so the tab the guard closes and the tab Declutter would have kept cannot drift apart.
 *
 * `activeTabIds` of §8.4's sketch is not here: `TabInfo.active` already carries it, and
 * the rule that reads it (§8.4.3.2) needs to know not whether a tab is active but whether
 * it *navigated* while active, which is `KeepContext.navigatedTabIds` (docs/DECISIONS.md).
 */
export interface GuardContext extends KeepContext {
  /** ms epoch, injected: the pause, the grace period and the exemptions all expire. */
  readonly now: number;
  /** How URLs are compared (PLAN.md §8.3). Joined to the guard flags by `duplicateOptions`. */
  readonly match: MatchOptions;
  /** `GuardState.pausedUntil`: while it is in the future, nothing closes (PLAN.md §8.1). */
  readonly pausedUntil?: number;
  /**
   * ms epoch before which no automatic close may happen: the 15 s after `runtime.onStartup`,
   * where a restored session is full of duplicates the user did not create (PLAN.md §8.6).
   * Absent means no grace period is running.
   */
  readonly autoClosesAllowedFrom?: number;
  /**
   * Tabs the extension itself opened or restored, by id and by URL, each with its own
   * expiry (PLAN.md §8.6). The guard ignores them: undoing a close and having the guard
   * immediately redo it would make "Annulla" a no-op.
   */
  readonly exemptions?: readonly GuardExemption[];
  /**
   * The compiled duplicate whitelist, `patterns.compile(...).match` (PLAN.md §8.3). Takes
   * the tab's raw URL, not its key. Compiled by the caller and kept, because the guard runs
   * on every navigation; a line that did not compile is already absent from it, which is
   * how an invalid regular expression ends up ignored rather than fatal.
   */
  readonly isWhitelisted?: (url: string) => boolean;
  /** The extension's own origin, so its pages are recognized as such (`classify`). */
  readonly ownOrigin?: string;
}

/** What the background should do, once (PLAN.md §8.4). */
export interface DuplicateResolution {
  /** The tab to close. It goes to the archive with the reason `duplicate-auto` (§8.4.5). */
  readonly closeTabId: number;
  /** The tab that stays. */
  readonly keepTabId: number;
  /** What to do to the kept tab afterwards (§8.4.4). */
  readonly after: GuardAfterAction;
  /** Present only for "Più vecchia ricaricata": the URL to load in the kept tab (§8.4.3.4). */
  readonly reloadKeptWith?: string;
}

/** One close of "Chiudi tutti i duplicati" (PLAN.md §8.7): a tab goes, another stays. */
export interface DuplicateSweep {
  /** The tab to close. It goes to the archive with the reason `duplicate-manual`. */
  readonly closeTabId: number;
  /** The tab of the same set that stays. */
  readonly keepTabId: number;
}

/**
 * Whether a tab is exempt right now: an exemption matches by tab id or by URL, and only
 * until it expires (`EXEMPTION_TTL_MS`). An entry with neither field matches nothing.
 */
function isExempt(tab: TabInfo, url: string, ctx: GuardContext): boolean {
  return (ctx.exemptions ?? []).some(
    (e) => e.until > ctx.now && (e.tabId === tab.id || (e.url !== undefined && e.url === url)),
  );
}

/**
 * Whether the guard may close a tab showing this URL at all (PLAN.md §8.4.1).
 */
function isGuardedUrl(url: string, ctx: GuardContext): boolean {
  const type = classify({ url }, { ownOrigin: ctx.ownOrigin });
  if (type === 'browser-internal' || type === 'own') return false;
  if (type === 'blank') return !ctx.settings.ignoreEmptyTabs && canonicalUrl(url) === 'about:blank';
  return type !== 'auth' || !ctx.settings.ignoreAuthPages;
}

/**
 * Whether `trigger` and one of `candidates` are duplicates that justify a close, and if
 * so which of the two goes (PLAN.md §8.4).
 */
export function resolveDuplicate(
  trigger: TabInfo,
  candidates: readonly TabInfo[],
  ctx: GuardContext,
): DuplicateResolution | null {
  const { settings } = ctx;
  if (
    settings.mode !== 'auto' ||
    (ctx.pausedUntil ?? 0) > ctx.now ||
    ctx.now < (ctx.autoClosesAllowedFrom ?? 0) ||
    trigger.incognito ||
    trigger.hidden
  ) {
    return null;
  }

  const triggerUrl = tabUrl(trigger);
  if (
    triggerUrl === '' ||
    ctx.isWhitelisted?.(triggerUrl) ||
    !isGuardedUrl(triggerUrl, ctx) ||
    isExempt(trigger, triggerUrl, ctx)
  ) {
    return null;
  }

  const options = duplicateOptions({ match: ctx.match, guard: settings });
  const key = duplicateKey(triggerUrl, options, trigger.cookieStoreId);
  const sameWindowOnly = settings.scope === 'window';
  const sameKey = candidates.filter((tab) => {
    if (tab.id === trigger.id || tab.hidden || tab.incognito) return false;
    if (sameWindowOnly && tab.windowId !== trigger.windowId) return false;
    const url = tabUrl(tab);
    return (
      url !== '' &&
      !ctx.isWhitelisted?.(url) &&
      !isExempt(tab, url, ctx) &&
      duplicateKey(url, options, tab.cookieStoreId) === key
    );
  });
  if (sameKey.length === 0) return null;

  const newlyCreated = !ctx.navigatedTabIds?.has(trigger.id);
  if (
    settings.allowIntentionalDuplicates &&
    newlyCreated &&
    trigger.url !== '' &&
    trigger.openerTabId !== undefined &&
    sameKey.some((tab) => tab.windowId === trigger.windowId && tab.index === trigger.index - 1)
  ) {
    return null;
  }

  const best = chooseTabToKeep(sameKey, ctx) as TabInfo;
  const triggerWins = compareKeepPriority(trigger, best, ctx) < 0;
  const keep = triggerWins ? trigger : best;
  const closed = triggerWins ? best : trigger;

  const keepRaw = keep.url !== '' ? keep.url : (keep.pendingUrl ?? '');
  const reloadKeptWith =
    settings.keep === 'oldest-reloaded' && keep.id !== trigger.id && keepRaw !== triggerUrl
      ? triggerUrl
      : undefined;

  return {
    closeTabId: closed.id,
    keepTabId: keep.id,
    after:
      settings.after === 'none' || (closed.id === trigger.id && newlyCreated && !trigger.active)
        ? 'none'
        : settings.after,
    ...(reloadKeptWith !== undefined ? { reloadKeptWith } : {}),
  };
}

/**
 * Every close "Chiudi tutti i duplicati" would make, over the whole tab list (PLAN.md §8.7).
 */
export function resolveAllDuplicates(
  tabs: readonly TabInfo[],
  ctx: GuardContext,
): readonly DuplicateSweep[] {
  const options = duplicateOptions({ match: ctx.match, guard: ctx.settings });
  const closable = tabs.filter((tab) => {
    if (tab.incognito) return false;
    const url = tabUrl(tab);
    return url !== '' && isGuardedUrl(url, ctx) && !isExempt(tab, url, ctx);
  });

  const sweeps: DuplicateSweep[] = [];
  for (const set of findDuplicateSets(closable, options, ctx.isWhitelisted ?? (() => false))) {
    const groups: (readonly TabInfo[])[] =
      ctx.settings.scope !== 'window'
        ? [set.tabs]
        : (() => {
            const byWindow = new Map<number, TabInfo[]>();
            for (const tab of set.tabs) {
              const g = byWindow.get(tab.windowId);
              if (g === undefined) byWindow.set(tab.windowId, [tab]);
              else g.push(tab);
            }
            return [...byWindow.values()].filter((g) => g.length > 1);
          })();
    for (const group of groups) {
      const keep = chooseTabToKeep(group, ctx) as TabInfo;
      for (const tab of group) {
        if (tab.id !== keep.id) sweeps.push({ closeTabId: tab.id, keepTabId: keep.id });
      }
    }
  }
  return sweeps;
}
