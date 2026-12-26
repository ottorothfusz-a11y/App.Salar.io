// Salar Azimi OS · AI-functies (screenshots uitlezen, samenvatten, chat-review, advies)
// Vervangt `claude.use('sample')` uit het artifact. Deze route geeft het verzoek, met het token van de
// gebruiker, door aan de Supabase-functie os-ai. Daar staat de Anthropic-sleutel (secret
// ANTHROPIC_API_KEY); in de browser en hier op Vercel staat hij niet.
// os-ai controleert wie het is (alleen actieve teamleden: eigenaar, editor, lid), houdt een rem per
// persoon en in totaal bij, en stelt de vraag aan Claude.
// Antwoord: { result } of { code, detail? } met de codes die het OS al kent: not_granted,
// session_expired, rate_limited, image_rejected, refused, empty_completion, invalid_json.
const DOEL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co/functions/v1/os-ai';
const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
const WACHT_MS = 57000; // os-ai zelf wacht hooguit 50 seconden op Claude
const CODES = ['not_granted', 'session_expired', 'rate_limited', 'image_rejected', 'refused', 'empty_completion', 'invalid_json', 'method'];

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ code: 'method' });

  const auth = String(req.headers.authorization || '');
  if (!/^Bearer [\w.-]+$/.test(auth)) return res.status(401).json({ code: 'session_expired' });

  let body = null;
  try { body = req.body; if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
  if (!body || typeof body !== 'object' || !body.prompt) return res.status(400).json({ code: 'invalid_json' });

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), WACHT_MS);
  try {
    const r = await fetch(DOEL, {
      method: 'POST', signal: ctl.signal,
      headers: { apikey: SB_KEY, authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: body.prompt, images: body.images, mode: body.mode }),
    });
    const j = await r.json().catch(() => null);
    if (r.ok && j && typeof j === 'object' && 'result' in j) return res.status(200).json({ result: j.result });
    // Alleen de codes van os-ai zelf gaan door. Al het andere (functie weg, platformfout) wordt één nette code.
    if (!r.ok && j && typeof j === 'object' && CODES.includes(j.code)) return res.status(r.status).json(j.detail ? { code: j.code, detail: String(j.detail) } : { code: j.code });
    return res.status(502).json({ code: 'empty_completion', detail: 'functie_' + r.status });
  } catch (e) {
    return res.status(502).json({ code: 'empty_completion', detail: e && e.name === 'AbortError' ? 'te_lang' : 'verbinding' });
  } finally {
    clearTimeout(timer);
  }
};
