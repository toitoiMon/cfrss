/**
 * RSS/Atom feed parser for Cloudflare Workers.
 * Implements a lightweight string-based XML parser (no DOMParser available in Workers).
 * Supports RSS 2.0 and Atom 1.0 formats.
 * Includes parallel feed refresh with timeout and fault tolerance.
 *
 * Validates: Requirements 14.1, 14.2, 14.3, 14.4
 */

import type { Subscription } from '../types';
import { XMLValidator } from 'fast-xml-parser';
import { decodeHtmlEntities } from '../utils/entities';

// Keep the historical export surface of this module intact.
export { decodeHtmlEntities };

// === Types ===

export interface ParsedArticle {
  title: string;
  author: string;
  publishedAt: string;    // ISO 8601
  summary: string;
  htmlContent: string;    // Feed HTML; may be only a summary
  sourceUrl: string;      // Link to original article
}

export interface FeedRefreshSuccess {
  subscriptionId: string;
  articles: ParsedArticle[];
  warnings?: string[];
}

export interface FeedRefreshFailure {
  subscriptionId: string;
  subscriptionTitle: string;
  error: string;
  reason?: FeedErrorKind;
}

export interface RefreshResult {
  successes: FeedRefreshSuccess[];
  failures: FeedRefreshFailure[];
}

export interface ParsedFeedResult {
  feedTitle: string;
  articles: ParsedArticle[];
  warnings?: string[];
}

// === Main Parser ===

/**
 * Parse an RSS 2.0 or Atom 1.0 XML feed into structured article data.
 * Auto-detects the feed format based on root element.
 */
export interface FeedParseOptions {
  /** Strict mode is used by both network entry points. */
  strict?: boolean;
  excludedUrls?: ReadonlySet<string>;
  maxArticles?: number;
  contentBudgetBytes?: number;
}

export type FeedErrorKind = 'network_error' | 'http_error' | 'timeout' | 'parse_error' | 'resource_limit';
export class FeedError extends Error {
  constructor(readonly kind: FeedErrorKind, message: string) {
    super(message);
    this.name = 'FeedError';
  }
}

export function parseFeed(xml: string, options: FeedParseOptions = {}): ParsedFeedResult {
  if (options.strict) {
    // CDATA is opaque XML text: its HTML need not be re-scanned by the XML
    // validator. Keep surrounding structure and unclosed CDATA for validation.
    const structure = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
    if (/<!DOCTYPE\b/i.test(structure)) throw new FeedError('parse_error', 'Parse error: DTD is not supported');
    const validation = XMLValidator.validate(structure);
    if (validation !== true) throw new FeedError('parse_error', 'Parse error: malformed XML');
  }
  xml = normalizeAtomPrefixes(xml);
  // Only accept a feed as the document root, not a <feed> hidden in an HTML page.
  const root = xml.replace(/^\uFEFF/, '').replace(/<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->/g, '').trimStart();
  let result: ParsedFeedResult;
  if (/^<rss[\s>]/i.test(root)) {
    if (options.strict && !/<channel(?:\s|>)/i.test(root)) {
      throw new FeedError('parse_error', 'Parse error: RSS channel is missing');
    }
    result = parseRSS(xml, options);
  } else if (/^<feed[\s>]/i.test(root)) {
    result = parseAtom(xml, options);
  } else {
    if (options.strict) throw new FeedError('parse_error', 'Parse error: response is not an RSS or Atom feed');
    return { feedTitle: '', articles: [] };
  }
  return result;
}

