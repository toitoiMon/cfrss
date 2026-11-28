/** Offline native workerd CPU sampler. No .dev.vars, real Secrets or remote D1.
 * Run: node scripts/profile-phase3.mjs [output directory outside project]
 * Uses existing esbuild/Miniflare; production entry/config never changed.
 */
import { createRequire } from 'node:module';
import { mkdir, writeFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(root + '/package.json');
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { build } = require('esbuild');
const output = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(tmpdir() + '/cfrss-cpu-');
await mkdir(output, { recursive:true });
await build({entryPoints:[root+'/test/fixtures/phase3-profile.worker.ts'],bundle:true,format:'esm',platform:'browser',target:'es2022',outfile:output+'/worker.js'});
const schema = /const schema = `([\s\S]*?)`;/.exec(await readFile(root+'/test/setup.ts','utf8'))[1];
const options = convertV4MiniflareOptions({port:0,inspectorPort:0,cf:false,workers:[{name:'phase3-profile',rootPath:output,modules:true,scriptPath:output+'/worker.js',compatibilityDate:'2024-12-30',d1Databases:['DB'],bindings:{PROFILE_SCHEMA:schema},outboundService:()=>new Response('Blocked offline outbound',{status:599})}]});
options.telemetry = { enabled:false };
const mf = new Miniflare(options);
let socket;
try {
 await mf.ready;
 const inspector = await mf.getInspectorURL();
 const url = new URL(inspector); url.protocol='http:'; url.pathname='/json/list';
 const targets = await (await fetch(url)).json();
 const target = targets.find(t=>t.id.includes('phase3-profile'));
 socket = new WebSocket(target.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
 let seq=0; const pending = new Map();
 socket.addEventListener('message',event=>{const data=JSON.parse(String(event.data));if(data.id){const p=pending.get(data.id);pending.delete(data.id);data.error?p.reject(new Error('Profiler failed')):p.resolve(data.result);}});
 const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
 await send('Profiler.enable'); await send('Profiler.setSamplingInterval',{interval:100});
 const post=async(path,body)=>mf.dispatchFetch('https://offline-reader.example'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer offline-test-profile-reader','X-Device-Id':'11111111-1111-4111-8111-111111111111'},body:JSON.stringify(body)});
 const html=(chars,nodes,complex=false)=>'<article>'+Array.from({length:nodes},()=> complex
   ? '<p class="drop" onclick="bad()"><a href="https://article.example/a_(b)?x=1&amp;y=2">'+ 'Bonjour été. '.repeat(100).slice(0,Math.floor(chars/nodes))+'</a><img src="https://article.example/i" alt="photo"></p>'
   : '<p>'+ 'Bonjour été. '.repeat(Math.ceil(chars/nodes/13)).slice(0,Math.floor(chars/nodes))+'</p>').join('')+'</article>';
 const boundaryBase = '<article>'+Array.from({length:128},(_,i)=>'<span>'+ 'a'.repeat(i<64?63:62)+'</span>').join('')+'<br>'.repeat(31)+'</article>';
 const boundary = boundaryBase.replace('<article>', '<article title="'+'x'.repeat(16000-boundaryBase.length-9)+'">');
 const cases = [
  {name:'boundary-all',kind:'translate',html:boundary,expansion:2},
  {name:'boundary-escaped',kind:'translate',html:boundary.replace(/>a+/g,match=>'>'+'&'.repeat(match.length-1))},
  {name:'cached-translation',kind:'translate',html:html(8000,32),cached:true},
  {name:'cached-summary',kind:'summarize',html:html(31000,100),cached:true},
  {name:'cached-digest',kind:'digest',cached:true},
  {name:'ordinary-2000',kind:'translate',html:html(2000,8)},
  {name:'ordinary-8000',kind:'translate',html:html(8000,32)},
  {name:'ordinary-12000',kind:'translate',html:html(12000,48)},
  {name:'nodes-8000',kind:'translate',html:html(8000,128)},
  {name:'complex-8000',kind:'translate',html:html(8000,40,true)},
  {name:'expanded-8000',kind:'translate',html:html(8000,32),expansion:2},
  {name:'dense-8000',kind:'translate',html:html(8000,32),responseChunkBytes:128},
  {name:'dense-256-fragments',kind:'translate',html:html(8000,32),responseChunkBytes:16},
  {name:'expanded-dense',kind:'translate',html:html(8000,32),expansion:2,responseChunkBytes:32},
  {name:'password-baseline',kind:'baseline',password:true},
  {name:'password-8000',kind:'translate',html:html(8000,32),password:true},
  {name:'password-short',kind:'translate',html:html(2000,8),password:true},
  {name:'password-summary',kind:'summarize',html:html(31000,100),password:true},
  {name:'password-digest',kind:'digest',password:true},
  {name:'password-discover',kind:'discover',password:true},
  {name:'unexpected-dense-sse',kind:'translate',html:html(8000,32),unexpectedSSE:true,sseChars:8},
  {name:'fragment-overlimit',kind:'translate',html:html(2000,8),responseChunkBytes:1},
  {name:'reject-text',kind:'translate',html:html(8001,1)},
  {name:'reject-html',kind:'translate',html:'<p>'+ 'a'.repeat(16001)+'</p>'},
  {name:'reject-nodes',kind:'translate',html:html(2000,129)},
  {name:'reject-archive',kind:'translate',html:'a'.repeat(100000)},
  {name:'reject-elements',kind:'translate',html:'<br>'.repeat(161)},
  {name:'summary-31000',kind:'summarize',html:html(31000,100)},
  {name:'summary-complex',kind:'summarize',html:html(24000,120,true)},
  {name:'summary-malformed',kind:'summarize',html:'<script>'.repeat(512)+'x'.repeat(20000)},
  {name:'reject-summary-elements',kind:'summarize',html:'<br>'.repeat(513)},
  {name:'summary-output-boundary',kind:'summarize',html:html(31000,100),summaryOutputNodes:128},
  {name:'summary-output-complex',kind:'summarize',html:html(2000,8),summaryOutputNodes:129},
  {name:'summary-reject',kind:'summarize',html:html(64001,1)},
  {name:'digest-malformed',kind:'digest',digestMalformed:true},
  {name:'digest-20',kind:'digest'},
  {name:'discover-2000',kind:'discover'},
  {name:'discover-exclude-500',kind:'discover',exclude:Array.from({length:500},(_,i)=>`a${i%20}-${i%100}`)},
 ];
 const results=[];
 for(const scenario of cases.filter(c=>!process.argv[3] || new RegExp(process.argv[3]).test(c.name))) {
  const seeded=await post('/__profile/seed',scenario); if(!seeded.ok) throw new Error('Seed failed: '+await seeded.text());
  for(let run=0;run<4;run++) {
   // force:true keeps every translation/summary on complete generation+cache-write path.
   if(scenario.kind==='digest' && run>0 && !scenario.cached) await (await mf.getD1Database('DB')).prepare('DELETE FROM daily_digests').run();
   const path=scenario.kind==='baseline'?'/api/version':scenario.kind==='digest'?'/api/llm/digest/generate':scenario.kind==='discover'?'/api/discover':`/api/llm/${scenario.kind}`;
   const before=await (await mf.dispatchFetch('https://offline-reader.example/__profile/stats')).json();
   await send('Profiler.start');
   const response=scenario.kind==='baseline'?await mf.dispatchFetch('https://offline-reader.example/api/version',{headers:{Authorization:'Bearer offline-test-profile-reader','X-Device-Id':'11111111-1111-4111-8111-111111111111'}}):await post(path,{articleId:'profile-article',targetLanguage:'zh',force:!scenario.cached,exclude:scenario.exclude??[]});
   const body=await response.text();
   const {profile}=await send('Profiler.stop');
   const after=await (await mf.dispatchFetch('https://offline-reader.example/__profile/stats')).json();
   const byId=new Map(profile.nodes.map(n=>[n.id,n])); const parents=new Map();
   for(const n of profile.nodes)for(const child of n.children??[])parents.set(child,n.id);
   const isMock=id=>{while(id){if(byId.get(id)?.callFrame.functionName==='syntheticFetch')return true;id=parents.get(id);}return false;};
   let active=0,mock=0;const functions={};
   for(let i=0;i<(profile.samples??[]).length;i++) {const id=profile.samples[i],n=byId.get(id),us=profile.timeDeltas[i]??0;if(n?.callFrame.functionName==='(idle)')continue;active+=us;if(isMock(id))mock+=us;const fn=n?.callFrame.functionName||'(anonymous)';functions[fn]=(functions[fn]??0)+us;}
   const result={name:scenario.name,run,htmlChars:scenario.html?.length??0,status:response.status,calls:after.calls-before.calls,githubCalls:after.githubCalls-before.githubCalls,complete:scenario.kind==='baseline'&&response.ok||body.includes('[DONE]')||scenario.cached&&body.includes('cached')||scenario.kind==='digest'&&body.includes('中文概述')||scenario.kind==='discover'&&body.includes('articles'),error:/LLM_[A-Z_]+/.exec(body)?.[0]??null,activeMs:+(active/1000).toFixed(2),mockMs:+(mock/1000).toFixed(2),cpuMs:+((active-mock)/1000).toFixed(2),top:Object.entries(functions).sort((a,b)=>b[1]-a[1]).slice(0,5)};
   const expected = scenario.name.startsWith('reject-') || ['ordinary-12000','summary-reject'].includes(scenario.name) ? 'LLM_ARTICLE_TOO_LONG'
     : scenario.name === 'summary-malformed' ? 'LLM_EMPTY_RESPONSE'
     : ['fragment-overlimit','summary-output-complex'].includes(scenario.name) ? 'LLM_OUTPUT_LIMIT' : scenario.name === 'unexpected-dense-sse' ? 'LLM_PROTOCOL_ERROR' : null;
   if (expected ? result.error !== expected || result.complete : !result.complete || result.error) throw new Error('Unexpected offline outcome: '+scenario.name);
   if (expected === 'LLM_ARTICLE_TOO_LONG' && result.calls !== 0) throw new Error('Oversized article spent model quota');
   if (run > 0 && scenario.cached && result.calls !== 0) throw new Error('Cache hit spent model quota');
   if(run>0)results.push(result);
   console.log(JSON.stringify(result));
   if(run>0)await writeFile(output+`/${scenario.name}-${run}.cpuprofile`,JSON.stringify(profile));
  }
 }
 await writeFile(output+'/results.json',JSON.stringify(results,null,2));
 console.log('Offline results: '+output);
} finally {socket?.close();await mf.dispose();}
