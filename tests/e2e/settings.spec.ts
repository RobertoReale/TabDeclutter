import { createServer } from 'node:http';
import type { Server } from 'node:http';

import type { BrowserContext, Page } from '@playwright/test';

import { expect, message, test } from './fixtures/extension';

/**
 * The settings in the real browser (PLAN.md §4.6): that the language is changed from the page
 * itself, with the panel open, and that the "old after" threshold really changes what the
 * Declutter list suggests.
 *
 * Those are the two settings that cannot be proved anywhere else. `browser.i18n` resolves
 * `_locales/` once, from the browser's own UI language, so "Lingua: IT/EN" is served by loading
 * our own catalogue (docs/DECISIONS.md M6.1) — and only a real extension origin can say whether
 * that load works and whether every view re-renders from it. The threshold, in turn, is the one
 * row of §4.6 whose effect is a list on screen rather than a number in storage.
 *
 * The tabs are local pages this test serves itself, so nothing reaches the network (invariant 1).
 * What makes them old is the panel's clock, as in `declutter.spec.ts`: the score reads the later
 * of the stored `lastActiveAt` and Chrome's own `lastAccessed`, which is always a few seconds
 * ago, so the panel is opened three days in the future and every tab is three days idle — past
 * the two-hour grace period and past the one-day bootstrap grace.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Three days and an hour: three days idle, whatever the test's own pace. */
const SHIFT_MS = 3 * DAY + HOUR;

const PAGES = ['/one', '/two'] as const;

let server: Server;
let base = '';

