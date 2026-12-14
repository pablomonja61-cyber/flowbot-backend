// Seguimiento (Configuración → Seguimiento): píxeles de TikTok, Kwai y
// Google, y enlaces que llevan del anuncio a WhatsApp.
const express = require('express');
const crypto = require('crypto');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');
const seg = require('../services/seguimiento');

const privado = express.Router();
privado.use(auth);
privado.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const PLATAFORMAS = ['tiktok', 'kwai', 'google'];
const ocultar = t => (t ? String(t).slice(0, 4) + '...' + String(t).slice(-4) : '');
const err = (res, msg, st = 400) => res.status(st).json({ error: msg });

// ── Píxeles ────────────────────────────────────────────────────
privado.get('/pixels', async (req, res, next) => {
  try {
    const { data, error } = await supabase.from('tracking_pixels').select('*').eq('user_id', req.user.id).order('created_at');
    if (error) throw error;
    res.json((data || []).map(p => ({ ...p, token: undefined, token_preview: ocultar(p.token), has_token: !!p.token })));
  } catch (e) { next(e); }
});

privado.post('/pixels', async (req, res, next) => {
  try {
    const { name, platform, pixel_code, token } = req.body || {};
    if (!String(name || '').trim()) return err(res, 'Ponle un nombre al píxel.');
    if (!PLATAFORMAS.includes(platform)) return err(res, 'Elige una plataforma válida.');
    if (!String(pixel_code || '').trim()) return err(res, 'Falta el código del píxel.');
    if (platform !== 'google' && !String(token || '').trim()) return err(res, 'Falta el token del píxel.');
    const { data, error } = await supabase.from('tracking_pixels').insert({
      user_id: req.user.id, name: String(name).trim().slice(0, 80), platform,
      pixel_code: String(pixel_code).trim().slice(0, 200), token: token ? String(token).trim().slice(0, 500) : null
    }).select().single();
    if (error) throw error;
    res.status(201).json({ ...data, token: undefined, token_preview: ocultar(data.token), has_token: !!data.token });
  } catch (e) { next(e); }
});

privado.delete('/pixels/:id', async (req, res, next) => {
  try {
    const { error } = await supabase.from('tracking_pixels').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Evento de prueba: manda un "Contacto" al píxel para ver si llega.
privado.post('/pixels/:id/test', async (req, res) => {
  try {
    const { data: px } = await supabase.from('tracking_pixels').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!px) return err(res, 'Píxel no encontrado.', 404);
    await seg.enviarEvento(px, 'contacto', { prueba: true, testCode: req.body?.test_event_code || undefined, telefono: '51999999999' });
    res.json({ ok: true, message: 'Evento de prueba enviado.' });
  } catch (e) {
    res.status(400).json({ error: 'No se pudo enviar: ' + (e.response?.data?.message || e.message) });
  }
});

// ── Enlaces ────────────────────────────────────────────────────
function limpiarEnlace(b) {
  const inst = Array.isArray(b.instances) ? b.instances.filter(i => i && i.connection_id).map(i => ({ connection_id: String(i.connection_id), pct: Math.max(0, Math.min(100, Number(i.pct) || 0)) })) : [];
  return {
    name: String(b.name || '').trim().slice(0, 80),
    platform: PLATAFORMAS.includes(b.platform) ? b.platform : 'tiktok',
    format: b.format === 'pagina' ? 'pagina' : 'directo',
    pixel_ids: Array.isArray(b.pixel_ids) ? b.pixel_ids.filter(Boolean).slice(0, 10) : [],
    instances: inst,
    fallback: b.fallback === 'bloquear' ? 'bloquear' : 'sortear',
    send_contact: b.send_contact !== false,
    message: String(b.message || '').slice(0, 500)
  };
}
function validarEnlace(l) {
  if (!l.name) return 'Ponle un nombre al enlace.';
  if (!l.instances.length) return 'Elige al menos una instancia de WhatsApp.';
  const suma = l.instances.reduce((a, i) => a + i.pct, 0);
  if (suma !== 100) return `La suma de los porcentajes tiene que ser 100 (ahora es ${suma}).`;
  if (l.message.trim().length < 6) return 'El mensaje necesita al menos 6 caracteres.';
  return null;
}

privado.get('/links', async (req, res, next) => {
  try {
    const { data, error } = await supabase.from('tracking_links').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false });
    if (error) throw error;
    const ids = (data || []).map(l => l.id);
    let conv = {};
    if (ids.length) {
      const { data: cl } = await supabase.from('tracking_clicks').select('link_id, conversation_id, purchase_sent').in('link_id', ids);
      (cl || []).forEach(c => { const r = conv[c.link_id] || (conv[c.link_id] = { chats: 0, ventas: 0 }); if (c.conversation_id) r.chats++; if (c.purchase_sent) r.ventas++; });
    }
    res.json((data || []).map(l => ({ ...l, chats: conv[l.id]?.chats || 0, ventas: conv[l.id]?.ventas || 0, path: '/t/' + l.slug })));
  } catch (e) { next(e); }
});

