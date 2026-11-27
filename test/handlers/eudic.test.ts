import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/index';
import type { Env } from '../../src/types';
import { setupTestDatabase } from '../setup';

// Deliberately synthetic. Tests never load environment files or personal accounts.
const authorization = 'NIS offline-test-eudic-authorization';
const testEnv: Env = { DB: env.DB, AUTH_TOKEN: 'offline-test-reader-login', ENCRYPTION_KEY: 'offline-test-encryption', EUDIC_AUTHORIZATION: authorization };
const categories = { data: [{ id: '9876543210987654321', language: 'fr', name: 'Lecture' }, { id: '0', language: 'fr', name: 'Défaut' }], message: '' };
const input = { word: 'éclair', categoryId: '9876543210987654321', contextLine: 'Un éclair traverse le ciel.' };
const mockFetch = vi.fn<typeof fetch>();
const json = (data: unknown, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
async function request(path: string, body?: unknown, login = true, bindings = testEnv): Promise<Response> {
  return app.fetch(new Request(`https://reader.example/api/eudic/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(login ? { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), bindings);
}
async function seedGate(calls: number[], extra = {}) {
  await env.DB.prepare('INSERT OR REPLACE INTO config (key,value) VALUES (?,?)')
    .bind('eudic_request_gate_v1', JSON.stringify({ calls, blockedUntil: 0, leaseUntil: 0, ...extra })).run();
}
beforeEach(async () => {
  await setupTestDatabase(env.DB);
  await env.DB.prepare("DELETE FROM config WHERE key='eudic_request_gate_v1'").run();
  mockFetch.mockReset();
  // Any unplanned upstream call fails locally instead of accessing the network.
  mockFetch.mockImplementation(async () => { throw new Error('Unexpected mocked request'); });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Worker French study-list API (mocked upstream only)', () => {
  it.each(['categories', 'word?word=éclair', 'words?categoryId=0'])('requires the existing login for %s', async (path) => {
    expect((await request(path, undefined, false)).status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it('requires login for writes too', async () => {
    expect((await request('word', input, false)).status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it.each([undefined, '', 'offline-value-without-prefix', 'NIS NIS invalid'])('fails safely for missing/malformed authorization', async (secret) => {
    const response = await request('categories', undefined, true, { ...testEnv, EUDIC_AUTHORIZATION: secret });
    expect(response.status).toBe(503);
    expect((await response.json() as { code: string }).code).toBe('EUDIC_NOT_CONFIGURED');
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it('forwards the full authorization unchanged, fixes language=fr and projects categories', async () => {
    mockFetch.mockResolvedValueOnce(json({ ...categories, private: authorization }));
    const response = await request('categories?language=en');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ categories: categories.data });
    const upstream = mockFetch.mock.calls[0][0] as Request;
    expect(upstream.url).toBe('https://api.frdic.com/api/open/v1/studylist/category?language=fr');
    expect(upstream.headers.get('Authorization')).toBe(authorization);
    expect(upstream.redirect).toBe('manual');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Authorization')).toBeNull();
  });
  it('returns a found word as a safe projection, preserving its context and category IDs', async () => {
    mockFetch.mockResolvedValueOnce(json({ word: 'éclair', exp: '闪电', context_line: 'Original context', category_ids: [0, '123'], star: 3, note: 'Never changed', unknown: authorization }));
    expect(await (await request('word?word=%C3%A9clair')).json()).toEqual({ word: { word: 'éclair', exp: '闪电', context_line: 'Original context', category_ids: ['0', '123'], star: 3 } });
    expect(new URL((mockFetch.mock.calls[0][0] as Request).url).searchParams.get('word')).toBe('éclair');
  });
  it('treats a word 404 as not saved, not a dictionary definition result', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await (await request('word?word=absent')).json()).toEqual({ word: null });
  });
  it('reads exactly one requested list page with the documented page bounds', async () => {
    mockFetch.mockResolvedValueOnce(json({ data: [{ word: 'bonjour' }], message: '' }));
    expect(await (await request('words?categoryId=0&page=50')).json()).toEqual({ words: [{ word: 'bonjour' }], page: 50, pageSize: 20 });
    const query = new URL((mockFetch.mock.calls[0][0] as Request).url).searchParams;
    expect(['language', 'category_id', 'page', 'page_size'].map((key) => query.get(key))).toEqual(['fr', '0', '50', '20']);
  });
  it.each(['-1', '51', '1.5', '1x'])('rejects invalid page %s without calling upstream', async (page) => {
    expect((await request(`words?categoryId=0&page=${page}`)).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it('adds one absent word with the chosen category and reading sentence only', async () => {
    mockFetch.mockResolvedValueOnce(json(categories)).mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(json({ message: authorization }, 201));
    const response = await request('word', { ...input, language: 'en', note: 'do not forward', star: 5, authorization: 'do not forward' });
    expect(await response.json()).toEqual({ status: 'added', word: null });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    const upstream = mockFetch.mock.calls[2][0] as Request;
    expect(upstream.method).toBe('POST');
    expect(await upstream.json()).toEqual({ language: 'fr', word: input.word, context_line: input.contextLine, category_ids: [input.categoryId] });
    const gate = await env.DB.prepare("SELECT value FROM config WHERE key='eudic_request_gate_v1'").first<{ value: string }>();
    expect(gate?.value).not.toContain(authorization);
    expect(gate?.value).not.toContain(input.word);
    expect(JSON.parse(gate!.value).calls).toHaveLength(3);
    expect(JSON.parse(gate!.value).leaseUntil).toBe(0);
  });
  it('skips every write for an existing word, even if another target category was selected', async () => {
    const existing = { word: input.word, context_line: 'Original sentence', category_ids: ['elsewhere'] };
    mockFetch.mockResolvedValueOnce(json(categories)).mockResolvedValueOnce(json({ ...existing, note: 'Original note' }));
    expect(await (await request('word', input)).json()).toEqual({ status: 'duplicate', word: existing });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls.every(([upstream]) => (upstream as Request).method === 'GET')).toBe(true);
  });
  it('rejects guessed categories before checking or writing a word', async () => {
    mockFetch.mockResolvedValueOnce(json(categories));
    expect((await request('word', { ...input, categoryId: 'guessed' })).status).toBe(400);
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it.each([{ ...input, contextLine: '' }, { ...input, word: '' }, { ...input, contextLine: 'x'.repeat(4001) }, null])('rejects invalid write input', async (body) => {
    expect((await request('word', body)).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it('bounds the incoming body even without a Content-Length header', async () => {
    expect((await request('word', { ...input, contextLine: 'x'.repeat(25_000) })).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it.each(['<html>Error</html>', '{}', '{"data":[]}', 'null'])('never mistakes invalid word data for an absent word', async (body) => {
    mockFetch.mockResolvedValueOnce(new Response(body));
    expect((await request('word?word=éclair')).status).toBe(502);
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it('stops an add when the duplicate check returns malformed data', async () => {
    mockFetch.mockResolvedValueOnce(json(categories)).mockResolvedValueOnce(new Response('<html>error</html>'));
    expect((await request('word', input)).status).toBe(502);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
  it.each([authorization, authorization.slice(4)])('does not leak reflected credentials, raw upstream errors or logs', async (reflected) => {
    const errorLog = vi.spyOn(console, 'error');
    mockFetch.mockResolvedValueOnce(json({ data: [{ ...categories.data[0], name: reflected }] }));
    const response = await request('categories');
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(authorization);
    expect(errorLog).not.toHaveBeenCalled();
  });
  it('treats upstream 401 separately from reader login and does not retry', async () => {
    mockFetch.mockResolvedValueOnce(json({ message: authorization }, 401));
    const response = await request('categories');
    expect(response.status).toBe(502);
    expect((await response.json() as { code: string }).code).toBe('EUDIC_AUTH_FAILED');
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it.each([403, 429])('persists upstream %s cooldown across later requests and devices', async (status) => {
    mockFetch.mockResolvedValueOnce(json({ message: authorization }, status, { 'Retry-After': '120' }));
    const first = await request('categories');
    expect(first.status).toBe(429);
    expect(first.headers.get('Retry-After')).toBe('120');
    const second = await request('word?word=bonjour');
    expect(second.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it('uses a conservative documented cooldown without Retry-After', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const response = await request('categories');
    expect(response.headers.get('Retry-After')).toBe('86400');
  });
  it('understands an HTTP-date Retry-After', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': new Date(Date.now() + 300_000).toUTCString() } }));
    const response = await request('categories');
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(290);
  });
  it('enforces the rolling minute budget and allows later windows', async () => {
    await seedGate(Array(24).fill(Date.now()));
    expect((await request('categories')).status).toBe(429);
    expect(mockFetch).not.toHaveBeenCalled();
    await seedGate(Array(24).fill(Date.now() - 61_000));
    mockFetch.mockResolvedValueOnce(json(categories));
    expect((await request('categories')).status).toBe(200);
  });
  it('enforces the rolling half-hour budget independently of the minute budget', async () => {
    await seedGate(Array(450).fill(Date.now() - 120_000));
    expect((await request('categories')).status).toBe(429);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  it('serializes overlapping duplicate-check-and-add operations with a shared D1 lease', async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: (response: Response) => void;
    mockFetch.mockImplementationOnce(() => { entered(); return new Promise((resolve) => { finish = resolve; }); });
    const first = request('word', input);
    await ready;
    const second = await request('word', input);
    expect(second.status).toBe(429);
    expect((await second.json() as { code: string }).code).toBe('EUDIC_BUSY');
    finish(json(categories));
    mockFetch.mockResolvedValueOnce(json({ word: input.word }));
    expect((await first).status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
  it('recovers an expired lease but fails closed on corrupt limiter state', async () => {
    await seedGate([], { leaseUntil: Date.now() - 1 });
    mockFetch.mockResolvedValueOnce(json(categories));
    expect((await request('categories')).status).toBe(200);
    await env.DB.prepare("UPDATE config SET value='invalid' WHERE key='eudic_request_gate_v1'").run();
    expect((await request('categories')).status).toBe(503);
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it.each(['network', 'server'])('reports uncertain %s writes without retrying or overwriting notes', async (kind) => {
    mockFetch.mockResolvedValueOnce(json(categories)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    if (kind === 'network') mockFetch.mockRejectedValueOnce(new Error(authorization));
    else mockFetch.mockResolvedValueOnce(json({ message: authorization }, 500));
    const response = await request('word', input);
    expect(response.status).toBe(502);
    expect((await response.json() as { code: string }).code).toBe('EUDIC_WRITE_UNCERTAIN');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
  it('bounds response size and does not expose oversized or malformed data', async () => {
    mockFetch.mockResolvedValueOnce(new Response('x'.repeat(512 * 1024 + 1)));
    expect((await request('categories')).status).toBe(502);
  });
  it('maps an upstream write conflict to a duplicate without a second POST', async () => {
    mockFetch.mockResolvedValueOnce(json(categories)).mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(json({ message: authorization }, 409));
    const response = await request('word', input);
    expect(response.status).toBe(409);
    expect((await response.json() as { code: string }).code).toBe('EUDIC_DUPLICATE');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
  it('keeps an explicit valid empty category list separate from invalid responses', async () => {
    mockFetch.mockResolvedValueOnce(json({ data: [], message: '' }));
    expect(await (await request('categories')).json()).toEqual({ categories: [] });
  });
  it('aborts a stalled request and reports a timeout without retrying', async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    mockFetch.mockImplementationOnce((upstream) => {
      entered();
      return new Promise((_resolve, reject) => (upstream as Request).signal.addEventListener('abort', () => reject(new Error('synthetic abort'))));
    });
    vi.useFakeTimers();
    try {
      const pending = request('categories');
      await ready;
      await vi.advanceTimersByTimeAsync(10_000);
      const response = await pending;
      expect(response.status).toBe(504);
      expect((await response.json() as { code: string }).code).toBe('EUDIC_TIMEOUT');
      expect(mockFetch).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('distinguishes network failures without logging raw error details', async () => {
    mockFetch.mockRejectedValueOnce(new Error(authorization));
    const response = await request('categories');
    expect(response.status).toBe(502);
    expect((await response.json() as { code: string }).code).toBe('EUDIC_NETWORK_ERROR');
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it('classifies a response stream failure separately without exposing raw details', async () => {
    const log = vi.spyOn(console, 'error');
    const body = new ReadableStream({ start(controller) { controller.error(new Error(authorization)); } });
    mockFetch.mockResolvedValueOnce(new Response(body));
    const response = await request('categories');
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'EUDIC_RESPONSE_ERROR', retryable: false });
    expect(log).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});
