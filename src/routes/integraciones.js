// Claves de integraciones externas (XPag para cobros, ElevenLabs para voz).
// El secreto se guarda CIFRADO (AES-256-GCM) y nunca se devuelve completo:
// solo los últimos 4 caracteres para reconocerlo.
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');

router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const PROVEEDORES = {
  xpag: { publico: true },       // Client ID + Client Secret
  elevenlabs: { publico: false }, // API key
  utmify: { publico: false },     // Credencial de API (x-api-token)
  notasy: { publico: false },     // Token de integración (facturas NF-e)
  lowtrack: { publico: false },   // Token de API (seguimiento)
  openrouter: { publico: false }, // Clave de API (IA)
  biziva: { publico: false },     // Clave de API (IA compatible con OpenAI)
  zenith: { publico: true },      // X-API-Key + X-API-Secret (pagos)
  magn: { publico: true }         // Clave pública + clave secreta (pagos)
};

function llave() {
  const base = process.env.INTEGRATIONS_KEY || process.env.JWT_SECRET;
  if (!base) throw new Error('Falta JWT_SECRET para cifrar las claves.');
  return crypto.createHash('sha256').update('integraciones:' + base).digest();
}
function cifrar(t) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', llave(), iv);
  const e = Buffer.concat([c.update(t, 'utf8'), c.final()]);
  return [iv.toString('hex'), c.getAuthTag().toString('hex'), e.toString('hex')].join(':');
}
function descifrar(p) {
  const [iv, tag, e] = String(p).split(':').map(h => Buffer.from(h, 'hex'));
  const d = crypto.createDecipheriv('aes-256-gcm', llave(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(e), d.final()]).toString('utf8');
}
const pista = s => '••••' + String(s).slice(-4);
const publica = r => ({ id: r.id, provider: r.provider, name: r.name, public_id: r.public_id || null, secret_hint: r.secret_hint, is_active: r.is_active, created_at: r.created_at, updated_at: r.updated_at });

router.get('/', async (req, res, next) => {
  try {
    const { data, error } = await supabase.from('integration_keys').select('*').eq('user_id', req.user.id).order('created_at', { ascending: true });
    if (error) throw error;
    res.json((data || []).map(publica));
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const { provider, name, public_id, secret } = req.body || {};
    const p = PROVEEDORES[provider];
    if (!p) return res.status(400).json({ error: 'Proveedor no válido.' });
    const nombre = String(name || '').trim().slice(0, 80);
    const sec = String(secret || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Escribe un nombre.' });
    if (sec.length < 8) return res.status(400).json({ error: provider === 'xpag' ? 'Pega el Client Secret.' : provider === 'utmify' ? 'Pega la credencial de API.' : 'Pega la clave de API.' });
    const pid = String(public_id || '').trim().slice(0, 200);
    if (p.publico && !pid) return res.status(400).json({ error: 'Pega el Client ID.' });
    const { data, error } = await supabase.from('integration_keys').insert({
      user_id: req.user.id, provider, name: nombre, public_id: p.publico ? pid : null, secret_enc: cifrar(sec), secret_hint: pista(sec)
    }).select('*').single();
    if (error) throw error;
    res.status(201).json(publica(data));
  } catch (e) { next(e); }
});

router.put('/:id', async (req, res, next) => {
  try {
    const { name, public_id, secret, is_active } = req.body || {};
    const c = { updated_at: new Date().toISOString() };
    if (name !== undefined) { const n = String(name).trim().slice(0, 80); if (!n) return res.status(400).json({ error: 'Escribe un nombre.' }); c.name = n; }
    if (public_id !== undefined) c.public_id = String(public_id).trim().slice(0, 200) || null;
    if (secret) { const s = String(secret).trim(); if (s.length < 8) return res.status(400).json({ error: 'La clave es muy corta.' }); c.secret_enc = cifrar(s); c.secret_hint = pista(s); }
    if (is_active !== undefined) c.is_active = !!is_active;
    const { data, error } = await supabase.from('integration_keys').update(c).eq('id', req.params.id).eq('user_id', req.user.id).select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'No se encontró la integración.' });
    res.json(publica(data));
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase.from('integration_keys').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/** Para usar desde el servidor (flujos de voz, cobros): devuelve la clave descifrada. */
async function claveDe(userId, provider) {
  const { data } = await supabase.from('integration_keys').select('public_id, secret_enc').eq('user_id', userId).eq('provider', provider).eq('is_active', true).order('updated_at', { ascending: false }).limit(1).maybeSingle();
  if (!data) return null;
  try { return { public_id: data.public_id, secret: descifrar(data.secret_enc) }; } catch { return null; }
}

/** Una clave concreta por su id (la que eligió el bloque). */
async function claveId(userId, id) {
  if (!id) return null;
  const { data } = await supabase.from('integration_keys').select('id, provider, name, public_id, secret_enc').eq('user_id', userId).eq('id', id).eq('is_active', true).maybeSingle();
  if (!data) return null;
  try { return { id: data.id, provider: data.provider, name: data.name, public_id: data.public_id, secret: descifrar(data.secret_enc) }; } catch { return null; }
}
/** Todas las claves activas de un proveedor (para validar firmas de webhooks). */
async function clavesDe(userId, provider) {
  const { data } = await supabase.from('integration_keys').select('id, public_id, secret_enc').eq('user_id', userId).eq('provider', provider).eq('is_active', true);
  return (data || []).map(r => { try { return { id: r.id, public_id: r.public_id, secret: descifrar(r.secret_enc) }; } catch { return null; } }).filter(Boolean);
}

module.exports = router;
module.exports.claveDe = claveDe;
module.exports.claveId = claveId;
module.exports.clavesDe = clavesDe;
