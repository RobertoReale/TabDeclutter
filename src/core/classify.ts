/**
 * Page type classification (PLAN.md §6.3).
 *
 * What kind of page a tab is showing, decided from the URL and the title alone. No
 * content is ever read: there is no content script and no `host_permissions`
 * (TASKS.md §2.8), so this is all the evidence there is — and a title is untrusted
 * input, matched against patterns and never interpreted (TASKS.md §2.7).
 *
 * The class is one input of the score (PLAN.md §6.4): `search`, `auth`, `error` and
 * `browser-internal` are transient pages, `own` is a protection, `content` is the
 * default and says nothing. The lists live in `rules.ts`.
 */

import {
  AUTH_HOSTS,
  AUTH_PATH_TOKENS,
  BLANK_URLS,
  ERROR_TITLE_PATTERNS,
  INTERNAL_SCHEMES,
  MEDIA_EXTENSIONS,
  SEARCH_ENGINE_HOSTS,
  SEARCH_ENGINE_PATHS,
  SEARCH_QUERY_PARAMS,
  SITE_SEARCH_RULES,
} from './rules';
import { parseUrl, registrableDomain } from './url';

/**
 * The classes of PLAN.md §6.3, plus `own`.
 *
 * `own` is TabDeclutter's own panel and pages: §6.3 excludes them from
 * `browser-internal` and §6.4 protects them, so they need a name of their own
 * (docs/DECISIONS.md).
 */
export type PageType =
  'blank' | 'own' | 'browser-internal' | 'file' | 'media' | 'search' | 'auth' | 'error' | 'content';

/** What the classification cannot know from the tab itself. */
export interface ClassifyContext {
  /**
   * Where the extension's own pages live, as `browser.runtime.getURL('')` returns it
   * (`chrome-extension://<id>/`, `moz-extension://<uuid>/`). Injected, because the id
   * differs per browser and per installation and `src/core/` may not ask the browser
   * anything (TASKS.md §2.4). Without it an own page is just another extension page.
   */
  readonly ownOrigin?: string;
}

/** The part of a tab the classification looks at. */
export interface ClassifiableTab {
  /** The URL the tab is showing. A loading tab has none: pass `pendingUrl` instead. */
  readonly url: string;
  readonly title?: string;
}

function trimTrailingSlashes(text: string): string {
  let out = text;
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/** Lower-case, no query, no fragment, no trailing slash. */
export function canonicalUrl(url: string): string {
  const lower = url.trim().toLowerCase();
  const cut = lower.search(/[?#]/);
  return trimTrailingSlashes(cut === -1 ? lower : lower.slice(0, cut));
}

/** A new tab, an empty tab, or a tab whose URL we were not given (PLAN.md §6.3). */
export function isBlankUrl(url: string): boolean {
  const canonical = canonicalUrl(url);
  return canonical === '' || BLANK_URLS.includes(canonical);
}

/**
 * Whether `url` is one of the extension's own pages. `ownOrigin` is compared as a path
 * prefix, so another extension whose id merely starts with the same characters cannot
 * borrow the protection.
 */
export function isOwnPage(url: string, ownOrigin?: string): boolean {
  if (!ownOrigin?.trim()) return false;
  const base = canonicalUrl(ownOrigin);
  const candidate = canonicalUrl(url);
  return candidate === base || candidate.startsWith(`${base}/`);
}

/**
 * `pattern` against a host: a host matches itself and its subdomains, and `label.*`
 * matches that label under any public suffix (`google.*` → `google.co.uk`).
 */
function matchesHostPattern(pattern: string, host: string, domainOf: () => string | null): boolean {
  if (pattern.endsWith('.*')) {
    const domain = domainOf();
    return domain !== null && domain.split('.')[0] === pattern.slice(0, -2);
  }
  return host === pattern || host.endsWith(`.${pattern}`);
}

/** Lazy per-tab eTLD+1 cache so multi-pattern host checks pay one PSL lookup instead of many. */
function cachedDomainOf(host: string): () => string | null {
  let value: string | null | undefined;
  return () => (value === undefined ? (value = registrableDomain(host)) : value);
}

/** `prefix` against a path, by whole segments: `/s` matches `/s/x`, never `/sport`. */
function isPathUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isAuthParsed(parsed: URL, domainOf: () => string | null): boolean {
  if (AUTH_HOSTS.some((pattern) => matchesHostPattern(pattern, parsed.hostname, domainOf))) {
    return true;
  }
  const tokens = `-${parsed.pathname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}-`;
  return AUTH_PATH_TOKENS.some((token) => tokens.includes(`-${token}-`));
}

/** A sign-in, sign-out or redirection page (PLAN.md §6.3 "auth"). */
export function isAuthUrl(url: string): boolean {
  const parsed = parseUrl(url);
  return parsed !== null && isAuthParsed(parsed, cachedDomainOf(parsed.hostname));
}

/** A list of results, on a search engine or inside a known site (PLAN.md §6.3). */
function isSearchUrl(parsed: URL, domainOf: () => string | null): boolean {
  const host = parsed.hostname;
  const path = trimTrailingSlashes(parsed.pathname.toLowerCase());

  if (
    SEARCH_ENGINE_HOSTS.some((pattern) => matchesHostPattern(pattern, host, domainOf)) &&
    (SEARCH_ENGINE_PATHS.some((prefix) => isPathUnder(path, prefix)) ||
      (path === '/' && SEARCH_QUERY_PARAMS.some((name) => parsed.searchParams.has(name))))
  ) {
    return true;
  }

  return SITE_SEARCH_RULES.some(
    (rule) =>
      rule.hosts.some((pattern) => matchesHostPattern(pattern, host, domainOf)) &&
      rule.paths.some((prefix) => isPathUnder(path, prefix)),
  );
}

/**
 * Whether a title reads like a browser's or a server's error page, in English or in
 * Italian. Low confidence on purpose (PLAN.md §6.3): the scoring only ever uses it as a
 * secondary reason.
 */
export function looksLikeErrorTitle(title: string): boolean {
  return ERROR_TITLE_PATTERNS.some((pattern) => pattern.test(title));
}

/**
 * The class of the page a tab is showing (PLAN.md §6.3).
 */
export function classify(tab: ClassifiableTab, context: ClassifyContext = {}): PageType {
  const { url } = tab;

  if (isBlankUrl(url)) return 'blank';
  if (isOwnPage(url, context.ownOrigin)) return 'own';

  const protocol = (/^[a-z][a-z0-9+.-]*:/i.exec(url.trim())?.[0] ?? '').toLowerCase();
  if (INTERNAL_SCHEMES.includes(protocol)) return 'browser-internal';
  if (protocol === 'file:') return 'file';

  const parsed = parseUrl(url);
  if (parsed === null) return 'content';

  const last = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1).toLowerCase();
  const dot = last.lastIndexOf('.');
  if (dot > 0 && MEDIA_EXTENSIONS.includes(last.slice(dot))) return 'media';

  const domainOf = cachedDomainOf(parsed.hostname);
  if (isAuthParsed(parsed, domainOf)) return 'auth';
  if (isSearchUrl(parsed, domainOf)) return 'search';
  if (tab.title !== undefined && looksLikeErrorTitle(tab.title)) return 'error';

  return 'content';
}
