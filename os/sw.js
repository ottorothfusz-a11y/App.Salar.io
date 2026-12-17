/* Salar Azimi OS · service worker
   Het OS laat afbeeldingen en bestanden zien via /_blob/<id>. Deze worker haalt die op uit de
   privé opslag (bucket os-assets) met het login-token van de gebruiker. Alle andere verzoeken
   gaan ongewijzigd door. */
let TOKEN = null, URL_SB = 'https://rvmvabwxmwgehwsfxbrt.supabase.co', BUCKET = 'os-assets';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
let wachters = [];
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.t === 'token') { TOKEN = d.token || null; URL_SB = d.url || URL_SB; BUCKET = d.bucket || BUCKET; wachters.forEach(f => f()); wachters = []; }
});
// na een herstart is de worker het token kwijt: vraag het opnieuw aan de open pagina
async function token() {
  if (TOKEN) return TOKEN;
  const cs = await self.clients.matchAll({ type: 'window' });
  cs.forEach(c => c.postMessage({ t: 'need-token' }));
  await new Promise(r => { wachters.push(r); setTimeout(r, 2500); });
  return TOKEN;
}
// Het OS verwijst relatief naar img/…, logo.png en databestanden. Vanaf /os komen die op de root uit;
// afbeeldingen staan in /os/, databestanden (Drive-overzicht, leads) alleen in de privé opslag.
const PRIVE = { '/drive-index.json': 'drive-index.json', '/leads-2026.json': 'leads-2026.json' };
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) return;
  if ((u.pathname.startsWith('/img/') || u.pathname === '/logo.png') && e.request.method === 'GET') {
    e.respondWith(fetch('/os' + u.pathname));
    return;
  }
  if (PRIVE[u.pathname]) { e.respondWith(uitOpslag(PRIVE[u.pathname])); return; }
  if (!u.pathname.startsWith('/_blob/')) return;
  e.respondWith((async () => {
    const id = decodeURIComponent(u.pathname.slice('/_blob/'.length));
    const tk = await token();
    if (!tk || !URL_SB || !id || id.includes('..')) return new Response('', { status: 404 });
    return haal(id, tk);
  })());
});
async function haal(id, tk) {
  const r = await fetch(`${URL_SB}/storage/v1/object/authenticated/${BUCKET}/${encodeURIComponent(id)}`, {
    headers: { authorization: 'Bearer ' + tk },
  });
  if (!r.ok) return new Response('', { status: r.status === 400 ? 404 : r.status });
  return new Response(r.body, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'private, max-age=300' } });
}
async function uitOpslag(naam) {
  const tk = await token();
  if (!tk) return new Response('', { status: 404 });
  return haal(naam, tk);
}
