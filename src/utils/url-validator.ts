import { fetchParsedFeed, FeedError } from '../services/content-fetcher';

/**
 * URL validation utilities for RSS feed subscriptions.
 * Provides synchronous format validation and async feed probe with timeout.
 */

// === Types ===

export type ValidationResult =
  | { valid: true }
  | { valid: false; reason: 'format_error'; message: string };

export type ProbeResult =
  | { valid: true; title: string }
  | { valid: false; reason: 'timeout' | 'invalid_feed' | 'network_error' | 'http_error' | 'resource_limit'; message: string };

// === Constants ===

const MAX_URL_LENGTH = 2048;
const PROBE_TIMEOUT_MS = 15_000;

// === Synchronous URL Format Validation ===

/**
 * Validates URL format synchronously.
 * Checks: HTTP/HTTPS protocol, max length, parseable by URL constructor.
 */
export function validateUrl(url: string): ValidationResult {
  if (!url || typeof url !== 'string') {
    return { valid: false, reason: 'format_error', message: 'URL must be a non-empty string' };
  }

  if (url.length > MAX_URL_LENGTH) {
    return { valid: false, reason: 'format_error', message: `URL must not exceed ${MAX_URL_LENGTH} characters` };
  }

  // Check protocol before attempting URL parse
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return { valid: false, reason: 'format_error', message: 'URL must use http:// or https:// protocol' };
  }

  try {
    new URL(url);
  } catch {
    return { valid: false, reason: 'format_error', message: 'URL is not a valid format' };
  }

  return { valid: true };
}

// === Async Feed Probe ===

/**
 * Fetches a URL and attempts to parse it as an RSS 2.0 or Atom 1.0 feed.
 * Returns the feed title on success, or a typed error reason on failure.
 * Shares the refresh request policy and 15-second timeout.
 */
export async function probeUrl(url: string): Promise<ProbeResult> {
  try {
    const feed = await fetchParsedFeed(url, PROBE_TIMEOUT_MS);
    return { valid: true, title: feed.feedTitle || 'Untitled Feed' };
  } catch (error: unknown) {
    const kind = error instanceof FeedError ? error.kind : 'network_error';
    return {
      valid: false,
      reason: kind === 'parse_error' ? 'invalid_feed' : kind,
      message: error instanceof Error ? error.message : 'Network error',
    };
  }
}
