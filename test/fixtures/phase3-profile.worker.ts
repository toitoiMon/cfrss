/** Local profiling entry only: synthetic DB, credentials and outbound responses.
 * Never imported by src/index.ts and never deployed. Control routes are test-only.
 */

import app from '../../src/index';
import { encrypt } from '../../src/utils/crypto';
import { hashPassword } from '../../src/services/auth-service';
let scenario: Record<string, any> = {};
let archive = '', calls = 0, githubCalls = 0;
const enc = 'offline-test-profile-encryption';
const token = 'offline-test-profile-reader';

async function syntheticFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.startsWith('https://api.github.com/')) { githubCalls++; return new Response(archive); }
  if (url.startsWith('https://api.cognitive.microsofttranslator.com/')) {
    calls++; const values=JSON.parse(String(init?.body));
    const text=JSON.stringify(values.map((item: {Text:string})=>({translations:[{text:scenario.chineseOutput?'汉'.repeat(item.Text.length*(scenario.expansion??1)):item.Text.repeat(scenario.expansion??1),to:'zh-Hans'}]})));
    const bytes=new TextEncoder().encode(text), size=scenario.responseChunkBytes??16384;
    return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=size)c.enqueue(bytes.slice(i,i+size));c.close();}}),{headers:{'Content-Type':'application/json'}});
  }
  if (!url.startsWith('https://profile-llm.example/')) throw new Error('Synthetic outbound only');
  calls++;
  const request = JSON.parse(String(init?.body));
  const prompt = request.messages[1].content;
  let content: string;
  if (scenario.kind === 'translate' || scenario.kind === 'segments') {
    const values = JSON.parse(prompt) as string[];
    content = JSON.stringify(values.map(value => value.repeat(scenario.expansion ?? 1)));
  } else if (scenario.kind === 'digest') {
    content = JSON.stringify({ overview: '中文概述。'.repeat(20), items: JSON.parse(prompt).map((a: { id: string }) =>
      ({ id: a.id, theme: '文化', takeaway: '这是包含 Paris 的中文测试要点。'.repeat(4) })) });
  } else if (scenario.summaryOutputNodes) content = '<p>x</p>'.repeat(scenario.summaryOutputNodes);
  else content = '<p>' + '中文摘要保留 Paris。'.repeat(35) + '</p>';
  if (request.stream || scenario.unexpectedSSE) {
    const encoder = new TextEncoder();
    const frames: Uint8Array[] = [];
    for (let i = 0; i < content.length; i += scenario.sseChars ?? 32) frames.push(encoder.encode('data: '+JSON.stringify({choices:[{delta:{content:content.slice(i,i+(scenario.sseChars??32))}}]})+'\n\n'));
    frames.push(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    return new Response(new ReadableStream({start(c){for(const frame of frames)c.enqueue(frame);c.close();}}), {headers:{'Content-Type':'text/event-stream'}});
  }
  const text = JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  const bytes = new TextEncoder().encode(text);
  const size = scenario.responseChunkBytes ?? 16384;
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size)); c.close();
  } }), { headers: { 'Content-Type': 'application/json' } });
}

export default {
  async fetch(request: Request, bindings: { DB: D1Database; PROFILE_SCHEMA: string }) {
    const path = new URL(request.url).pathname;
    if (path === '/__profile/seed') {
      scenario = await request.json();
      globalThis.fetch = syntheticFetch as typeof fetch;
      const db = bindings.DB;
      for (const sql of bindings.PROFILE_SCHEMA.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(sql).run();
      await db.batch(['bookmarks','articles','subscriptions','config','llm_assignments','llm_configs','llm_cache','daily_digests','devices'].map(table => db.prepare(`DELETE FROM ${table}`)));
      if (scenario.password) await db.prepare("INSERT INTO config(key,value) VALUES('auth_hash',?)").bind(await hashPassword(token)).run();
      const encrypted = await encrypt('offline-test-profile-provider', enc);
      await db.prepare("INSERT INTO llm_configs(id,name,base_url,api_key_encrypted,model_name) VALUES('profile','profile','https://profile-llm.example/v1',?,'synthetic')").bind(encrypted).run();
      await db.batch(['translate','summarize'].map(kind => db.prepare('INSERT INTO llm_assignments(function_name,llm_config_id) VALUES(?,?)').bind(kind,'profile')));
      const html = String(scenario.html ?? '<p>Bonjour.</p>');
      const storage = { id:'profile-article', title:'Synthetic article', htmlContent:html, sourceUrl:'https://article.example/reading' };
      const data = new TextEncoder().encode(JSON.stringify(storage));
      let binary = ''; for (const b of data) binary += String.fromCharCode(b);
      archive = JSON.stringify({ content:btoa(binary), encoding:'base64' });
      const configs: Record<string,string> = { github_repo_owner:'synthetic',github_repo_name:'synthetic',github_token_encrypted:encrypted,github_branch:'main',github_content_path:'articles' };
      await db.batch(Object.entries(configs).map(([key,value]) => db.prepare('INSERT INTO config(key,value) VALUES(?,?)').bind(key,value)));
      const sources = scenario.kind === 'discover' ? 20 : 1;
      for(let source=0;source<sources;source++) {
        await db.prepare('INSERT INTO subscriptions(id,url,title) VALUES(?,?,?)').bind(`s${source}`,`https://feed.example/${source}`,`Feed ${source}`).run();
        const count = scenario.kind === 'discover' ? 100 : scenario.kind === 'digest' ? 20 : 1;
        await db.batch(Array.from({length:count},(_,i) => db.prepare("INSERT INTO articles(id,subscription_id,title,summary,content_path,source_url,published_at) VALUES(?,?,?,?,?,?,datetime('now'))")
          .bind(source===0&&i===0?'profile-article':`a${source}-${i}`,`s${source}`,'Title '+ 'été '.repeat(scenario.kind === 'discover' ? 100 : 20),
            scenario.kind === 'digest'?(scenario.digestMalformed?'<a'.repeat(1200):'Résumé. '.repeat(300)):'<p>Fallback</p>',scenario.kind === 'translate'||scenario.kind === 'summarize'?'articles/synthetic.json':'',`https://article.example/${source}/${i}`)));
      }
      calls = 0; githubCalls = 0;
      return Response.json({ ready:true });
    }
    if (path === '/__profile/stats') return Response.json({ calls,githubCalls });
    return app.fetch(request, { ...bindings, AUTH_TOKEN:token, ENCRYPTION_KEY:enc, AZURE_TRANSLATOR_KEY:'offline-test-profile-azure' });
  },
};
