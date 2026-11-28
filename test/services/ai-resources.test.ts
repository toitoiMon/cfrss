import { it, expect, vi, afterEach } from 'vitest';
import { completeLLM } from '../../src/services/llm-proxy';
import { translateHtml, TRANSLATION_LIMITS, summaryPlainText, sanitizeSummaryHtml } from '../../src/services/llm-content';
import { readBoundedText } from '../../src/utils/bounded-body';
const config = { baseUrl:'https://offline.example/v1', apiKey:'offline-test', modelName:'synthetic', messages:[] };
const reply = (content: unknown, reason: unknown = 'stop') => Response.json({ choices:[{message:{content},finish_reason:reason}] });
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['length','LLM_OUTPUT_TRUNCATED'],['content_filter','LLM_FINISH_REJECTED'],['tool_calls','LLM_FINISH_REJECTED'],[null,'LLM_CONNECTION_INTERRUPTED'],
])('validates non-streaming completion reason %s', async (reason, code) => {
  const fetch = vi.fn(async () => reply('partial', reason)); vi.stubGlobal('fetch',fetch);
  await expect(completeLLM(config)).rejects.toThrow(code!); expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(['',null,[],{}])('rejects an empty or non-text response (%s)', async value => {
  vi.stubGlobal('fetch',vi.fn(async () => reply(value)));
  await expect(completeLLM(config)).rejects.toThrow('LLM_EMPTY_RESPONSE');
});
it('rejects provider errors, excess output and nonconforming SSE without a second paid call', async () => {
  for (const response of [Response.json({error:{message:'private-detail'}}), reply('a'.repeat(16385)),new Response('data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}})]) {
    const fetch=vi.fn(async()=>response);vi.stubGlobal('fetch',fetch);
    await expect(completeLLM(config)).rejects.toThrow(/^LLM_/);expect(fetch).toHaveBeenCalledTimes(1);
  }
});
it('distinguishes body connection failure and cancellation, without leaking upstream details', async () => {
  vi.stubGlobal('fetch', vi.fn(async()=>new Response(new ReadableStream({pull(){throw new Error('private-key-in-exception');}}))));
  await expect(completeLLM(config)).rejects.toThrow('LLM_CONNECTION_INTERRUPTED');
  const abort=new AbortController();abort.abort();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
  await expect(completeLLM({...config,signal:abort.signal})).rejects.toThrow('LLM_CANCELLED');expect(fetch).not.toHaveBeenCalled();
});
it('times out the body as well as the initial connection and cancels its reader', async () => {
  const cancel=vi.fn();vi.stubGlobal('fetch',vi.fn(async()=>new Response(new ReadableStream({cancel}))));
  await expect(completeLLM({...config,timeoutMs:5})).rejects.toThrow('LLM_TIMEOUT');expect(cancel).toHaveBeenCalled();
});
it('bounds unknown-length bytes, header-advertised sizes, and fragment processing', async () => {
  await expect(readBoundedText(new Response('12345'),4)).rejects.toThrow('BODY_LIMIT');
  await expect(readBoundedText(new Response('1',{headers:{'Content-Length':'99999999'}}),4)).rejects.toThrow('BODY_LIMIT');
  const cancel=vi.fn();const stream=new ReadableStream<Uint8Array>({start(c){for(let i=0;i<257;i++)c.enqueue(new Uint8Array([65]));},cancel});
  await expect(readBoundedText(new Response(stream),65536)).rejects.toThrow('BODY_LIMIT');expect(cancel).toHaveBeenCalled();
});
it('retains UTF-8 across fragmented JSON transport without SSE processing', async () => {
  const bytes=new TextEncoder().encode(JSON.stringify({choices:[{message:{content:'été 中文😊'},finish_reason:'stop'}]}));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(new ReadableStream({start(c){for(const b of bytes)c.enqueue(new Uint8Array([b]));c.close();}}))));
  expect(await completeLLM(config)).toBe('été 中文😊');
});
it.each([
  ['html','a'.repeat(TRANSLATION_LIMITS.html+1)],
  ['text','<p>'+'a'.repeat(TRANSLATION_LIMITS.text+1)+'</p>'],
  ['nodes',Array(TRANSLATION_LIMITS.nodes+1).fill('<p>a</p>').join('')],
  ['elements','<br>'.repeat(TRANSLATION_LIMITS.elements+1)],
  ['batches',Array(5).fill('<p>'+'a'.repeat(1500)+'</p>').join('')],
])('rejects excess %s BEFORE any AI call and reports a stable safe code', async (_name, html) => {
  const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
  await expect(translateHtml(html,'Chinese',config)).rejects.toThrow('LLM_ARTICLE_TOO_LONG');expect(fetch).not.toHaveBeenCalled();
});
it('completes exactly the text/node boundary with at most four calls and preserves every character', async () => {
  const fetch=vi.fn(async(_url,init)=>reply(JSON.stringify(JSON.parse(JSON.parse(init.body).messages[1].content))));vi.stubGlobal('fetch',fetch);
  const parts=Array.from({length:128},(_,i)=>'a'.repeat(i<64?63:62)); // exactly 8000, including all nodes
  const html=parts.map(s=>'<p>'+s+'</p>').join('');
  expect(await translateHtml(html,'Chinese',config)).toBe(html);expect(fetch.mock.calls.length).toBeLessThanOrEqual(4);
});
it('rejects excessive expanded output instead of caching/translating only a prefix', async () => {
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>reply(JSON.stringify(JSON.parse(JSON.parse(init.body).messages[1].content).map((s:string)=>s.repeat(4))))));
  await expect(translateHtml('<p>'+'a'.repeat(6000)+'</p>','Chinese',config)).rejects.toThrow('LLM_OUTPUT_LIMIT');
});

it('uses native bounded HTML parsing for malformed source, without scripts/styles or repeated regex scans',async()=>{
  expect(await summaryPlainText('<p>A &amp; B</p><script>private text')).toBe('A & B');
  expect(await summaryPlainText('<style>ignore</style><p>été</p>')).toBe('été');
  await expect(summaryPlainText('<script>'.repeat(513))).rejects.toThrow('LLM_ARTICLE_TOO_LONG');
  await expect(summaryPlainText('<p>a<span>b</span>c</p>'.repeat(180))).rejects.toThrow('LLM_ARTICLE_TOO_LONG');
});
it('refuses excessively complex generated summary HTML before sanitization callbacks multiply',async()=>{
  await expect(sanitizeSummaryHtml('<p>x</p>'.repeat(129))).rejects.toThrow('LLM_OUTPUT_LIMIT');
});