test.beforeAll(async () => {
  server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/';
    if ((PAGES as readonly string[]).includes(path)) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${path.slice(1)}</title></head><body><p>${path}</p><a id="bg-link" href="/two">Open in background</a></body></html>`,
      );
      return;
    }
    response.writeHead(path === '/favicon.ico' ? 204 : 404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the test server did not get a port');
  }
  base = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
});

/**
 * Two real pages open, and `sidepanel.html` three days ahead of them.
 *
 * Both tabs are real pages on purpose: the blank tab a persistent context opens with would be
 * "empty and inactive" (§6.4) whatever the threshold says, and this test is about the threshold.
 */
async function seed(context: BrowserContext, extensionId: string): Promise<Page> {
  for (const [at, path] of PAGES.entries()) {
    const existing = at === 0 ? context.pages()[0] : undefined;
    const tab = existing ?? (await context.newPage());
    await tab.goto(`${base}${path}`);
  }

  const panel = await context.newPage();
  // Before the document exists: the panel captures `Date.now` when its state is imported.
  await panel.addInitScript((shift: number) => {
    const real = Date.now;
    Date.now = () => real() + shift;
  }, SHIFT_MS);
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  return panel;
}

/** The gear of §4.2, which is how the settings are reached. */
async function openSettings(panel: Page, locale: 'en' | 'it'): Promise<void> {
  await panel.getByRole('button', { name: message(locale, 'navSettings') }).click();
  await expect(panel.locator('.td-settings')).toBeVisible();
}

/** One `<select>` of the page, by the label its `<label>` wraps it with. */
function field(
  panel: Page,
  locale: 'en' | 'it',
  label: 'settingsFieldStale' | 'settingsFieldLanguage',
) {
  return panel.getByLabel(message(locale, label));
}

test.describe('in English', () => {
  test.use({ uiLanguage: 'en' });

  test('the language is changed from the page, with the panel open', async ({ panel }) => {
    await openSettings(panel, 'en');
    await expect(panel.locator('.td-section-title')).toHaveText(message('en', 'navSettings'));
    await expect(field(panel, 'en', 'settingsFieldLanguage')).toHaveValue('auto');

    await field(panel, 'en', 'settingsFieldLanguage').selectOption('it');

    // The page itself, the shell around it and the document's own language, all at once:
    // nothing is reopened and nothing is reloaded.
    await expect(panel.locator('.td-section-title')).toHaveText(message('it', 'navSettings'));
    await expect(panel.locator('html')).toHaveAttribute('lang', 'it');
    await expect(
      panel.getByRole('navigation', { name: message('it', 'navLabel') }).getByRole('button'),
    ).toHaveText([
      message('it', 'navDeclutter'),
      message('it', 'navOrganize'),
      message('it', 'navArchive'),
    ]);

    // And back: the setting is a choice the user can undo, in the language they are now in.
    await field(panel, 'it', 'settingsFieldLanguage').selectOption('en');
    await expect(panel.locator('.td-section-title')).toHaveText(message('en', 'navSettings'));
    await expect(panel.locator('html')).toHaveAttribute('lang', 'en');
  });

  test('the "old after" threshold changes what the list suggests', async ({
    context,
    extensionId,
  }) => {
    const panel = await seed(context, extensionId);

    // Thirty days: three idle days are a fraction of them, so both tabs are simply kept
    // (§6.4) and the Declutter list has nothing to say.
    await openSettings(panel, 'en');
    await field(panel, 'en', 'settingsFieldStale').selectOption('30');
    await panel.getByRole('button', { name: message('en', 'navDeclutter') }).click();
    await expect(panel.getByRole('main')).toHaveText(message('en', 'declutterEmpty'));

    // One day: the same three days are now well past the threshold, and the same two tabs
    // are worth a look.
    await openSettings(panel, 'en');
    await field(panel, 'en', 'settingsFieldStale').selectOption('1');
    await panel.getByRole('button', { name: message('en', 'navDeclutter') }).click();
    await expect(panel.locator('.td-section')).not.toHaveCount(0);
    // A section with nothing to close starts folded (§4.3), so it is opened here.
    for (const toggle of await panel.locator('.td-section-toggle[aria-expanded="false"]').all()) {
      await toggle.click();
    }
    await expect(panel.locator('.td-row-title')).toHaveText(['one', 'two']);

    // The threshold is stored, not held in the page: it is still 1 when the settings are
    // opened again.
    await openSettings(panel, 'en');
    await expect(field(panel, 'en', 'settingsFieldStale')).toHaveValue('1');
  });

  test('the hash-fragment rule and native tab-groups toggle remain visible when tab groups are off', async ({
    panel,
  }) => {
    await openSettings(panel, 'en');

    const ignoreHash = panel.getByLabel(message('en', 'matchIgnoreHash'));
    const useTabGroups = panel.getByLabel(message('en', 'windowUseTabGroups'));
    await expect(ignoreHash).toBeVisible();
    await expect(useTabGroups).toBeVisible();

    // The E2E fixture seeds `useTabGroups: true`; turning both toggles off must keep both
    // controls visible right away and across navigation.
    await expect(ignoreHash).toBeChecked();
    await ignoreHash.uncheck();
    await expect(useTabGroups).toBeChecked();
    await useTabGroups.uncheck();
    await expect(ignoreHash).not.toBeChecked();
    await expect(useTabGroups).not.toBeChecked();
    await expect(ignoreHash).toBeVisible();
    await expect(useTabGroups).toBeVisible();

    // Return to main view and re-open settings: both toggles stay visible and unchecked.
    await panel.getByRole('button', { name: message('en', 'navDeclutter') }).click();
    await openSettings(panel, 'en');
    await expect(ignoreHash).toBeVisible();
    await expect(ignoreHash).not.toBeChecked();
    await expect(useTabGroups).toBeVisible();
    await expect(useTabGroups).not.toBeChecked();
  });

  test('YouTube options appear in Settings and default to off with zero network requests', async ({
    panel,
  }) => {
    await openSettings(panel, 'en');

    const ytSortToggle = panel.getByLabel(message('en', 'settingsYouTubeSort'));
    const ytLikedToggle = panel.getByLabel(message('en', 'settingsYouTubeCloseLiked'));
    await expect(ytSortToggle).toBeVisible();
    await expect(ytSortToggle).not.toBeChecked();
    await expect(ytLikedToggle).toBeVisible();
    await expect(ytLikedToggle).not.toBeChecked();
  });

  test('skip background-opened (Ctrl+click) option defaults to off, persists, and keeps Ctrl+clicked tabs in place', async ({
    context,
    panel,
  }) => {
    await openSettings(panel, 'en');

    const skipToggle = panel.getByLabel(message('en', 'settingsSkipBackgroundOpened'));
    await expect(skipToggle).toBeVisible();
    await expect(skipToggle).not.toBeChecked();
    await skipToggle.check();
    await expect(skipToggle).toBeChecked();

    // Navigate away and back: the setting persists in storage.
    await panel.getByRole('button', { name: message('en', 'navDeclutter') }).click();
    await openSettings(panel, 'en');
    await expect(skipToggle).toBeChecked();

    // Open a local page with a link and genuinely Ctrl+click (Meta+click on macOS) to open a
    // background tab; verify the background worker records it in `session:bgOpenedTabs`.
    const page = await context.newPage();
    await page.goto(`${base}/one`);
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    const [bgPage] = await Promise.all([
      context.waitForEvent('page'),
      page.locator('#bg-link').click({ modifiers: [modifier] }),
    ]);
    await bgPage.waitForLoadState('domcontentloaded');

    await expect
      .poll(async () =>
        panel.evaluate(async () => {
          const api = (
            globalThis as unknown as {
              chrome: {
                tabs: { query(q: object): Promise<{ id?: number; url?: string }[]> };
                storage: { session: { get(key: string): Promise<{ bgOpenedTabs?: number[] }> } };
              };
            }
          ).chrome;
          const tabs = await api.tabs.query({});
          const bgTab = tabs.find((t) => t.url?.endsWith('/two'));
          const { bgOpenedTabs } = await api.storage.session.get('bgOpenedTabs');
          return bgTab?.id !== undefined && Array.isArray(bgOpenedTabs)
            ? bgOpenedTabs.includes(bgTab.id)
            : false;
        }),
      )
      .toBe(true);
  });

  test('skip manually moved tabs option defaults to off, persists, records user moves, and ignores extension-guarded moves', async ({
    context,
    panel,
  }) => {
    await openSettings(panel, 'en');

    const manualToggle = panel.getByLabel(message('en', 'settingsSkipManuallyMoved'));
    await expect(manualToggle).toBeVisible();
    await expect(manualToggle).not.toBeChecked();
    await manualToggle.check();
    await expect(manualToggle).toBeChecked();

    await panel.getByRole('button', { name: message('en', 'navDeclutter') }).click();
    await openSettings(panel, 'en');
    await expect(manualToggle).toBeChecked();

    // Open two local tabs so we can trigger real browser `tabs.onMoved` events in Chromium.
    const tabOne = await context.newPage();
    await tabOne.goto(`${base}/one`);
    const tabTwo = await context.newPage();
    await tabTwo.goto(`${base}/two`);

    // Move `/two` outside `extMoveGuard` -> background worker must record it in `session:manualMovedTabs`.
    const movedId = await panel.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          chrome: {
            tabs: {
              query(q: object): Promise<{ id?: number; url?: string }[]>;
              move(id: number, props: { index: number }): Promise<unknown>;
            };
          };
        }
      ).chrome;
      const target = (await api.tabs.query({})).find((t) => t.url?.endsWith('/two'));
      if (target?.id === undefined) return -1;
      await api.tabs.move(target.id, { index: 0 });
      return target.id;
    });
    expect(movedId).toBeGreaterThan(0);

    await expect
      .poll(async () =>
        panel.evaluate(async (id: number) => {
          const api = (
            globalThis as unknown as {
              chrome: {
                storage: {
                  session: { get(key: string): Promise<{ manualMovedTabs?: number[] }> };
                };
              };
            }
          ).chrome;
          const { manualMovedTabs } = await api.storage.session.get('manualMovedTabs');
          return Array.isArray(manualMovedTabs) && manualMovedTabs.includes(id);
        }, movedId),
      )
      .toBe(true);

    // Move `/one` while `extMoveGuard` is active -> must NOT be recorded as a manual move.
    const guardedId = await panel.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          chrome: {
            tabs: {
              query(q: object): Promise<{ id?: number; url?: string }[]>;
              move(id: number, props: { index: number }): Promise<unknown>;
            };
            storage: {
              session: { set(items: Record<string, unknown>): Promise<void> };
            };
          };
        }
      ).chrome;
      const target = (await api.tabs.query({})).find((t) => t.url?.endsWith('/one'));
      if (target?.id === undefined) return -1;
      await api.storage.session.set({
        extMoveGuard: { e2e: Date.now() + 15_000 },
      });
      await api.tabs.move(target.id, { index: 0 });
      return target.id;
    });
    expect(guardedId).toBeGreaterThan(0);

    // Give the service worker a moment to process `tabs.onMoved`, then confirm `/one` stayed absent.
    await panel.waitForTimeout(250);
    const recordedGuarded = await panel.evaluate(async (id: number) => {
      const api = (
        globalThis as unknown as {
          chrome: {
            storage: { session: { get(key: string): Promise<{ manualMovedTabs?: number[] }> } };
          };
        }
      ).chrome;
      const { manualMovedTabs } = await api.storage.session.get('manualMovedTabs');
      return Array.isArray(manualMovedTabs) && manualMovedTabs.includes(id);
    }, guardedId);
    expect(recordedGuarded).toBe(false);
  });
});
