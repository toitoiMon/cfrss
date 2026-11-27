import type { Env } from '../types';
import type { EudicCategory, EudicWord, EudicAddInput, EudicAddResult } from '../types/eudic';

const BASE = 'https://api.frdic.com/api/open/v1/studylist/';
const STATE_KEY = 'eudic_request_gate_v1';
const LEASE_MS = 90_000;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
// Rolling windows, with margin below the official 30/minute and 500/30 minutes.
const MINUTE_LIMIT = 24;
const HALF_HOUR_LIMIT = 450;
const MISSING_WORD = Symbol('confirmed-word-404');
interface GateState { calls: number[]; blockedUntil: number; leaseUntil: number }

/** Only fixed, credential-free messages may cross the Worker boundary. */
export class EudicError extends Error {
  constructor(readonly code: string, message: string, readonly status = 502, readonly retryAfter?: number) {
    super(message);
  }
}
const invalidResponse = () => new EudicError('EUDIC_INVALID_RESPONSE', '法语助手返回了无法识别的数据，已停止操作。');
const unavailable = () => new EudicError('EUDIC_UNAVAILABLE', '法语助手暂时不可用，请稍后手动重试。', 503);
const limited = (seconds: number) => new EudicError('EUDIC_RATE_LIMITED', '请求受限，请等待提示时间后再操作。', 429, Math.max(1, Math.ceil(seconds)));

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}

export function validateEudicText(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value.replace(/[\n\r\t]/g, ''))) {
    throw new EudicError('EUDIC_INVALID_INPUT', `${label}为空、过长或含不支持的字符。`, 400);
  }
  return value.trim();
}

/** One D1 row, no schema migration. CAS + an expiring lease serializes this
 * reader across Worker instances/devices, including duplicate check + add.
 * No authorization, words or reading sentences are stored in the gate row.
 */
class EudicSession {
  private raw = '';
  private state: GateState = { calls: [], blockedUntil: 0, leaseUntil: 0 };
  constructor(private env: Env, private authorization: string) {}

  async acquire(): Promise<void> {
    await this.env.DB.prepare('INSERT OR IGNORE INTO config (key,value) VALUES (?,?)')
      .bind(STATE_KEY, JSON.stringify(this.state)).run();
    const row = await this.env.DB.prepare('SELECT value FROM config WHERE key=?').bind(STATE_KEY).first<{ value: string }>();
    if (!row) throw unavailable();
    this.raw = row.value;
    try { this.state = JSON.parse(this.raw); } catch { throw unavailable(); }
    if (!Array.isArray(this.state.calls) || this.state.calls.length > HALF_HOUR_LIMIT
      || !this.state.calls.every((n) => Number.isFinite(n))
      || !Number.isFinite(this.state.blockedUntil) || !Number.isFinite(this.state.leaseUntil)) throw unavailable();
    const now = Date.now();
    if (this.state.blockedUntil > now) throw limited((this.state.blockedUntil - now) / 1000);
    if (this.state.leaseUntil > now) throw new EudicError('EUDIC_BUSY', '另一个法语助手操作尚未结束，请稍后再试。', 429, 3);
    this.state.leaseUntil = now + LEASE_MS;
    await this.save();
  }

  private async save(): Promise<void> {
    const next = JSON.stringify(this.state);
    const result = await this.env.DB.prepare("UPDATE config SET value=?,updated_at=datetime('now') WHERE key=? AND value=?")
      .bind(next, STATE_KEY, this.raw).run();
    if (result.meta.changes !== 1) throw new EudicError('EUDIC_BUSY', '另一个法语助手操作正在进行，请稍后再试。', 429, 3);
    this.raw = next;
  }

  async release(): Promise<void> {
    this.state.leaseUntil = 0;
    // CAS prevents an expired operation from releasing a newer operation's lease.
    await this.save();
  }

  private async reserve(): Promise<void> {
    const now = Date.now();
    this.state.calls = this.state.calls.filter((t) => t > now - 1_800_000);
    const recent = this.state.calls.filter((t) => t > now - 60_000);
    if (recent.length >= MINUTE_LIMIT) throw limited((recent[0] + 60_000 - now) / 1000);
    if (this.state.calls.length >= HALF_HOUR_LIMIT) throw limited((this.state.calls[0] + 1_800_000 - now) / 1000);
    this.state.calls.push(now);
    this.state.leaseUntil = now + LEASE_MS;
    await this.save(); // Charge before sending, even for upstream/network errors.
  }

  private text(value: unknown, max = 8000): string {
    if (typeof value !== 'string' || value.length > max || value.includes(this.authorization)
      || value.includes(this.authorization.slice(4))) throw invalidResponse();
    return value;
  }

  private id(value: unknown): string {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    const id = this.text(value, 100);
    if (!id.trim()) throw invalidResponse();
    return id;
  }

  private word(value: unknown): EudicWord {
    const source = object(value);
    const word: EudicWord = { word: this.text(source.word, 200) };
    if (!word.word.trim()) throw invalidResponse();
    for (const field of ['exp', 'context_line'] as const) {
      if (source[field] !== undefined) word[field] = this.text(source[field]);
    }
    if (source.category_ids !== undefined) {
      if (!Array.isArray(source.category_ids) || source.category_ids.length > 1000) throw invalidResponse();
      word.category_ids = source.category_ids.map((id) => this.id(id));
    }
    if (source.star !== undefined) {
      if (!Number.isInteger(source.star) || Number(source.star) < 0 || Number(source.star) > 5) throw invalidResponse();
      word.star = Number(source.star);
    }
    return word;
  }

