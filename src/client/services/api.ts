import { cachedReaderValue, saveReaderValue, saveReaderBatch, currentReaderEpoch, resetReaderSession, onReaderReset, readerValues, readerSessionActive } from './reader-cache';
/**
 * Frontend API client service for the RSS Reader.
 * Provides typed fetch wrappers for all backend endpoints with error handling and retry logic.
 *
 * Requirements: 15.1
 */

import { t } from './i18n.js';
import { getDeviceId } from './device.js';
import type { EudicCategory, EudicWord, EudicAddInput, EudicAddResult } from '../../types/eudic.js';
import type {
  Subscription,
  Category,
  Article,
  ArticleContent,
  Bookmark,
  LLMConfig,
  LLMAssignment,
  GitHubConfig,
  OPMLImportResult,
  DailyDigest,
  APIError,
} from '../../types/index.js';

// === Types for API responses ===

export interface ArticleListResponse {
  articles: Article[];
  truncated: boolean;
  limit: number;
  offset: number;
}

export interface ArticleListOptions {
  unread?: boolean;
  subscriptionId?: string;
  categoryId?: string;
  limit?: number;
  offset?: number;
}

export interface RefreshResult {
  refreshed: number;
  newArticles: number;
  failures: Array<{ subscriptionId: string; url?: string; subscriptionTitle?: string; error: string; reason?: string }>;
  warnings?: Array<{ subscriptionId: string; message: string }>;
}

// === Bookmarks ===

/** One row of GET /api/bookmarks — when it was saved plus the article card data. */
export interface BookmarkEntry {
  bookmark: {
    articleId: string;
    createdAt: string;
  };
  article: {
    id: string;
    subscriptionId: string;
    title: string;
    author: string;
    publishedAt: string;
    summary: string;
    sourceUrl: string;
    isRead: boolean;
  };
}

export interface BookmarkListResponse {
  bookmarks: BookmarkEntry[];
  truncated: boolean;
  limit: number;
  offset: number;
}

export interface LLMConfigInput {
  name: string;
  baseUrl: string;
  apiKey: string;
  modelName: string;
}

export interface LLMConfigUpdateInput {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  modelName?: string;
}

export interface LLMTestResult {
  success: boolean;
  message: string;
}

export interface GitHubConfigInput {
  repoOwner: string;
  repoName: string;
  token: string;
  branch?: string;
  contentPath?: string;
}

export interface GitHubConfigResponse {
  repoOwner: string | null;
  repoName: string | null;
  token: string | null;
  branch: string;
  contentPath: string;
}

export interface GitHubTestResult {
  success: boolean;
  message: string;
}

export interface SummarizeRequest {
  articleId: string;
}

export interface TranslateRequest {
  articleId: string;
  targetLanguage?: 'zh' | 'en';
}

export interface LLMCachedResponse {
  cached: true;
  content: string;
}

// === Error class for API failures ===

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(status: number, error: APIError) {
    super(error.message);
    this.name = 'ApiError';
    this.code = error.code;
    this.status = status;
    this.retryable = error.retryable;
    this.details = error.details;
  }
}

// === Configuration ===

/** Header carrying this device's id, for per-device settings. */
export const DEVICE_ID_HEADER = 'X-Device-Id';

let authToken: string | null = null;

/**
 * This device's id, resolved lazily on every call.
 *
 * Deliberately not cached in a module-level constant: `getDeviceId()` creates
 * and persists the UUID on first use, and on a brand-new device that first use
 * may happen long after this module was evaluated. Returning null means
 * storage is blocked and the server falls back to global settings.
 */
function currentDeviceId(): string | null {
  try {
    return getDeviceId();
  } catch {
    return null;
  }
}

/**
 * Set the auth token used for API requests.
 * Must be called before making API calls.
 */
export function setAuthToken(token: string): void {
  authToken = token;
}

/**
 * Get the current auth token.
 */
export function getAuthToken(): string | null {
  return authToken;
}

let fetchAuthInstalled = false;

/**
 * Install a global fetch interceptor that attaches the Bearer token (and this
 * device's id) to same-origin /api/* requests. Many components issue raw
 * fetch() calls; this guarantees they all carry authentication and device
 * identity once the user has signed in.
 */
