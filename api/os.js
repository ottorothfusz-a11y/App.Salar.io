// Salar Azimi OS · levert /os uit
// - De live versie staat in Supabase (os_versies), gezet via de knop "Versies" in het OS.
// - /os?versie=<id> toont een testversie (met een balk bovenaan), alleen via de onraadbare link.
// - Geen live versie of database onbereikbaar? Dan de vaste basisversie (os-basis.html).
// - Achter elke versie uit de database komt de losse laag AI-kosten (os/ai-kosten.js): melding met
//   geschatte kosten bij AI-acties en een kostenoverzicht voor eigenaren. Zo blijft die werken bij elke nieuwe versie.
const fs = require('fs');
const path = require('path');
const SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// De knop staat rechtsonder, zodat hij het profielblok linksonder in het OS niet afdekt.
const AI_KOSTEN = '<style>#osak-knop{left:auto!important;right:12px!important}</style><script src="/os/ai-kosten.js" defer></script>';
const metAiKosten = (h) => h + AI_KOSTEN;

let basis = null;
function basisHtml() {
  if (basis == null) {
    try { basis = fs.readFileSync(path.join(process.cwd(), 'os-basis.html'), 'utf8'); }
    catch (e) { basis = '<!doctype html><meta charset="utf-8"><title>OS</title><p style="font-family:sans-serif;padding:40px">Het OS kon niet laden. Probeer het over een minuut opnieuw.</p>'; }
  }
  return basis;
}
// Live versie in het geheugen van de server: niet bij elke paginalading 4+ MB uit de database halen.
let liveCache = null; // { html, at }
const LIVE_TTL = 60 * 1000;
async function live() {
  if (liveCache && Date.now() - liveCache.at < LIVE_TTL) return liveCache.html;
  const h = await uitDb(null);
  if (h) { liveCache = { html: h, at: Date.now() }; return h; }
  if (liveCache) { liveCache.at = Date.now() - LIVE_TTL + 15000; return liveCache.html; } // database traag: laatste bekende versie tonen
  return null;
}
async function uitDb(id) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/os_versie_html`, {
      method: 'POST', signal: ctl.signal,
      headers: { apikey: SB_KEY, authorization: 'Bearer ' + SB_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ p_id: id || null }),
    });
    if (!r.ok) return null;
    const h = await r.json();
    return typeof h === 'string' && h.length > 1000 ? h : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}

module.exports = async (req, res) => {
  const q = new URL(req.url, 'https://app.salarazimi.nl').searchParams;
  const versie = q.get('versie');
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('x-robots-tag', 'noindex, nofollow');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  if (versie && UUID.test(versie)) {
    const h = await uitDb(versie);
    res.setHeader('cache-control', 'no-store');
    if (!h) return res.status(404).send('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:40px">Deze testversie bestaat niet (meer).</p>');
    return res.status(200).send(metAiKosten(h.replace(/<head([^>]*)>/i, (m) => `${m}<script>window.__OS_TESTVERSIE=${JSON.stringify(versie)};</script>`)));
  }
  const h = await live();
  res.setHeader('cache-control', h ? 'public, max-age=0, s-maxage=60, stale-while-revalidate=600' : 'no-cache');
  res.setHeader('x-os-bron', h ? 'live' : 'basis');
  return res.status(200).send(h ? metAiKosten(h) : basisHtml());
};