  private async call(path: 'category' | 'words' | 'word', query: Record<string, string> = {}, body?: unknown, allowMissing = false): Promise<unknown> {
    await this.reserve();
    const url = new URL(path, BASE);
    if (body === undefined) {
      url.searchParams.set('language', 'fr');
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let phase: 'request' | 'fetch' | 'response' = 'request';
    try {
      // Construct with the native Worker API before network access. Unsupported
      // Request options must not be misreported as DNS/network timeouts.
      const request = new Request(url.href, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: this.authorization, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: 'manual', // workerd supports follow/manual, not error.
      });
      phase = 'fetch';
      const response = await fetch(request);
      phase = 'response';
      if (response.status >= 300 && response.status < 400) {
        // Reject every redirect, including same-origin ones. Never read/relay
        // Location or send another request with the authorization header.
        try { await response.body?.cancel(); } catch { /* keep the redirect classification */ }
        if (body !== undefined) throw new EudicError('EUDIC_WRITE_UNCERTAIN', '法语助手返回重定向，未跟随；收藏结果尚未确认，请先查询该词，勿直接重复添加。');
        throw new EudicError('EUDIC_REDIRECT_BLOCKED', '法语助手返回重定向，已停止请求以保护授权信息。');
      }
      if (response.status === 403 || response.status === 429) {
        const retry = response.headers.get('Retry-After');
        const seconds = retry && /^\d+$/.test(retry) ? Number(retry)
          : retry ? (Date.parse(retry) - Date.now()) / 1000 : NaN;
        // Without a usable hint, respect the longer documented possible ban.
        const wait = Number.isFinite(seconds) && seconds > 0 && seconds <= 31_536_000 ? Math.ceil(seconds) : 86_400;
        this.state.blockedUntil = Date.now() + wait * 1000;
        await this.save();
        throw limited(wait);
      }
      if (response.status === 401) throw new EudicError('EUDIC_AUTH_FAILED', '法语助手授权失败，请检查 Worker 中的授权 Secret。');
      if (response.status === 404 && allowMissing) return MISSING_WORD;
      if (response.status === 409) throw new EudicError('EUDIC_DUPLICATE', '该单词已存在，未覆盖任何笔记或语境。', 409);
      if (!response.ok) {
        if (body !== undefined && response.status >= 500) throw new EudicError('EUDIC_WRITE_UNCERTAIN', '收藏结果尚未确认，请先查询该词，勿直接重复添加。');
        throw new EudicError('EUDIC_UPSTREAM_ERROR', '法语助手未能完成请求，已停止操作。');
      }
      if (body !== undefined) {
        if (response.status !== 200 && response.status !== 201) throw new EudicError('EUDIC_WRITE_UNCERTAIN', '收藏结果尚未确认，请先查询该词，勿直接重复添加。');
        await response.body?.cancel();
        return null; // Do not relay untrusted upstream messages/headers.
      }
      if (!response.body) throw invalidResponse();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw invalidResponse(); }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw invalidResponse(); }
    } catch (error) {
      if (error instanceof EudicError) throw error;
      // Never attach raw fetch errors, response bodies or authorization as cause.
      if (phase === 'request') throw new EudicError('EUDIC_REQUEST_ERROR', '无法构造法语助手请求，请检查 Worker 运行时兼容性与授权配置。', 500);
      if (body !== undefined) throw new EudicError('EUDIC_WRITE_UNCERTAIN', '收藏结果尚未确认，请先查询该词，勿直接重复添加。');
      if (controller.signal.aborted) throw new EudicError('EUDIC_TIMEOUT', '法语助手请求超时，请稍后手动重试。', 504);
      if (phase === 'response') throw new EudicError('EUDIC_RESPONSE_ERROR', '读取法语助手响应失败，请稍后手动重试。');
      throw new EudicError('EUDIC_NETWORK_ERROR', '无法连接法语助手，请稍后手动重试。');
    } finally { clearTimeout(timer); }
  }

  async categories(): Promise<EudicCategory[]> {
    const data = object(await this.call('category')).data;
    if (!Array.isArray(data) || data.length > 1000) throw invalidResponse();
    return data.map((value) => {
      const row = object(value);
      if (row.language !== 'fr') throw invalidResponse();
      return { id: this.id(row.id), name: this.text(row.name, 500), language: 'fr' };
    });
  }

  async find(word: string): Promise<EudicWord | null> {
    const data = await this.call('word', { word }, undefined, true);
    return data === MISSING_WORD ? null : this.word(data);
  }

  async words(categoryId: string, page: number): Promise<EudicWord[]> {
    const data = object(await this.call('words', { category_id: categoryId, page: String(page), page_size: '20' })).data;
    if (!Array.isArray(data) || data.length > 20) throw invalidResponse();
    return data.map((word) => this.word(word));
  }

  async add(input: EudicAddInput): Promise<EudicAddResult> {
    const categories = await this.categories();
    if (!categories.some((c) => c.id === input.categoryId)) throw new EudicError('EUDIC_INVALID_INPUT', '请选择列表中已有的法语生词本。', 400);
    const existing = await this.find(input.word);
    if (existing) return { status: 'duplicate', word: existing };
    await this.call('word', {}, { language: 'fr', word: input.word, context_line: input.contextLine, category_ids: [input.categoryId] });
    return { status: 'added', word: null };
  }
}

export async function withEudic<T>(env: Env, operation: (session: EudicSession) => Promise<T>): Promise<T> {
  const authorization = env.EUDIC_AUTHORIZATION;
  if (!authorization || !/^NIS \S+$/.test(authorization)) {
    throw new EudicError('EUDIC_NOT_CONFIGURED', '请在 Cloudflare Worker Secret 中配置包含 NIS 前缀的完整法语助手授权。', 503);
  }
  const session = new EudicSession(env, authorization);
  await session.acquire();
  try { return await operation(session); }
  finally { await session.release(); }
}