privado.post('/links', async (req, res, next) => {
  try {
    const l = limpiarEnlace(req.body || {});
    const msg = validarEnlace(l); if (msg) return err(res, msg);
    const slug = crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, '').slice(0, 7).toLowerCase() || seg.codigoNuevo().toLowerCase();
    const { data, error } = await supabase.from('tracking_links').insert({ ...l, user_id: req.user.id, slug }).select().single();
    if (error) throw error;
    res.status(201).json({ ...data, path: '/t/' + data.slug });
  } catch (e) { next(e); }
});

privado.put('/links/:id', async (req, res, next) => {
  try {
    const l = limpiarEnlace(req.body || {});
    const msg = validarEnlace(l); if (msg) return err(res, msg);
    const { data, error } = await supabase.from('tracking_links').update(l).eq('id', req.params.id).eq('user_id', req.user.id).select().single();
    if (error) throw error;
    res.json({ ...data, path: '/t/' + data.slug });
  } catch (e) { next(e); }
});

privado.delete('/links/:id', async (req, res, next) => {
  try {
    const { error } = await supabase.from('tracking_links').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Público: el clic del anuncio ───────────────────────────────
const publico = express.Router();
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function pagina(titulo, cuerpo) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(titulo)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#110E20;color:#F8FAFC;font-family:system-ui,-apple-system,sans-serif;text-align:center;padding:24px}
.s{width:34px;height:34px;border:3px solid #2E274E;border-top-color:#22C55E;border-radius:50%;margin:0 auto 18px;animation:g 1s linear infinite}@keyframes g{to{transform:rotate(360deg)}}
p{color:#94A3B8;font-size:15px}a{color:#22C55E;font-weight:600}</style></head><body><div>${cuerpo}</div></body></html>`;
}

publico.get('/:slug', async (req, res) => {
  try {
    const { data: link } = await supabase.from('tracking_links').select('*').eq('slug', String(req.params.slug).toLowerCase()).maybeSingle();
    if (!link) return res.status(404).send(pagina('Enlace no encontrado', '<p>Este enlace no existe o fue eliminado.</p>'));
    const ids = (link.instances || []).map(i => i.connection_id);
    const { data: conns } = ids.length ? await supabase.from('connections').select('id, phone_number, is_active, connection_type, qr_status').in('id', ids) : { data: [] };
    const c = seg.elegirInstancia(link.instances, conns || [], link.fallback);
    if (!c) return res.status(503).send(pagina('No disponible', '<p>En este momento no hay un número de WhatsApp disponible. Intenta en unos minutos.</p>'));
    const codigo = seg.codigoNuevo();
    const params = {}; for (const [k, v] of Object.entries(req.query || {})) params[k] = String(v).slice(0, 300);
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    await supabase.from('tracking_clicks').insert({ link_id: link.id, user_id: link.user_id, code: codigo, params, ip, ua: String(req.headers['user-agent'] || '').slice(0, 400), connection_id: c.id });
    await supabase.from('tracking_links').update({ clicks: (link.clicks || 0) + 1 }).eq('id', link.id);
    const tel = String(c.phone_number).replace(/\D/g, '');
    const url = `https://wa.me/${tel}?text=${encodeURIComponent(seg.meterCodigo(link.message, codigo))}`;
    if (link.format !== 'pagina') return res.redirect(302, url);
    res.set('Cache-Control', 'no-store');
    res.send(pagina('Abriendo WhatsApp…', `<div class="s"></div><p>Abriendo WhatsApp…</p><p style="font-size:13px">Si no se abre, <a href="${esc(url)}">toca aquí</a>.</p><script>setTimeout(function(){location.href=${JSON.stringify(url)}},700)</script>`));
  } catch (e) {
    console.error('[Seguimiento] clic:', e.message);
    res.status(500).send(pagina('Error', '<p>No se pudo abrir el enlace. Intenta de nuevo.</p>'));
  }
});

module.exports = { privado, publico };
