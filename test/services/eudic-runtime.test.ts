import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/index';
import type { Env } from '../../src/types';
import { setupTestDatabase } from '../setup';

// No fetch/Request/Headers mocks here. Native workerd fetch reaches only the
// local outbound Worker configured in vitest.config.ts, never a real account.
const testEnv: Env = { DB: env.DB, AUTH_TOKEN: 'offline-test-runtime-reader', ENCRYPTION_KEY: 'offline-test-runtime-encryption' };
const nativeFetch = globalThis.fetch;
async function control(path: string) {
  return nativeFetch(`https://runtime-fixture-control.example/${path}`);
}
beforeEach(async () => {
  await setupTestDatabase(env.DB);
  await env.DB.prepare("DELETE FROM config WHERE key='eudic_request_gate_v1'").run();
  await control('reset');
});
async function categories(mode = 'success') {
  return app.fetch(new Request('https://reader.example/api/eudic/categories', { headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` } }),
    { ...testEnv, EUDIC_AUTHORIZATION: `NIS offline-test-runtime-${mode}` });
}
describe('Eudic compatibility with native workerd APIs', () => {
  it('reproduces the unsupported redirect mode at Request construction, before network access', () => {
    expect(() => new Request('https://upstream.example/', { redirect: 'error' })).toThrow(TypeError);
    expect(new Request('https://upstream.example/', { redirect: 'manual' }).redirect).toBe('manual');
  });
  it('loads categories through native fetch, headers, streams and the local Worker fixture', async () => {
    const response = await categories();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ categories: [{ id: '123', name: 'Lecture', language: 'fr' }] });
    expect(await (await control('stats')).json()).toEqual({ calls: [{ host: 'api.frdic.com', path: '/api/open/v1/studylist/category', method: 'GET' }] });
  });
  it.each([300, 301, 302, 303, 304, 305, 307, 308, 399])('rejects native HTTP %s without contacting the redirect target', async (status) => {
    const response = await categories(`redirect-${status}`);
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ code: 'EUDIC_REDIRECT_BLOCKED', retryable: false });
    expect(text).not.toContain('redirect-target');
    const { calls } = await (await control('stats')).json() as { calls: { host: string }[] };
    expect(calls).toHaveLength(1);
    expect(calls[0].host).toBe('api.frdic.com');
  });
  it('uses native POST body/JSON and keeps the chosen category and original sentence', async () => {
    const response = await app.fetch(new Request('https://reader.example/api/eudic/word', {
      method: 'POST', headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ word: 'été', categoryId: '123', contextLine: 'En été.' }),
    }), { ...testEnv, EUDIC_AUTHORIZATION: 'NIS offline-test-runtime-success' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'added', word: null });
    const { calls } = await (await control('stats')).json() as { calls: { method: string }[] };
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST']);
  });
  it('rejects same-origin redirects as well, with no second request', async () => {
    const response = await categories('same-origin-redirect');
    expect(await response.json()).toMatchObject({ code: 'EUDIC_REDIRECT_BLOCKED' });
    const { calls } = await (await control('stats')).json() as { calls: unknown[] };
    expect(calls).toHaveLength(1);
  });
  it('treats a POST redirect as uncertain, never follows it and never repeats the write', async () => {
    const response = await app.fetch(new Request('https://reader.example/api/eudic/word', {
      method: 'POST', headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ word: 'été', categoryId: '123', contextLine: 'En été.' }),
    }), { ...testEnv, EUDIC_AUTHORIZATION: 'NIS offline-test-runtime-post-redirect' });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'EUDIC_WRITE_UNCERTAIN', retryable: false });
    const { calls } = await (await control('stats')).json() as { calls: { method: string; host: string }[] };
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST']);
    expect(calls.every((c) => c.host === 'api.frdic.com')).toBe(true);
  });
  it('classifies a native header construction failure before fetch without leaking its value', async () => {
    const response = await app.fetch(new Request('https://reader.example/api/eudic/categories', {
      headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` },
    }), { ...testEnv, EUDIC_AUTHORIZATION: 'NIS offline-test-runtime-\u0000-invalid' });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: 'EUDIC_REQUEST_ERROR', retryable: false });
    expect(await (await control('stats')).json()).toEqual({ calls: [] });
  });
  it('uses the native list response reader and preserves French Unicode', async () => {
    const response = await app.fetch(new Request('https://reader.example/api/eudic/words?categoryId=123', {
      headers: { Authorization: `Bearer ${testEnv.AUTH_TOKEN}` },
    }), { ...testEnv, EUDIC_AUTHORIZATION: 'NIS offline-test-runtime-success' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ words: [{ word: 'été', context_line: 'En été.' }] });
  });
});
