// Local workerd sidecar, never deployed. It has no network calls or real keys.
let calls = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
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
