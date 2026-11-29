// Local workerd sidecar, never deployed. It has no network calls or real keys.
let calls = [];
let llmCalls = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === 'api.cognitive.microsofttranslator.com' && request.headers.get('Ocp-Apim-Subscription-Key') === 'offline-test-native-mt') {
      const texts=await request.json();
      if(texts[0]?.Text==='redirect')return new Response(null,{status:307,headers:{Location:'https://redirect-target.example/no-mt-forward'}});
      if(texts[0]?.Text==='disconnect')return new Response('[{"translations":[');
      return Response.json(texts.map(({Text})=>({translations:[{text:'中文：'+Text,to:'zh-Hans'}]})));
    }
    if (url.hostname === 'runtime-fixture-control.example' && url.pathname.startsWith('/llm/')) {
      if (url.pathname === '/llm/reset') llmCalls = [];
      return Response.json({ calls: llmCalls });
    }
    if (url.hostname === 'llm-runtime.example' && request.headers.get('Authorization') === 'Bearer offline-test-runtime-llm') {
      llmCalls.push({ path: url.pathname, method: request.method });
      if (url.pathname.startsWith('/redirect/')) return new Response(null, { status: 302, headers: { Location: 'https://redirect-target.example/no-llm-forward' } });
      const body = await request.json();
      if (typeof body.stream !== 'boolean' || !Number.isInteger(body.max_tokens) || body.max_tokens <= 256) return new Response(null, { status: 400 });
      if (!body.stream) {
        const text = JSON.stringify({ choices: [{ message: { content: '完整 été 中文' }, finish_reason: url.pathname.startsWith('/length/') ? 'length' : 'stop' }] });
        if (url.pathname.startsWith('/disconnect/')) return new Response(text.slice(0, -5));
        return new Response(text, { headers: { 'Content-Type': 'application/json' } });
      }
      const content = `data: ${JSON.stringify({ choices: [{ delta: { content: '完整 été 中文' } }] })}\n\n`;
      const finish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: url.pathname.startsWith('/length/') ? 'length' : 'stop' }] })}\n\n`;
      const text = url.pathname.startsWith('/disconnect/') ? content : content + finish + 'data: [DONE]\n\n';
      return new Response(new ReadableStream({ start(c) { for (const byte of new TextEncoder().encode(text)) c.enqueue(new Uint8Array([byte])); c.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (url.hostname === 'runtime-fixture-control.example') {
      if (url.pathname === '/reset') calls = [];
      return Response.json({ calls });
    }
    // Only synthetic runtime test authorization is accepted. Never echo headers.
    const mode = /^NIS offline-test-runtime-([a-z0-9-]+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
    if (url.hostname === 'redirect-target.example') calls.push({ host: url.hostname, path: url.pathname, method: request.method });
    if (url.hostname !== 'api.frdic.com' || !mode) throw new TypeError('Unmatched outbound request blocked by local test fixture');
    calls.push({ host: url.hostname, path: url.pathname, method: request.method });
    if (mode === 'same-origin-redirect') return new Response(null, { status: 302, headers: { Location: 'https://api.frdic.com/unexpected-target' } });
    if (mode.startsWith('redirect-')) {
      return new Response(null, { status: Number(mode.slice(9)), headers: { Location: 'https://redirect-target.example/never-forward' } });
    }
    if (url.searchParams.get('language') !== 'fr' && request.method === 'GET') return new Response(null, { status: 400 });
    if (url.pathname.endsWith('/category')) {
      return Response.json({ data: [{ id: '123', name: 'Lecture', language: 'fr' }], message: '' });
    }
    if (url.pathname.endsWith('/words')) return Response.json({ data: [{ word: 'été', context_line: 'En été.' }], message: '' });
    if (url.pathname.endsWith('/word') && request.method === 'GET') return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/word') && request.method === 'POST') {
      const body = await request.json();
      if (body.language !== 'fr' || body.word !== 'été' || body.context_line !== 'En été.' || body.category_ids?.[0] !== '123') return new Response(null, { status: 400 });
      if (mode === 'post-redirect') return new Response(null, { status: 307, headers: { Location: 'https://redirect-target.example/never-forward' } });
      return Response.json({ message: 'Synthetic success' }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  },
};
