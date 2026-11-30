/**
 * The Organize view's state (PLAN.md §4.4): what the preview proposes for the chosen
 * scope, when it follows the browser and when it stops.
 *
 * The edits themselves are pure and are covered in `tests/unit/organize.test.ts`; what is
 * here is the part that is signals — §4.3's "Raggruppa" handing a selection over, the
 * draft following `state/tabs.ts` until the first edit, and a new question clearing the
 * edits made to the previous one.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabInfo } from '../../src/core/types';
import { DEFAULT_SETTINGS, NO_GROUP_ID } from '../../src/core/types';
import {
  bgOpenedTabIds,
  draft,
  focusedWindowYouTubeTabs,
  manualMovedTabIds,
  mode,
  movableTabs,
  options,
  organizeSelection,
  organizeWindowsWithAi,
  plannedTabs,
  rename,
  resetAiGrouping,
  saveWindowPlanGroups,
  scope,
  setMode,
  setOptions,
  setScope,
  sortCurrentWindowYouTube,
  windowPlan,
} from '../../src/entrypoints/sidepanel/state/organize';
import { bgOpenedTabsItem, manualMovedTabsItem } from '../../src/platform/storage';
import { brought, clearModeOverride } from '../../src/entrypoints/sidepanel/state/organize-request';
import { panelData, type PanelData } from '../../src/entrypoints/sidepanel/state/tabs';
import { view } from '../../src/entrypoints/sidepanel/state/view';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function tab(id: number, url: string, overrides: Partial<TabInfo> = {}): TabInfo {
  return {
    id,
    windowId: 1,
    index: id,
    url,
    title: `Tab ${String(id)}`,
    pinned: false,
    audible: false,
    active: false,
    discarded: false,
    hidden: false,
    groupId: NO_GROUP_ID,
    incognito: false,
    ...overrides,
  };
}

/** Three tabs on one site in window 1 and three on another in window 2. */
function tabs(): TabInfo[] {
  return [
    tab(1, 'https://github.com/one'),
    tab(2, 'https://github.com/two'),
    tab(3, 'https://github.com/three'),
    tab(4, 'https://figma.com/one', { windowId: 2 }),
    tab(5, 'https://figma.com/two', { windowId: 2 }),
    tab(6, 'https://figma.com/three', { windowId: 2 }),
  ];
}

function data(open: readonly TabInfo[]): PanelData {
  return {
    tabs: open,
    activity: {},
    settings: DEFAULT_SETTINGS,
    keeps: {},
    protectedSites: [],
    whitelist: [],
    bookmarks: new Set<string>(),
    focusedWindowId: 1,
    ownOrigin: 'chrome-extension://test',
    at: NOW,
  };
}

/** The signals are module state, shared by every test in the file. */
beforeEach(() => {
  resetAiGrouping();
  panelData.value = data(tabs());
  setScope('window');
  setMode('site');
  setOptions({ sortByGroup: false, collapse: false, leavePinnedOut: true, includeGrouped: false });
  brought.value = null;
  view.value = 'declutter';
});

describe('the proposal the preview starts from', () => {
  it('is the focused window for "Finestra corrente"', () => {
    expect(draft.value.groups.map((group) => group.key)).toEqual(['github.com']);
    expect(plannedTabs.value).toBe(3);
  });

  it('is every window for "Tutte le finestre"', () => {
    setScope('all');

    expect(draft.value.groups.map((group) => group.key)).toEqual(['github.com', 'figma.com']);
    expect(plannedTabs.value).toBe(6);
  });

  it('is empty before the first read comes back', () => {
    panelData.value = null;

    expect(draft.value.groups).toEqual([]);
    expect(plannedTabs.value).toBe(0);
  });

  it('follows the browser while nothing has been edited', () => {
    setScope('all');
    panelData.value = data([...tabs(), tab(7, 'https://github.com/four')]);

    expect(draft.value.groups[0]?.tabIds).toEqual([1, 2, 3, 7]);
  });
});