/** Normalize declared Atom prefixes, without rewriting CDATA or comments. */
function normalizeAtomPrefixes(xml: string): string {
  const markup = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  const prefixes = [...markup.matchAll(/xmlns:([\w.-]+)\s*=\s*["']http:\/\/www\.w3\.org\/2005\/Atom["']/g)]
    .map((m) => escapeRegex(m[1]));
  if (!prefixes.length) return xml;
  const tags = new RegExp(`<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<!--[\\s\\S]*?-->|(</?)(?:${prefixes.join('|')}):([\\w.-]+)(?=[\\s/>])`, 'g');
  return xml.replace(tags, (whole, open, name) => open ? open + name : whole);
}

/** Select recent, valid, unseen entries before decoding their potentially large bodies.
 * The 256 KiB target never cuts an article. A single complete entry may use up to
 * 1 MiB. Existing URLs are skipped before this budget so later refreshes progress.
 */
function parseEntries(entries: string[], atom: boolean, options: FeedParseOptions): Pick<ParsedFeedResult, 'articles' | 'warnings'> {
  const parse = atom ? parseAtomEntry : parseRSSItem;
  if (!options.strict) return { articles: entries.map(parse) };
  const warnings: string[] = [];
  let invalidEntries = 0;
  const candidates = entries.map((xml) => {
    const url = atom ? extractAtomLink(xml) : extractTextContent(xml, 'link');
    const date = atom
      ? extractTextContent(xml, 'published') || extractTextContent(xml, 'updated')
      : extractTextContent(xml, 'pubDate') || extractNamespacedTextContent(xml, 'dc:date');
    return { xml, url, date: Date.parse(date) || 0 };
  }).filter(({ url, xml }) => {
    let valid = false;
    try { valid = /^https?:$/.test(new URL(url).protocol) && !!extractTextContent(xml, 'title').trim(); }
    catch { /* not an importable article link */ }
    if (!valid) invalidEntries++;
    return valid && !options.excludedUrls?.has(url);
  }).sort((a, b) => b.date - a.date);
  if (invalidEntries) warnings.push('Some entries lack valid HTTP(S) article links or titles and were skipped.');
  const articles: ParsedArticle[] = [];
  const seen = new Set<string>();
  const budget = options.contentBudgetBytes ?? PARSE_TARGET_BYTES;
  let used = 0;
  for (const candidate of candidates) {
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    if (articles.length >= (options.maxArticles ?? MAX_ARTICLES_PER_REFRESH)) {
      warnings.push('Article limit reached; remaining unseen entries will be considered on the next refresh.');
      break;
    }
    const size = new TextEncoder().encode(candidate.xml).byteLength;
    if (size > MAX_ENTRY_SIZE_BYTES) {
      warnings.push('An entry exceeds the 1 MiB safety limit and was skipped.');
      continue;
    }
    if (used + size > budget && articles.length) {
      warnings.push('Content budget reached at a complete article boundary; refresh again to continue.');
      break;
    }
    articles.push(parse(candidate.xml));
    used += size;
  }
  return { articles, warnings };
}

// === RSS 2.0 Parser ===

function parseRSS(xml: string, options: FeedParseOptions): ParsedFeedResult {
  // Extract channel content
  const channelContent = extractTagContent(xml, 'channel');
  if (!channelContent) {
    return { feedTitle: '', articles: [] };
  }

  // Extract feed title from channel
  const feedTitle = extractTextContent(channelContent, 'title');

  // Extract items
  const items = extractAllTags(channelContent, 'item');
  return { feedTitle, ...parseEntries(items, false, options) };
}

function parseRSSItem(itemXml: string): ParsedArticle {
  const title = extractTextContent(itemXml, 'title');
  const link = extractTextContent(itemXml, 'link');

  // Author: prefer dc:creator, fallback to author
  const author = normalizeAuthor(
    extractNamespacedTextContent(itemXml, 'dc:creator')
    || extractTextContent(itemXml, 'author')
  );

  // Prefer pubDate, then dc:date; normalize RFC 2822 / ISO dates without losing the offset.
  const pubDate = decodeHtmlEntities(extractTextContent(itemXml, 'pubDate')
    || extractNamespacedTextContent(itemXml, 'dc:date'));
  const publishedAt = pubDate ? rfc2822ToISO8601(pubDate) : '';

  // Summary: description
  const summary = extractHtmlContent(itemXml, 'description');

  // Full content: content:encoded
  const htmlContent = extractHtmlContent(itemXml, 'content:encoded') || summary;

  return {
    title,
    author,
    publishedAt,
    summary,
    htmlContent,
    sourceUrl: link,
  };
}

// === Atom 1.0 Parser ===

function parseAtom(xml: string, options: FeedParseOptions): ParsedFeedResult {
  // Extract feed-level content (everything before the first <entry>)
  const feedTitle = extractTextContent(xml, 'title');

  // Extract entries
  const entries = extractAllTags(xml, 'entry');
  return { feedTitle, ...parseEntries(entries, true, options) };
}

function parseAtomEntry(entryXml: string): ParsedArticle {
  const title = extractTextContent(entryXml, 'title');

  // Link: <link href="..."/> or <link href="..." rel="alternate"/>
  const sourceUrl = extractAtomLink(entryXml);

  // Author: <author> may be a plain string (RSS) or an Atom person construct
  // holding <name>/<email>/<uri> children — normalize to a flat display name.
  const author = normalizeAuthor(extractTagContent(entryXml, 'author') ?? '');

  // Date: prefer <published>, fallback to <updated> (already ISO 8601)
  const published = extractTextContent(entryXml, 'published');
  const updated = extractTextContent(entryXml, 'updated');
  const publishedAt = decodeHtmlEntities(published || updated || '');

  // Summary
  const summary = extractHtmlContent(entryXml, 'summary');

  // Content
  const htmlContent = extractHtmlContent(entryXml, 'content') || summary;

  return {
    title,
    author,
    publishedAt,
    summary,
    htmlContent,
    sourceUrl,
  };
}

/**
 * Extract the href from the first <link> element in Atom.
 * Handles both self-closing <link href="..." /> and <link href="...">text</link>.
 */
function extractAtomLink(xml: string): string {
  // Match <link ... href="..." ... /> or <link ... href="..." ...>
  const linkRegex = /<link\b([^>]*?)(?:\/>|>[^<]*<\/link>)/gi;
  let match: RegExpExecArray | null;
  let alternateHref = '';
  let firstHref = '';

  while ((match = linkRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const href = extractAttribute(attrs, 'href');
    if (!href) continue;

    if (!firstHref) {
      firstHref = href;
    }

    const rel = extractAttribute(attrs, 'rel');
    if (rel === 'alternate' || !rel) {
      alternateHref = href;
      break;
    }
  }

  return alternateHref || firstHref;
}

// === XML Utility Functions ===

/** XML unescaping is applied once, and never inside CDATA. HTML entities must
 * remain encoded until the browser/HTML sanitizer parses the resulting HTML. */
function extractHtmlContent(xml: string, tagName: string): string {
  const raw = extractTagContent(xml, tagName)?.trim() ?? '';
  return raw.startsWith('<![CDATA[') ? stripCDATA(raw) : decodeXMLEntities(raw);
}

/**
 * Extract the text content of the first occurrence of a tag.
 * Handles CDATA sections and nested content.
 */
function extractTextContent(xml: string, tagName: string): string {
  // Try to find opening and closing tags
  const content = extractTagContent(xml, tagName);
  if (content === null) {
    return '';
  }

  // Strip CDATA wrapper if present
  const stripped = stripCDATA(content);
  // Decode XML entities
  return decodeXMLEntities(stripped.trim());
}

/**
 * Extract content between opening and closing tags (raw inner content).
 * Returns null if tag not found.
 */
function extractTagContent(xml: string, tagName: string): string | null {
  return tagContents(xml, tagName).next().value ?? null;
}

/**
 * Extract text content for namespaced tags (e.g., dc:creator, content:encoded).
 * These need special handling because the colon is part of the tag name.
 */
function extractNamespacedTextContent(xml: string, tagName: string): string {
  const escapedTag = escapeRegex(tagName);
  const regex = new RegExp(
    `<${escapedTag}(?:\\b[^>]*)?>([\\s\\S]*?)</${escapedTag}>`,
    'i'
  );

  const match = regex.exec(xml);
  if (!match) return '';

  const content = stripCDATA(match[1]);
  return decodeXMLEntities(content.trim());
}

/**
 * Extract all occurrences of a specific tag and return their full inner content.
 */
function extractAllTags(xml: string, tagName: string): string[] {
  return Array.from(tagContents(xml, tagName));
}

function* tagContents(xml: string, tagName: string): Generator<string> {
  const tag = escapeRegex(tagName);
  const tokens = new RegExp(`<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<!--[\\s\\S]*?-->|<(/?)${tag}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
  let depth = 0;
  let start = 0;
  for (const match of xml.matchAll(tokens)) {
    if (match[0].startsWith('<!')) continue;
    if (match[1]) {
      if (depth && --depth === 0) yield xml.slice(start, match.index);
    } else if (!match[0].endsWith('/>')) {
      if (depth++ === 0) start = match.index + match[0].length;
    } else if (depth === 0) {
      yield '';
    }
  }
}

/**
 * Reduce a raw author value to a plain-text display name.
 *
 * RSS exposes `<author>` as an email-like string ("a@b.com (Jane Doe)") while
 * Atom uses a person construct (`<author><name>Jane</name><email>…</email>`).
 * Storing the construct verbatim leaks raw markup into the UI, so this helper
 * prefers the child `<name>` when present and otherwise flattens the text.
 */
export function normalizeAuthor(raw: string): string {
  if (!raw) return '';

  const value = String(raw).replace(/<!\[CDATA\[|\]\]>/g, '').trim();

  // Atom person construct: prefer the <name> child, then <email>.
  let text = '';
  for (const field of ['name', 'email']) {
    const inner = extractNamespacedTextContent(value, field);
    if (inner) {
      text = inner;
      break;
    }
  }

  // No recognized child: keep only the text before the first sibling tag so a
  // collapsed construct does not become "Ibrahim Badr Product Manager Search".
  if (!text) {
    text = /^\s*<[a-z]/i.test(value) ? value.split(/<[a-z/][^>]*>/i)[0] : value;
  }

  text = decodeHtmlEntities(stripCDATA(text))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Unwrap "author@example.com (Jane Doe)" → "Jane Doe".
  const wrapped = /^\S+@\S+\.\S+\s*\(([^)]+)\)\s*$/.exec(text);
  if (wrapped) text = wrapped[1].trim();

  return text;
}

/**
 * Extract the value of a specific attribute from an attribute string.
 */
function extractAttribute(attrString: string, attrName: string): string {  const regex = new RegExp(`${escapeRegex(attrName)}\\s*=\\s*["']([^"']*?)["']`, 'i');
  const match = regex.exec(attrString);
  if (!match) return '';
  return decodeXMLEntities(match[1]);
}

/**
 * Strip CDATA wrapper from content.
 */
function stripCDATA(content: string): string {
  const cdataRegex = /^<!\[CDATA\[([\s\S]*?)\]\]>$/;
  const match = cdataRegex.exec(content.trim());
  if (match) {
    return match[1];
  }
  return content;
}

/**
 * Decode common XML entities. Delegates to the shared single-pass decoder so
 * `&amp;lt;` stays the literal text `&lt;` instead of being decoded twice.
 */
function decodeXMLEntities(str: string): string {
  return decodeHtmlEntities(str);
}

/**
 * Escape special regex characters in a string.
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// === Date Conversion ===

/**
 * Convert RFC 2822 date string to ISO 8601 format.
 * Example: "Mon, 15 Jan 2024 08:30:00 GMT" → "2024-01-15T08:30:00.000Z"
 */
export function rfc2822ToISO8601(dateStr: string): string {
  if (!dateStr || dateStr.trim().length === 0) {
    return '';
  }

  const trimmed = dateStr.trim();

  // Try parsing with Date constructor (handles most RFC 2822 formats)
  const date = new Date(trimmed);
  if (!isNaN(date.getTime())) {
    return date.toISOString();
  }

  // If Date constructor fails, return the original string
  return trimmed;
}

// Entity decoding now lives in `src/utils/entities.ts` so every parser shares
// the same single-pass implementation (see that file for the double-unescaping
// rationale). `decodeHtmlEntities` is imported at the top of this module.

// === Parallel Feed Refresh ===

/** Default timeout per feed in milliseconds (15 seconds). */
const FEED_FETCH_TIMEOUT_MS = 15_000;

/** Maximum feed body size. Oversized feeds exhaust the Worker's memory/CPU
 *  budget (Cloudflare error 1102), so they are rejected as a typed failure. */
const MAX_FEED_SIZE_BYTES = 5 * 1024 * 1024;

/** Work per subscription is bounded by unseen article count and complete-entry size. */
export const MAX_ARTICLES_PER_REFRESH = 10;
const PARSE_TARGET_BYTES = 256 * 1024;
const MAX_ENTRY_SIZE_BYTES = 1024 * 1024;
export const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*';

/**
 * User agents tried in order when fetching a feed.
 *
 * The two profiles cover opposite failure modes, so neither alone is enough:
 *  - `generic` wins on Microsoft's own blogs (blogs.microsoft.com,
 *    blogs.windows.com), which started serving 403 when the request carries a
 *    browser UA — they treat a browser string as automated traffic.
 *  - `browser` is the escape hatch for sites that reject unidentifiable
 *    clients outright.
 * Measured across all 42 production subscriptions: 34 pass with either, 2
 * (the Microsoft blogs) pass only with `generic`, and none pass only with
 * `browser`. `generic` therefore goes first — it fixes the Microsoft feeds on
 * the first attempt and costs nothing on the rest.
 */
export const FETCH_USER_AGENTS: readonly string[] = [
  'CFRSS/1.0 (+https://github.com/ituff/cfrss)',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
];

/** Status codes that indicate UA-based blocking, i.e. a retry may succeed. */
const UA_RETRY_STATUSES = new Set([401, 403, 406, 429]);

class RetryWithNextAgent extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'RetryWithNextAgent';
  }
}

async function fetchFeedWithAgent(
  url: string,
  userAgent: string,
  timeoutMs: number,
  options: FeedParseOptions
): Promise<ParsedFeedResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': userAgent,
        Accept: FEED_ACCEPT,
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      // A UA-block signal is worth retrying with another profile; anything
      // else (404, 500, …) is a real server-side problem.
      if (UA_RETRY_STATUSES.has(response.status)) {
        throw new RetryWithNextAgent(response.status);
      }
      throw new FeedError('http_error', `HTTP ${response.status}: ${response.statusText}`);
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (declaredLength > MAX_FEED_SIZE_BYTES) {
      await response.body?.cancel();
      throw new FeedError('resource_limit', `Feed too large: ${declaredLength} bytes (limit ${MAX_FEED_SIZE_BYTES})`);
    }

    // Stream-read with a hard cap so oversized bodies can't exhaust the Worker
    const reader = response.body?.getReader();
    if (!reader) {
      throw new FeedError('parse_error', 'Parse error: empty response body');
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FEED_SIZE_BYTES) {
        controller.abort();
        throw new FeedError('resource_limit', `Feed too large: exceeds ${MAX_FEED_SIZE_BYTES} bytes`);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const xml = new TextDecoder().decode(merged);
    try {
      return parseFeed(xml, { ...options, strict: true });
    } catch (error) {
      if (error instanceof FeedError) throw error;
      throw new FeedError('parse_error', 'Parse error: unsupported or invalid feed content');
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new FeedError('timeout', `Timeout after ${timeoutMs}ms`);
    }
    if (error instanceof FeedError || error instanceof RetryWithNextAgent) throw error;
    throw new FeedError('network_error', error instanceof Error ? error.message : 'Network error');
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetch a single feed with a timeout via AbortController and a hard size cap.
 * Walks FETCH_USER_AGENTS in order, retrying only on UA-block statuses, and
 * returns the parsed articles or throws on failure.
 */
export async function fetchParsedFeed(url: string, timeoutMs: number = FEED_FETCH_TIMEOUT_MS, options: FeedParseOptions = {}): Promise<ParsedFeedResult> {
  let lastBlocked: number | null = null;

  for (const userAgent of FETCH_USER_AGENTS) {
    try {
      return await fetchFeedWithAgent(url, userAgent, timeoutMs, options);
    } catch (error: unknown) {
      if (error instanceof RetryWithNextAgent) {
        lastBlocked = error.status;
        continue;
      }
      throw error;
    }
  }

  // Every profile was rejected — report the block rather than a bare "HTTP 403".
  throw new FeedError('http_error', `HTTP ${lastBlocked}: blocked for all ${FETCH_USER_AGENTS.length} user agents`);
}

/** Compatibility wrapper for article-only consumers. */
export async function fetchSingleFeed(url: string, timeoutMs: number = FEED_FETCH_TIMEOUT_MS): Promise<ParsedArticle[]> {
  return (await fetchParsedFeed(url, timeoutMs)).articles;
}

/**
 * Refresh all feeds concurrently using Promise.allSettled.
 * Each feed is fetched with a 15-second timeout.
 * If a feed fails, it is added to the failures array without blocking others.
 *
 * Validates: Requirements 14.3, 14.4
 */
export async function refreshAllFeeds(
  subscriptions: Subscription[],
  timeoutMs: number = FEED_FETCH_TIMEOUT_MS,
  excludedUrls: ReadonlySet<string> = new Set()
): Promise<RefreshResult> {
  const results = await Promise.allSettled(
    subscriptions.map(async (sub) => {
      const parsed = await fetchParsedFeed(sub.url, timeoutMs, { excludedUrls });
      return { subscriptionId: sub.id, articles: parsed.articles, warnings: parsed.warnings };
    })
  );

  const successes: FeedRefreshSuccess[] = [];
  const failures: FeedRefreshFailure[] = [];

  results.forEach((result, index) => {
    const sub = subscriptions[index];
    if (result.status === 'fulfilled') {
      successes.push(result.value);
    } else {
      const errorMessage = result.reason instanceof Error
        ? result.reason.message
        : String(result.reason);
      failures.push({
        subscriptionId: sub.id,
        subscriptionTitle: sub.title,
        error: errorMessage,
        reason: result.reason instanceof FeedError ? result.reason.kind : 'network_error',
      });
    }
  });

  return { successes, failures };
}
