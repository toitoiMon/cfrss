/** Real HTTP browser regression fixture, localhost only, never deployed.
 * node scripts/test-sw-http.mjs 8880 old   (v15 bug reproduction)
 * node scripts/test-sw-http.mjs 8881 new   (fresh current version)
 * POST /api/test/upgrade switches the old fixture to the current SW.
 * Close/reopen the old browser page to check recovery without an in-page button.
 * Stop this process and reopen a previously cached tab to check offline startup.
 * Run in a separate browser test origin; all reading data here is synthetic.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.argv[2] || 8881);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid test port');
let old = process.argv[3] === 'old';
const broken = execFileSync('git', ['show', '55a66596b449eb00128311e6baa83bc0d261ef0c:public/sw.js'], { cwd: root });
const current = readFileSync(new URL('../public/sw.js', import.meta.url));
const script = buildSync({ entryPoints: [fileURLToPath(new URL('../test/fixtures/sw-http-browser.ts', import.meta.url))], bundle: true, write: false, format: 'esm', target: 'es2020' }).outputFiles[0].contents;
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/api/test/upgrade' && req.method === 'POST') { old = false; res.writeHead(200); res.end('current SW enabled'); return; }
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  console.log(`${req.method} ${path}`);
  if (path === '/index.html') { res.writeHead(307, { Location: '/', 'Cache-Control': 'no-store' }); res.end(); return; }
  let type = 'text/css', body = '/* synthetic static shell */';
  if (path === '/sw.js') { type = 'text/javascript'; body = old ? broken : current; }
  else if (path === '/js/main.js') { type = 'text/javascript'; body = script; }
  else if (path === '/' || path === '/deep-route') {
    type = 'text/html'; body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>SW HTTP redirect verification</title><style>body{font:16px system-ui;padding:20px}pre{font-size:13px;white-space:pre-wrap}button{min-height:44px;margin:6px}</style><h1>SW ${old ? '15' : 'current'} — HTTP重定向验证</h1><p>本机模拟数据；/index.html 实际返回307到 /。</p><button id="seed">保存模拟正文与历史</button><button id="inspect">查看真实缓存状态</button><pre></pre><script type="module" src="/js/main.js"></script></html>`;
  } else if (path === '/manifest.json') { type = 'application/json'; body = '{"name":"Local verification"}'; }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
});
server.listen(port, '127.0.0.1', () => console.log(`Synthetic SW test: http://127.0.0.1:${port}/ (${old ? 'old' : 'current'})`));