export function installFetchAuth(): void {
  if (fetchAuthInstalled || typeof window === 'undefined') return;
  fetchAuthInstalled = true;

  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

    if (url.startsWith('/api/')) {
      const headers = new Headers(init?.headers);
      if (authToken && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${authToken}`);
      }
      const deviceId = currentDeviceId();
      if (deviceId && !headers.has(DEVICE_ID_HEADER)) {
        headers.set(DEVICE_ID_HEADER, deviceId);
      }
      init = { ...init, headers };
    }

    return originalFetch(input, init);
  };
}

// === Base request helper ===

/**
 * Makes a typed API request with auth header, JSON parsing, error handling, and retry logic.
 * Retries once on 5xx errors or network failures.
 */
async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: { retries?: number; rawResponse?: boolean; timeoutMs?: number }
): Promise<T> {
  const requestEpoch = currentReaderEpoch(), requestToken = authToken;
  const assertSession = (): void => {
    if (requestEpoch !== currentReaderEpoch() || requestToken !== authToken)
      throw new ApiError(0, { code: 'SESSION_CHANGED', message: '登录会话已改变。', retryable: false });
  };
  const maxRetries = options?.retries ?? (method === 'GET' ? 1 : 0);
  if (method !== 'GET' && typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiError(0, { code: 'OFFLINE', message: '此操作需要联网，未保存到服务器。', retryable: false });
  }
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      assertSession();
      const headers: Record<string, string> = {};

      if (authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
      }

      // Identify this device so the server can resolve per-device settings
      // (theme / language / TTS voice). See services/device.ts.
      const deviceId = currentDeviceId();
      if (deviceId) {
        headers[DEVICE_ID_HEADER] = deviceId;
      }

      if (body !== undefined && !(body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
      }

      const fetchOptions: RequestInit = {
        method,
        headers,
      };

      if (body !== undefined) {
        fetchOptions.body = body instanceof FormData ? body : JSON.stringify(body);
      }

      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), options?.timeoutMs ?? 12000);
      let response: Response;
      try { response = await fetch(path, { ...fetchOptions, signal: abort.signal }); }
      finally { clearTimeout(timer); }
      assertSession();

      // On 5xx, retry if attempts remain
      if (response.status >= 500 && attempt < maxRetries) {
        lastError = new Error(`Server error: ${response.status}`);
        continue;
      }

      // Handle non-OK responses
      if (!response.ok) {
        let errorBody: APIError;
        try {
          errorBody = await response.json() as APIError;
        } catch {
          errorBody = {
            code: 'UNKNOWN_ERROR',
            message: `HTTP ${response.status}: ${response.statusText}`,
            retryable: response.status >= 500,
          };
        }
        assertSession();
        if (response.status === 401 && errorBody.code === 'UNAUTHORIZED') {
          const activeSession = readerSessionActive();
          const cleanup = resetReaderSession(), revokedEpoch = currentReaderEpoch();
          await cleanup;
          if (activeSession && revokedEpoch === currentReaderEpoch() && requestToken === authToken && typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event('reader-auth-revoked'));
        }
        throw new ApiError(response.status, errorBody);
      }

      // Return raw response if requested (for blob/stream responses)
      if (options?.rawResponse) {
        return response as unknown as T;
      }

      // Parse JSON response
      const data = await response.json() as T;
      assertSession();
      return data;
    } catch (err) {
      // An old request must neither retry with new credentials nor revoke them.
      if (!(err instanceof ApiError)) assertSession();
      // Network failure — retry if attempts remain
      if (err instanceof ApiError) {
        throw err; // Don't retry client errors (4xx)
      }

      if (attempt < maxRetries && !(err instanceof ApiError)) {
        lastError = err instanceof Error ? err : new Error(String(err));
        continue;
      }

      // All retries exhausted
      if (err instanceof Error && err.name !== 'ApiError') {
        throw new ApiError(0, {
          code: err.name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
          message: err.name === 'AbortError' ? '请求超时，服务器是否完成尚未确认，请勿立即重复提交。' : err.message || t('network_request_failed'),
          retryable: true,
        });
      }

      throw err;
    }
  }

  // Should not reach here, but just in case
  throw lastError || new Error(t('request_failed'));
}

// Reader cache is deliberately restricted to public-shaped reading records.
const pendingReads = new Map<string, Promise<unknown>>();
const readStates = new Map<string, 'network' | 'cached' | 'offline'>();
const readErrors = new Map<string, {status:number; code:string}>();
export function readerLastError(key:string):{status:number;code:string}|undefined { return readErrors.get(key); }
onReaderReset(() => { pendingReads.clear(); readStates.clear(); readErrors.clear(); });
export function readerDataState(key: string): 'network' | 'cached' | 'offline' | undefined { return readStates.get(key); }
async function readerRead<T>(kind: 'catalog' | 'pages' | 'bodies', id: string, load: () => Promise<T>, force = false, allowFallback = true): Promise<T> {
  const key = `${kind}:${id}`, generation = currentReaderEpoch();
  let cached = await cachedReaderValue<T>(kind, id);
  if (kind === 'pages' && cached) {
    const page = cached.value as ArticleListResponse & { articleIds?: string[] };
    if (page.articleIds) {
      const rows = await Promise.all(page.articleIds.map(articleId => cachedReaderValue<Article>('metadata', articleId)));
      cached = rows.some(row => !row) ? null : { time: cached.time, value: { articles: rows.map(row=>row!.value), truncated: page.truncated, limit: page.limit, offset: page.offset } as T };
    }
  }
  const network = (): Promise<T> => {
    const previous = pendingReads.get(key); if (previous) return previous as Promise<T>;
    const job = load().then(async value => {
      if (generation !== currentReaderEpoch()) throw new ApiError(0, { code: 'SESSION_CHANGED', message: '登录会话已改变。', retryable: false });
      const diskValue = kind === 'pages' ? { ...(value as ArticleListResponse), articles: undefined, articleIds: (value as ArticleListResponse).articles.map(a=>a.id) }
        : kind === 'catalog' && id === 'subscriptions' ? (value as Subscription[]).map(s=>({ ...s, url: readingFeedOrigin(s.url) })) : value;
      await saveReaderValue(kind, id, diskValue, generation);
      if (generation !== currentReaderEpoch()) throw new ApiError(0, { code:'SESSION_CHANGED', message:'登录会话已改变。', retryable:false });
      readErrors.delete(id); readStates.set(id, 'network'); return value;
    }).catch(error => { if(generation===currentReaderEpoch()){readStates.set(id, cached ? 'offline' : 'network');readErrors.set(id,{status:error instanceof ApiError?error.status:0,code:error instanceof ApiError?error.code:'NETWORK_ERROR'});} throw error; })
      .finally(() => { if (pendingReads.get(key) === job) pendingReads.delete(key); });
    pendingReads.set(key, job); return job;
  };
  if (cached && !force) {
    readStates.set(id, 'cached');
    if (Date.now() - cached.time > (kind === 'bodies' ? 24*3600000 : 60000) && (typeof navigator === 'undefined' || navigator.onLine !== false)) void network().catch(() => undefined);
    return cached.value;
  }
  try { return await network(); }
  catch (error) { if (allowFallback && cached && generation === currentReaderEpoch() && !(error instanceof ApiError && error.status === 401)) { readStates.set(id, 'offline'); return cached.value; } throw error; }
}
function readingFeedOrigin(url:string):string {
  try { const parsed=new URL(url); return ['https:','http:'].includes(parsed.protocol)?parsed.origin:''; } catch { return ''; }
}
function readingArticle(a: Article): Article {
  return { id: a.id, subscriptionId: a.subscriptionId, title: a.title, author: a.author,
    publishedAt: a.publishedAt, summary: a.summary, contentUrl: a.contentUrl,
    sourceUrl: a.sourceUrl, isRead: a.isRead, fetchedAt: a.fetchedAt };
}
export function articlePageKey(opts?: ArticleListOptions): string {
  return JSON.stringify([!!opts?.unread, opts?.subscriptionId || '', opts?.categoryId || '', opts?.limit ?? 20, opts?.offset ?? 0]);
}

// === Subscription API ===

// Personal study-list requests are manual and NEVER retried, including reads.
// These calls carry the reader login only. The upstream secret stays in Worker.
export async function getEudicCategories(force=false): Promise<EudicCategory[]> {
  const cached=await cachedReaderValue<EudicCategory[]>('catalog','eudic');
  if(cached && !force && Date.now()-cached.time<30*60000)return cached.value;
  const generation=currentReaderEpoch();
  const categories=(await apiRequest<{ categories: EudicCategory[] }>('GET','/api/eudic/categories',undefined,{retries:0})).categories;
  const safe=categories.map(c=>({id:c.id,name:c.name,language:c.language}));
  await saveReaderValue('catalog','eudic',safe,generation);return safe;
}

export async function getEudicWord(word: string): Promise<EudicWord | null> {
  return (await apiRequest<{ word: EudicWord | null }>('GET', `/api/eudic/word?${new URLSearchParams({ word })}`, undefined, { retries: 0 })).word;
}
export async function getEudicWords(categoryId: string, page = 0): Promise<EudicWord[]> {
  return (await apiRequest<{ words: EudicWord[] }>('GET', `/api/eudic/words?${new URLSearchParams({ categoryId, page: String(page) })}`, undefined, { retries: 0 })).words;
}
export function addEudicWord(input: EudicAddInput): Promise<EudicAddResult> {
  return apiRequest('POST', '/api/eudic/word', input, { retries: 0 });
}

/**
 * Get all subscriptions.
 */
export async function getSubscriptions(force = false, allowCachedFallback = true): Promise<Subscription[]> {
  return readerRead('catalog', 'subscriptions', async () => {
    const data = await apiRequest<{ subscriptions: Subscription[] }>('GET', '/api/subscriptions');
    return data.subscriptions.map(s => ({ id: s.id, url: s.url, title: s.title, categoryId: s.categoryId, createdAt: s.createdAt, lastFetchedAt: s.lastFetchedAt, unreadCount: s.unreadCount, disabled: s.disabled, failCount: s.failCount }));
  }, force, allowCachedFallback);
}

/**
 * Add a new subscription.
 */
export async function addSubscription(url: string, categoryId?: string): Promise<Subscription> {
  const data = await apiRequest<{ subscription: Subscription }>('POST', '/api/subscriptions', {
    url,
    categoryId: categoryId || 'default',
  });
  return data.subscription;
}

/**
 * Delete a subscription by ID.
 */
export async function deleteSubscription(id: string): Promise<void> {
  await apiRequest<{ success: boolean }>('DELETE', `/api/subscriptions/${id}`);
}

/**
 * Move a subscription to a different category.
 */
/**
 * Update a subscription's title and/or RSS URL.
 */
export async function updateSubscription(
  id: string,
  updates: { title?: string; url?: string }
): Promise<Subscription> {
  const data = await apiRequest<{ subscription: Subscription }>('PUT', `/api/subscriptions/${id}`, updates);
  return data.subscription;
}

/**
 * Re-enable a subscription marked abnormal (resets its failure counter).
 */
export async function enableSubscription(id: string): Promise<void> {
  await apiRequest<{ success: boolean }>('PUT', `/api/subscriptions/${id}/enable`);
}

export async function moveSubscription(id: string, categoryId: string): Promise<Subscription> {
  const data = await apiRequest<{ subscription: Subscription }>(
    'PUT',
    `/api/subscriptions/${id}/category`,
    { categoryId }
  );
  return data.subscription;
}

// === Category API ===

/**
 * Get all categories.
 */
export async function getCategories(force = false): Promise<Category[]> {
  return readerRead('catalog', 'categories', async () => {
    const data = await apiRequest<{ categories: Category[] }>('GET', '/api/categories');
    return data.categories.map(c => ({ id: c.id, name: c.name, order: c.order }));
  }, force);
}

/**
 * Create a new category.
 */
export async function createCategory(name: string): Promise<Category> {
  const data = await apiRequest<{ category: Category }>('POST', '/api/categories', { name });
  return data.category;
}

/**
 * Rename a category.
 */
export async function renameCategory(id: string, name: string): Promise<Category> {
  const data = await apiRequest<{ category: Category }>('PUT', `/api/categories/${id}`, { name });
  return data.category;
}

/**
 * Delete a category. Subscriptions in this category are moved to 'default'.
 */
export async function deleteCategory(id: string): Promise<void> {
  await apiRequest<{ success: boolean }>('DELETE', `/api/categories/${id}`);
}

// === Article API ===

/**
 * Get a paginated list of articles with optional filters.
 */
export async function getArticles(opts?: ArticleListOptions, force = false): Promise<ArticleListResponse> {
  const params = new URLSearchParams();
  if (opts?.unread) params.set('unread', 'true');
  if (opts?.subscriptionId) params.set('subscriptionId', opts.subscriptionId);
  if (opts?.categoryId) params.set('categoryId', opts.categoryId);
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts?.offset !== undefined) params.set('offset', String(opts.offset));

  const query = params.toString();
  const path = query ? `/api/articles?${query}` : '/api/articles';

  try { return await readerRead('pages', articlePageKey(opts), async () => {
    const generation = currentReaderEpoch();
    const data = await apiRequest<ArticleListResponse>('GET', path);
    const articles = data.articles.map(readingArticle);
    await saveReaderBatch(articles.map(a => ({ kind: 'metadata' as const, id: a.id, value: a })), generation);
    return { articles, truncated: data.truncated, limit: data.limit, offset: data.offset };
  }, force); } catch (error) {
    if(error instanceof ApiError && (error.status===401 || error.code==='SESSION_CHANGED'))throw error;
    const records=await readerValues<Article>('metadata');
    if(!records.length)throw error;
    const subscriptions=(await cachedReaderValue<Subscription[]>('catalog','subscriptions'))?.value || [];
    const rows=records.filter(a=>(!opts?.unread || !a.isRead) && (!opts?.subscriptionId || a.subscriptionId===opts.subscriptionId)
      && (!opts?.categoryId || subscriptions.some(s=>s.id===a.subscriptionId && s.categoryId===opts.categoryId)))
      .sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
    const offset=opts?.offset ?? 0,limit=opts?.limit ?? 20;
    readStates.set(articlePageKey(opts),'offline');
    return {articles:rows.slice(offset,offset+limit),truncated:false,limit,offset};
  }
}

/**
 * Get a single article by ID.
 */
export async function getArticle(id: string): Promise<Article> {
  const data = await apiRequest<{ article: Article }>('GET', `/api/articles/${id}`);
  return data.article;
}

/**
 * Full article detail, including the rendered body.
 *
 * `htmlContent` is only present when GitHub content storage is configured on
 * the server — otherwise the field is silently absent and callers must fall
 * back to `summary`.
 */
export interface ArticleDetail {
  id: string;
  subscriptionId?: string;
  isRead?: boolean;
  title: string;
  author: string;
  publishedAt: string;
  htmlContent: string;
  /** Feed-provided summary — the body fallback when full content is unavailable. */
  summary?: string;
  sourceUrl: string;
}

/**
 * Get one article including its HTML body.
 */
export async function getArticleDetail(id: string): Promise<ArticleDetail> {
  return readerRead('bodies', id, async () => {
    const generation = currentReaderEpoch();
    const data = await apiRequest<{ article: ArticleDetail }>('GET', `/api/articles/${encodeURIComponent(id)}`);
    const a = data.article;
    const existing = await cachedReaderValue<Article>('metadata', id);
    await saveReaderValue('metadata', id, readingArticle({ ...existing?.value, id: a.id, subscriptionId: a.subscriptionId || '', title: a.title, author: a.author, publishedAt: a.publishedAt, summary: a.summary || '', sourceUrl: a.sourceUrl, contentUrl: existing?.value.contentUrl || '', isRead: a.isRead ?? existing?.value.isRead ?? false, fetchedAt: existing?.value.fetchedAt || new Date().toISOString() }), generation);
    return { id: a.id, subscriptionId: a.subscriptionId, title: a.title, author: a.author,
      publishedAt: a.publishedAt, htmlContent: a.htmlContent, summary: a.summary, sourceUrl: a.sourceUrl };
  });
}

// === Bookmark API ===

/**
 * Get a paginated list of bookmarked articles, most recently saved first.
 */
export async function getBookmarks(limit = 50, offset = 0): Promise<BookmarkListResponse> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return apiRequest<BookmarkListResponse>('GET', `/api/bookmarks?${params.toString()}`);
}

/**
 * Whether an article is bookmarked.
 */
export async function getBookmarkState(articleId: string): Promise<boolean> {
  const data = await apiRequest<{ bookmarked: boolean }>(
    'GET',
    `/api/articles/${encodeURIComponent(articleId)}/bookmark`
  );
  return data.bookmarked;
}

/**
 * Bookmark an article. Idempotent — safe to call when already bookmarked.
 */
export async function addBookmark(articleId: string): Promise<void> {
  await apiRequest<{ success: boolean }>(
    'PUT',
    `/api/articles/${encodeURIComponent(articleId)}/bookmark`
  );
}

/**
 * Remove a bookmark.
 */
export async function removeBookmark(articleId: string): Promise<void> {
  await apiRequest<{ success: boolean }>(
    'DELETE',
    `/api/articles/${encodeURIComponent(articleId)}/bookmark`
  );
}

/**
 * Trigger a refresh of all subscription feeds.
 *
 * The free-tier Worker has a ~10ms CPU budget, so refreshing many feeds in a
 * single request gets killed (Cloudflare error 1102). We chunk the
 * subscriptions and refresh each chunk in its own request, merging the totals.
 */
async function performRefreshFeeds(onProgress?: (done: number, total: number) => void): Promise<RefreshResult> {
  const CHUNK_SIZE = 1;

  const subscriptions = await getSubscriptions(true, false);
  const ids = subscriptions.map(s => s.id);
  const generation = currentReaderEpoch();

  const merged: RefreshResult = { refreshed: 0, newArticles: 0, failures: [], warnings: [] };
  let done = 0;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    if (generation !== currentReaderEpoch()) throw new ApiError(0, { code: 'SESSION_CHANGED', message: '登录会话已改变。', retryable: false });
    try {
      // Upstream feed timeout is 15s and an identified retry may take another15s.
      // Keep this explicit operation bounded, with no automatic write retries.
      const result = await apiRequest<RefreshResult>('POST', '/api/articles/refresh', { ids: chunk }, { retries: 0, timeoutMs: 60000 });
      merged.refreshed += result.refreshed;
      merged.newArticles += result.newArticles;
      merged.failures.push(...result.failures);
      merged.warnings!.push(...(result.warnings ?? []));
    } catch (error) {
      if (generation !== currentReaderEpoch() || error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === 'SESSION_CHANGED') || typeof navigator !== 'undefined' && navigator.onLine === false) throw error;
      const reason = error instanceof ApiError ? (error.status ? `http_${error.status}` : error.code.toLowerCase()) : 'network_error';
      merged.failures.push({ subscriptionId: chunk[0], subscriptionTitle: subscriptions.find(s=>s.id===chunk[0])?.title,
        reason, error: error instanceof ApiError && error.status ? `HTTP ${error.status}` : '请求未确认完成，可能是网络或超时；未自动重试。' });
    }
    done += chunk.length;
    onProgress?.(done, ids.length);
  }
  return merged;
}

let refreshingFeeds: Promise<RefreshResult> | null = null;
export function refreshFeeds(onProgress?: (done: number, total: number) => void): Promise<RefreshResult> {
  if (refreshingFeeds) return refreshingFeeds;
  refreshingFeeds = performRefreshFeeds(onProgress).finally(() => { refreshingFeeds = null; });
  return refreshingFeeds;
}

/** A small status message prevents HTTP/parse failures and limits being hidden by reload. */
export function refreshFeedback(result: RefreshResult): string {
  const parts: string[] = [];
  if (result.failures.length) {
    parts.push(`已更新 ${result.refreshed} 个订阅源，新增 ${result.newArticles} 篇；${result.failures.length} 个未确认成功：` + result.failures.map((f) =>
      `${f.subscriptionTitle || f.subscriptionId} (${f.reason || 'error'}: ${f.error})`).join('; '));
  }
  if (result.warnings?.length) parts.push(t('refresh_limited'));
  if (!parts.length) parts.push(result.newArticles ? `刷新完成，新增 ${result.newArticles} 篇文章。` : '刷新完成，没有新文章。');
  return parts.join(' ');
}

// === OPML API ===

/**
 * Import subscriptions from an OPML file.
 */
export async function importOPML(file: File): Promise<OPMLImportResult> {
  const formData = new FormData();
  formData.append('file', file);
  return apiRequest<OPMLImportResult>('POST', '/api/opml/import', formData);
}

/**
 * Export all subscriptions as an OPML file.
 */
export async function exportOPML(): Promise<Blob> {
  const response = await apiRequest<Response>('GET', '/api/opml/export', undefined, {
    rawResponse: true,
  });
  return response.blob();
}

// === Config API — Theme ===

/**
 * Get the current theme setting.
 */
export async function getTheme(): Promise<string> {
  const data = await apiRequest<{ theme: string }>('GET', '/api/config/theme');
  return data.theme;
}

/**
 * Set the theme.
 */
export async function setTheme(theme: 'light' | 'dark' | 'oled' | 'eink'): Promise<void> {
  await apiRequest<{ success: boolean }>('PUT', '/api/config/theme', { theme });
}

// === Config API — Language ===

/**
 * Get the current language setting.
 */
export async function getLanguage(): Promise<string> {
  const data = await apiRequest<{ language: string }>('GET', '/api/config/language');
  return data.language;
}

/**
 * Set the language.
 */
export async function setLanguage(language: 'zh' | 'en'): Promise<void> {
  await apiRequest<{ success: boolean }>('PUT', '/api/config/language', { language });
}

// === Auth API — Password ===

export interface PasswordStatus {
  hasCustomPassword: boolean;
  minLength: number;
}

/**
 * Get whether a custom password has been configured.
 */
export async function getPasswordStatus(): Promise<PasswordStatus> {
  return apiRequest<PasswordStatus>('GET', '/api/auth/password/status');
}

/**
 * Change the access password. Requires the current password.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await apiRequest<{ success: boolean }>('PUT', '/api/auth/password', { currentPassword, newPassword });
}

/**
 * Clear the custom password, restoring the env bootstrap token.
 */
export async function resetPassword(currentPassword: string): Promise<void> {
  await apiRequest<{ success: boolean }>('POST', '/api/auth/password/reset', { currentPassword });
}

// === Config API — LLM ===

/**
 * Get all LLM configurations.
 */
export async function getLLMConfigs(): Promise<LLMConfig[]> {
  const data = await apiRequest<{ configs: LLMConfig[] }>('GET', '/api/config/llm');
  return data.configs;
}

/**
 * Create a new LLM configuration.
 */
export async function createLLMConfig(input: LLMConfigInput): Promise<LLMConfig> {
  const data = await apiRequest<{ config: LLMConfig }>('POST', '/api/config/llm', input);
  return data.config;
}

/**
 * Update an existing LLM configuration.
 */
export async function updateLLMConfig(id: string, input: LLMConfigUpdateInput): Promise<LLMConfig> {
  const data = await apiRequest<{ config: LLMConfig }>('PUT', `/api/config/llm/${id}`, input);
  return data.config;
}

/**
 * Delete an LLM configuration.
 */
export async function deleteLLMConfig(id: string): Promise<void> {
  await apiRequest<{ success: boolean }>('DELETE', `/api/config/llm/${id}`);
}

/**
 * Test an LLM configuration's connectivity.
 */
export async function testLLMConfig(id: string): Promise<LLMTestResult> {
  return apiRequest<LLMTestResult>('POST', `/api/config/llm/${id}/test`);
}

/**
 * Get LLM function assignments.
 */
export async function getLLMAssignments(): Promise<LLMAssignment> {
  const data = await apiRequest<{ assignments: LLMAssignment }>('GET', '/api/config/llm/assignments');
  return data.assignments;
}

/**
 * Set LLM function assignments.
 */
export async function setLLMAssignments(assignments: LLMAssignment): Promise<void> {
  await apiRequest<{ success: boolean; assignments: LLMAssignment }>(
    'PUT',
    '/api/config/llm/assignments',
    assignments
  );
}

// === Config API — GitHub ===

/**
 * Get the GitHub configuration (token is masked).
 */
export async function getGitHubConfig(): Promise<GitHubConfigResponse> {
  return apiRequest<GitHubConfigResponse>('GET', '/api/config/github');
}

/**
 * Set the GitHub configuration.
 */
export async function setGitHubConfig(config: GitHubConfigInput): Promise<void> {
  await apiRequest<{ success: boolean }>('PUT', '/api/config/github', config);
}

/**
 * Test the GitHub configuration connectivity.
 */
export async function testGitHubConfig(): Promise<GitHubTestResult> {
  return apiRequest<GitHubTestResult>('POST', '/api/config/github/test');
}

// === LLM API — Summarize / Translate / Digest ===

/**
 * Summarize an article. Returns cached content if available, otherwise returns null
 * (the caller should use `summarizeArticleStream` for streaming responses).
 */
export async function summarizeArticle(articleId: string): Promise<LLMCachedResponse | null> {
  const response = await apiRequest<Response>('POST', '/api/llm/summarize', { articleId }, {
    rawResponse: true,
  });

  const contentType = response.headers.get('content-type') || '';

  // If JSON response, it's a cached result
  if (contentType.includes('application/json')) {
    return response.json() as Promise<LLMCachedResponse>;
  }

  // If SSE stream, return null — caller should use streaming variant
  return null;
}

/**
 * Summarize an article with streaming. Returns a ReadableStream of SSE data.
 */
export async function summarizeArticleStream(articleId: string): Promise<ReadableStream<Uint8Array> | null> {
  const response = await apiRequest<Response>('POST', '/api/llm/summarize', { articleId }, {
    rawResponse: true,
  });

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('text/event-stream')) {
    return response.body;
  }

  // If it was a cached response, return null
  return null;
}

/**
 * Translate an article. Returns cached content if available, otherwise returns null
 * (the caller should use `translateArticleStream` for streaming responses).
 */
export async function translateArticle(
  articleId: string,
  targetLanguage?: 'zh' | 'en'
): Promise<LLMCachedResponse | null> {
  const response = await apiRequest<Response>(
    'POST',
    '/api/llm/translate',
    { articleId, targetLanguage },
    { rawResponse: true }
  );

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    return response.json() as Promise<LLMCachedResponse>;
  }

  return null;
}

/**
 * Translate an article with streaming. Returns a ReadableStream of SSE data.
 */
export async function translateArticleStream(
  articleId: string,
  targetLanguage?: 'zh' | 'en'
): Promise<ReadableStream<Uint8Array> | null> {
  const response = await apiRequest<Response>(
    'POST',
    '/api/llm/translate',
    { articleId, targetLanguage },
    { rawResponse: true }
  );

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('text/event-stream')) {
    return response.body;
  }

  return null;
}

/**
 * Get the daily digest for a given date (defaults to today).
 */
export async function getDailyDigest(date?: string): Promise<DailyDigest | null> {
  const params = date ? `?date=${date}` : '';
  const data = await apiRequest<{ digest: DailyDigest | null }>('GET', `/api/llm/digest${params}`);
  return data.digest;
}

/**
 * Generate the daily digest for today.
 */
export async function generateDailyDigest(): Promise<DailyDigest> {
  const data = await apiRequest<{ digest: DailyDigest }>('POST', '/api/llm/digest/generate');
  return data.digest;
}

// === Server meta ===

/** What the Worker reports about the version currently serving traffic. */
export interface ServerVersion {
  /** Short Worker version id, or null when the platform did not provide one. */
  version: string | null;
  /** Optional deploy tag. */
  tag: string | null;
  /** ISO 8601 upload time of the deployed version. */
  deployedAt: string | null;
}

/**
 * Read the deployed Worker version.
 *
 * Comes from the server rather than the bundle on purpose: a cached client can
 * be older than the deployment, and this panel exists to answer "is the server
 * up to date?".
 */
export async function getServerVersion(): Promise<ServerVersion> {
  return apiRequest<ServerVersion>('GET', '/api/version');
}

export interface SegmentRequest { articleId: string; provider: 'legacy' | 'azure' | 'cloudflare'; scope: 'full' | 'summary' | 'meaning'; texts: string[]; sourceLanguage?: string; force?: boolean; probe?: boolean }
export function translateReadingSegments(input: SegmentRequest): Promise<{ texts: string[]; complete: boolean; cached: boolean; scope: string; probe?: boolean }> {
  return apiRequest('POST','/api/translation',input,{ retries:0, timeoutMs: input.provider === 'legacy' ? 95000 : 25000 });
}
