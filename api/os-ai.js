// Salar Azimi OS · AI-functies (samenvatten, chat-review, ideeën)
// Vervangt `claude.use('sample')` uit het artifact. De Anthropic-sleutel staat alleen hier op de
// server (Vercel → Settings → Environment Variables → ANTHROPIC_API_KEY), nooit in de browser.
// Alleen ingelogde, actieve OS-leden mogen deze functie gebruiken.
const SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
const MODEL = process.env.OS_AI_MODEL || 'claude-sonnet-5-5';

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ code: 'method' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(501).json({ code: 'not_granted' });

  const auth = String(req.headers.authorization || '');
  if (!/^Bearer [\w.-]+$/.test(auth)) return res.status(401).json({ code: 'not_granted' });
  // wie is dit? (Supabase controleert het token) en is het een actief OS-lid?
  const ik = await fetch(`${SB_URL}/rest/v1/rpc/os_ik`, {
    method: 'POST', headers: { apikey: SB_KEY, authorization: auth, 'content-type': 'application/json' }, body: '{}',
  }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!ik || ik.actief === false) return res.status(403).json({ code: 'not_granted' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  const prompt = String((body && body.prompt) || '').slice(0, 60000);
  if (!prompt) return res.status(400).json({ code: 'invalid_json' });
  const images = Array.isArray(body.images) ? body.images.slice(0, 8) : [];
  const content = [];
  for (const im of images) {
    const type = /^image\/(png|jpeg|gif|webp)$/.test(im && im.type) ? im.type : null;
    if (!type || typeof im.data !== 'string' || im.data.length > 7_000_000) continue;
    content.push({ type: 'image', source: { type: 'base64', media_type: type, data: im.data } });
  }
  content.push({ type: 'text', text: prompt + '\n\nAntwoord uitsluitend met één geldig JSON-object, zonder uitleg of codeblok eromheen.' });

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 4000, messages: [{ role: 'user', content }] }),
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ code: j && j.error && j.error.type === 'rate_limit_error' ? 'rate_limited' : 'upstream' });
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    const m = text.match(/\{[\s\S]*\}/);
    let result = null;
    try { result = JSON.parse(m ? m[0] : text); } catch { return res.status(502).json({ code: 'invalid_json' }); }
    return res.status(200).json({ result });
  } catch (e) {
    return res.status(502).json({ code: 'upstream' });
  }
};