describe('§4.3\'s "Raggruppa"', () => {
  it('brings the selection over and opens the view', () => {
    organizeSelection([1, 2, 3, 4]);

    expect(view.value).toBe('organize');
    expect(scope.value).toBe('selection');
    expect(brought.value).toEqual([1, 2, 3, 4]);
    // Four tabs, but only three of one site: the thresholds of §7.1 still apply.
    expect(draft.value.groups.map((group) => group.key)).toEqual(['github.com']);
    expect(draft.value.ungrouped).toEqual([4]);
  });

  it('proposes nothing when the selection is too small to group', () => {
    organizeSelection([1, 2]);

    expect(draft.value.groups).toEqual([]);
  });
});

describe('the first edit', () => {
  it('pins the draft, so a tab opening elsewhere cannot move the rows', () => {
    rename('github.com', 'Codice');
    panelData.value = data([...tabs(), tab(7, 'https://github.com/four')]);

    expect(draft.value.groups[0]?.title).toBe('Codice');
    expect(draft.value.groups[0]?.tabIds).toEqual([1, 2, 3]);
  });

  it('is cleared by a new scope, mode or option, which are new questions', () => {
    rename('github.com', 'Codice');
    setScope('all');
    expect(draft.value.groups[0]?.title).toBe('GitHub');

    rename('github.com', 'Codice');
    setMode('topic');
    expect(mode.value).toBe('topic');
    expect(draft.value.groups.every((group) => group.title !== 'Codice')).toBe(true);

    setMode('site');
    rename('github.com', 'Codice');
    setOptions({ collapse: true });
    expect(options.value.collapse).toBe(true);
    expect(draft.value.groups[0]?.title).toBe('GitHub');
  });

  it('restores the persisted autoOrganizeMode ("topic") when reopening the panel', () => {
    panelData.value = {
      ...data(tabs()),
      settings: { ...DEFAULT_SETTINGS, autoOrganizeMode: 'topic' },
    };
    clearModeOverride();

    expect(mode.value).toBe('topic');
  });
});

