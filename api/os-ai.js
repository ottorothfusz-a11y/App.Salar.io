// Salar Azimi OS · AI-functies (screenshots uitlezen, samenvatten, chat-review, advies)
// Vervangt `claude.use('sample')` uit het artifact. De Anthropic-sleutel staat alleen hier op de
// server (Vercel → Settings → Environment Variables → ANTHROPIC_API_KEY), nooit in de browser.
// Alleen actieve teamleden (eigenaar, editor, lid) mogen deze functie gebruiken; klanten niet.
// Per persoon en in totaal geldt een rem per uur en per etmaal (database-functie os_ai_tik).
// Antwoordcodes zijn de codes die het OS al kent: not_granted, session_expired, rate_limited,
// image_rejected, refused, empty_completion, invalid_json.
const SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
const MODEL = process.env.OS_AI_MODEL || 'claude-sonnet-5-5';
const MAX_BEELDEN = 20;
const MAX_BEELD_TEKENS = 6000000; // base64-tekens per afbeelding

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ code: 'method' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(501).json({ code: 'not_granted' });

  const auth = String(req.headers.authorization || '');
  if (!/^Bearer [\w.-]+$/.test(auth)) return res.status(401).json({ code: 'session_expired' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ code: 'invalid_json' });
  const prompt = String(body.prompt || '').slice(0, 60000);
  if (!prompt) return res.status(400).json({ code: 'invalid_json' });
  const tekst = body.mode === 'text';
  const aangeleverd = Array.isArray(body.images) ? body.images.slice(-MAX_BEELDEN) : [];
  const content = [];
  for (const im of aangeleverd) {
    const type = /^image\/(png|jpeg|gif|webp)$/.test(im && im.type) ? im.type : null;
    if (!type || typeof im.data !== 'string' || !im.data || im.data.length > MAX_BEELD_TEKENS) continue;
    content.push({ type: 'image', source: { type: 'base64', media_type: type, data: im.data } });
  }
  if (aangeleverd.length && !content.length) return res.status(400).json({ code: 'image_rejected' });

  // Wie is dit, mag hij dit en zit hij onder de grens? (Supabase controleert het token.)
  let tik = null, tikStatus = 0;
  try {
    const t = await fetch(`${SB_URL}/rest/v1/rpc/os_ai_tik`, {
      method: 'POST', headers: { apikey: SB_KEY, authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ p_beelden: content.length }),
    });
    tikStatus = t.status;
    tik = t.ok ? await t.json().catch(() => null) : null;
  } catch (e) { tik = null; }
  if (tikStatus === 401) return res.status(401).json({ code: 'session_expired' });
  if (!tik) return res.status(502).json({ code: 'empty_completion', detail: 'database' });
  if (!tik.ok) {
    const code = tik.code === 'rate_limited' ? 'rate_limited' : tik.code === 'session_expired' ? 'session_expired' : 'not_granted';
    return res.status(code === 'rate_limited' ? 429 : code === 'session_expired' ? 401 : 403).json({ code });
  }

  content.push({ type: 'text', text: tekst ? prompt : prompt + '\n\nAntwoord uitsluitend met één geldig JSON-object, zonder uitleg of codeblok eromheen.' });

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 55000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctl.signal,
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 4000, messages: [{ role: 'user', content }] }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      // Alleen het soort fout gaat terug naar de browser (nooit de sleutel of het bericht van de klant).
      const type = String((j && j.error && j.error.type) || 'http_' + r.status);
      const bericht = String((j && j.error && j.error.message) || '');
      const detail = /credit balance/i.test(bericht) ? 'geen_tegoed' : type;
      const code = r.status === 429 || type === 'rate_limit_error' ? 'rate_limited'
        : type === 'invalid_request_error' && /image/i.test(bericht) ? 'image_rejected' : 'empty_completion';
      return res.status(502).json({ code, detail });
    }
    if (j && j.stop_reason === 'refusal') return res.status(502).json({ code: 'refused' });
    const text = ((j && j.content) || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    if (!text) return res.status(502).json({ code: 'empty_completion', detail: String((j && j.stop_reason) || 'leeg') });
    if (tekst) return res.status(200).json({ result: text });
    const m = text.match(/\{[\s\S]*\}/);
    let result = null;
    try { result = JSON.parse(m ? m[0] : text); } catch { return res.status(502).json({ code: 'invalid_json' }); }
    return res.status(200).json({ result });
  } catch (e) {
    return res.status(502).json({ code: 'empty_completion', detail: e && e.name === 'AbortError' ? 'te_lang' : 'verbinding' });
  } finally {
    clearTimeout(timer);
  }
};