describe('skipBackgroundOpenedTabs in Organize state', () => {
  it('excludes background-opened tabs from previews and passes excludedTabIds to organize/save/YouTube actions when enabled', async () => {
    const open = [
      tab(1, 'https://github.com/one'),
      tab(2, 'https://github.com/two'),
      tab(3, 'https://github.com/three'),
      tab(4, 'https://github.com/four'),
      tab(5, 'https://www.youtube.com/watch?v=AAAAAAAAAAA'),
      tab(6, 'https://www.youtube.com/watch?v=BBBBBBBBBBB'),
      tab(7, 'https://www.youtube.com/watch?v=CCCCCCCCCCC'),
    ];
    await bgOpenedTabsItem.setValue([2, 6]);
    bgOpenedTabIds.value = new Set([2, 6]);

    // Setting OFF: all tabs stay included in previews.
    panelData.value = {
      ...data(open),
      settings: { ...DEFAULT_SETTINGS, skipBackgroundOpenedTabs: false },
    };
    expect(draft.value.groups.find((g) => g.key === 'github.com')?.tabIds).toEqual([1, 2, 3, 4]);
    expect(movableTabs.value.map((t) => t.id)).toContain(2);
    expect(focusedWindowYouTubeTabs.value.map((t) => t.id)).toEqual([5, 6, 7]);

    // Setting ON: tabs 2 and 6 leave all previews and plans.
    panelData.value = {
      ...data(open),
      settings: { ...DEFAULT_SETTINGS, skipBackgroundOpenedTabs: true },
    };
    expect(draft.value.groups.find((g) => g.key === 'github.com')?.tabIds).toEqual([1, 3, 4]);
    expect(movableTabs.value.map((t) => t.id)).not.toContain(2);
    expect(movableTabs.value.map((t) => t.id)).not.toContain(6);
    expect(windowPlan.value.groups.flatMap((g) => g.tabIds)).not.toContain(2);
    expect(focusedWindowYouTubeTabs.value.map((t) => t.id)).toEqual([5, 7]);

    const organizeSpy = vi.fn(async () => ({ movedTabs: 0, ungroupedTabs: 0, windowsCount: 1 }));
    await organizeWindowsWithAi({
      windowMode: 'merge-windows',
      clusterMode: 'site',
      useTabGroups: false,
      useAi: false,
      focusedWindowId: 1,
      deps: { organize: organizeSpy },
    });
    expect(organizeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ excludedTabIds: new Set([2, 6]) }),
    );

    const saveSpy = vi.fn(async () => ({
      snapshot: [],
      groups: [],
      changedTabIds: [],
      skipped: 0,
    }));
    await saveWindowPlanGroups(
      [{ key: 'github.com', title: 'GitHub', color: 'blue', tabIds: [1, 3, 4] }],
      1,
      { save: saveSpy },
    );
    expect(saveSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ excludedTabIds: new Set([2, 6]) }),
    );

    const sortSpy = vi.fn(async () => ({ movedTabs: 0, videoCount: 2, knownCount: 2 }));
    await sortCurrentWindowYouTube('asc', 1, {
      resolveDurations: async () =>
        new Map([
          ['AAAAAAAAAAA', 300],
          ['CCCCCCCCCCC', 100],
        ]),
      sortWindow: sortSpy,
    });
    expect(sortSpy).toHaveBeenCalledWith(
      expect.objectContaining({ excludedTabIds: new Set([2, 6]) }),
    );
  });

  it('excludes manually moved tabs when skipManuallyMovedTabs is enabled and merges both exclusion sets when both are on', async () => {
    const open = [
      tab(1, 'https://github.com/one'),
      tab(2, 'https://github.com/two'),
      tab(3, 'https://github.com/three'),
      tab(4, 'https://github.com/four'),
      tab(5, 'https://www.youtube.com/watch?v=AAAAAAAAAAA'),
      tab(6, 'https://www.youtube.com/watch?v=BBBBBBBBBBB'),
    ];
    await bgOpenedTabsItem.setValue([2]);
    await manualMovedTabsItem.setValue([3, 6]);
    bgOpenedTabIds.value = new Set([2]);
    manualMovedTabIds.value = new Set([3, 6]);

    // Only skipManuallyMovedTabs ON: tabs 3 and 6 are excluded, tab 2 stays included.
    panelData.value = {
      ...data(open),
      settings: {
        ...DEFAULT_SETTINGS,
        skipBackgroundOpenedTabs: false,
        skipManuallyMovedTabs: true,
      },
    };
    expect(draft.value.groups.find((g) => g.key === 'github.com')?.tabIds).toEqual([1, 2, 4]);
    expect(movableTabs.value.map((t) => t.id)).toEqual([1, 2, 4, 5]);
    expect(focusedWindowYouTubeTabs.value.map((t) => t.id)).toEqual([5]);

    // Both options ON: union {2, 3, 6} is excluded from previews and passed to actions.
    panelData.value = {
      ...data(open),
      settings: {
        ...DEFAULT_SETTINGS,
        skipBackgroundOpenedTabs: true,
        skipManuallyMovedTabs: true,
      },
    };
    expect(movableTabs.value.map((t) => t.id)).toEqual([1, 4, 5]);
    const organizeSpy = vi.fn(async () => ({ movedTabs: 0, ungroupedTabs: 0, windowsCount: 1 }));
    await organizeWindowsWithAi({
      windowMode: 'merge-windows',
      clusterMode: 'site',
      useTabGroups: false,
      useAi: false,
      focusedWindowId: 1,
      deps: { organize: organizeSpy },
    });
    expect(organizeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ excludedTabIds: new Set([2, 3, 6]) }),
    );
  });
});
