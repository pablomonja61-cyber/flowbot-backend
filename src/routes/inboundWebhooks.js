// Webhooks de entrada: cualquier sistema (N8N, Hotmart, una tienda…) manda un POST
// con JSON a una URL única; Nubify identifica o crea el lead, guarda sus datos,
// pone/quita etiquetas, mueve el Kanban y puede disparar un flujo.
const express = require('express');
const crypto = require('crypto');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');

const LIMITE_MES = 30000;
const privado = express.Router();
const publico = express.Router();

/* ───────── utilidades ───────── */
const tomar = (obj, ruta) => String(ruta).split('.').reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) && Array.isArray(o) ? Number(k) : k]), obj);
// "{data.cliente.nombre}" o texto fijo con variables mezcladas
function resolver(plantilla, payload) {
  if (plantilla == null) return '';
  return String(plantilla).replace(/\{([^{}]+)\}/g, (m, ruta) => {
    const v = tomar(payload, ruta.trim());
    if (v == null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }).trim();
}
const soloDigitos = s => String(s || '').replace(/\D/g, '');
const inicioMes = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(); };
const base = req => (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const conUrl = (w, req) => ({ ...w, url: `${base(req)}/hooks/in/${w.token}` });

/* ───────── panel (con sesión) ───────── */
privado.use(auth);
privado.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

privado.get('/', async (req, res, next) => {
  try {
    const { data, error } = await supabase.from('inbound_webhooks').select('id,name,active,token,connection_id,created_at').eq('user_id', req.user.id).order('created_at', { ascending: false });
    if (error) throw error;
    const { data: logs } = await supabase.from('inbound_webhook_logs').select('webhook_id').eq('user_id', req.user.id).gte('created_at', inicioMes()).limit(LIMITE_MES + 1);
    const por = {}; (logs || []).forEach(l => { por[l.webhook_id] = (por[l.webhook_id] || 0) + 1; });
    res.json({ consumo: (logs || []).length, limite: LIMITE_MES, webhooks: (data || []).map(w => ({ ...conUrl(w, req), disparos_mes: por[w.id] || 0 })) });
  } catch (e) { next(e); }
});

privado.post('/', async (req, res, next) => {
  try {
    const nombre = String(req.body?.name || '').trim().slice(0, 80);
    if (!nombre) return res.status(400).json({ error: 'Escribe un nombre para el webhook.' });
    const fila = { user_id: req.user.id, name: nombre, active: req.body?.active !== false, connection_id: req.body?.connection_id || null, token: crypto.randomBytes(24).toString('base64url') + '_' + crypto.randomBytes(16).toString('hex') };
    const { data, error } = await supabase.from('inbound_webhooks').insert(fila).select('*').single();
    if (error) throw error;
    res.json(conUrl(data, req));
  } catch (e) { next(e); }
});

privado.get('/:id', async (req, res, next) => {
  try {
    const { data } = await supabase.from('inbound_webhooks').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!data) return res.status(404).json({ error: 'Webhook no encontrado' });
    res.json(conUrl(data, req));
  } catch (e) { next(e); }
});

privado.put('/:id', async (req, res, next) => {
  try {
    const b = req.body || {}; const c = { updated_at: new Date().toISOString() };
    if (b.name !== undefined) c.name = String(b.name).trim().slice(0, 80) || 'Webhook';
    if (b.active !== undefined) c.active = !!b.active;
    if (b.connection_id !== undefined) c.connection_id = b.connection_id || null;
    if (b.phone_template !== undefined) c.phone_template = String(b.phone_template || '').slice(0, 300) || null;
    if (b.trigger_flow !== undefined) c.trigger_flow = !!b.trigger_flow;
    if (b.flow_id !== undefined) c.flow_id = b.flow_id || null;
    if (b.mapping !== undefined) {
      const m = b.mapping || {};
      c.mapping = { name: String(m.name || '').slice(0, 300), phone: String(m.phone || '').slice(0, 300), email: String(m.email || '').slice(0, 300),
        custom: (Array.isArray(m.custom) ? m.custom : []).slice(0, 40).map(x => ({ k: String(x.k || '').slice(0, 80), v: String(x.v || '').slice(0, 300) })).filter(x => x.k) };
    }
    if (b.tags_add !== undefined) c.tags_add = (b.tags_add || []).map(String).filter(Boolean).slice(0, 50);
    if (b.tags_remove !== undefined) c.tags_remove = (b.tags_remove || []).map(String).filter(Boolean).slice(0, 50);
    if (b.kanban !== undefined) c.kanban = (Array.isArray(b.kanban) ? b.kanban : []).slice(0, 20).map(k => ({ action: k.action === 'remove' ? 'remove' : 'create', boardId: k.boardId || null, columnId: k.columnId || null }));
    const { data, error } = await supabase.from('inbound_webhooks').update(c).eq('id', req.params.id).eq('user_id', req.user.id).select('*').single();
    if (error) throw error;
    res.json(conUrl(data, req));
  } catch (e) { next(e); }
});

privado.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase.from('inbound_webhooks').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

privado.get('/:id/logs', async (req, res, next) => {
  try {
    const { data: w } = await supabase.from('inbound_webhooks').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!w) return res.status(404).json({ error: 'Webhook no encontrado' });
    const { data, error } = await supabase.from('inbound_webhook_logs').select('*').eq('webhook_id', w.id).order('created_at', { ascending: false }).limit(1000);
    if (error) throw error;
    const cuenta = s => (data || []).filter(l => l.status === s).length;
    res.json({ total: (data || []).length, procesados: cuenta('processed'), fallos: cuenta('failed'), pendientes: cuenta('pending'), omitidos: cuenta('skipped'), logs: data || [] });
  } catch (e) { next(e); }
});

/* ───────── procesamiento ───────── */
async function procesar(w, payload) {
  const m = w.mapping || {};
  const nombre = resolver(m.name, payload).slice(0, 100);
  const email = resolver(m.email, payload).slice(0, 160);
  const telLead = soloDigitos(resolver(m.phone, payload));
  const telDisparo = soloDigitos(resolver(w.phone_template, payload)) || telLead;
  const extra = (m.custom || []).map(x => ({ k: x.k, v: resolver(x.v, payload).slice(0, 500) })).filter(x => x.v);
  if (!telDisparo) return { status: 'skipped', detail: 'El payload no trae teléfono (revisa el mapeo de Teléfono).' };

  // Contacto (siempre, aunque no haya conexión)
  await supabase.from('contacts').upsert({ user_id: w.user_id, phone: telDisparo, ...(nombre ? { name: nombre } : {}), origin: 'Webhook' }, { onConflict: 'user_id,phone', ignoreDuplicates: false });

  if (!w.connection_id) return { status: 'processed', detail: 'Lead guardado en Contactos. Sin conexión: se omitieron etiquetas, Kanban y flujo.' };
  const { data: con } = await supabase.from('connections').select('*').eq('id', w.connection_id).eq('user_id', w.user_id).maybeSingle();
  if (!con) return { status: 'failed', detail: 'La conexión del webhook ya no existe.' };

  // Chat: buscar por los 8 últimos dígitos o crearlo
  const { data: candidatos } = await supabase.from('conversations').select('*').eq('user_id', w.user_id).eq('connection_id', con.id).ilike('contact_phone', '%' + telDisparo.slice(-8)).limit(1);
  let conv = candidatos && candidatos[0];
  if (!conv) {
    const { data: nueva, error } = await supabase.from('conversations').insert({
      id: crypto.randomUUID(), user_id: w.user_id, connection_id: con.id, contact_phone: telDisparo,
      contact_name: nombre || telDisparo, status: 'active', unread_count: 0, flow_active: false, last_message_at: new Date().toISOString(),
    }).select('*').single();
    if (error) throw error;
    conv = nueva;
  }
  const cambios = {};
  if (nombre) cambios.contact_name = nombre;
  if (email) cambios.contact_email = email;
  if (extra.length) {
    const prev = Array.isArray(conv.contact_extra) ? conv.contact_extra : [];
    const mapa = new Map(prev.map(f => [f.k, f.v])); extra.forEach(f => mapa.set(f.k, f.v));
    cambios.contact_extra = [...mapa].map(([k, v]) => ({ k, v }));
  }
  if (Object.keys(cambios).length) await supabase.from('conversations').update(cambios).eq('id', conv.id);

  const { ejecutarBloque } = require('../services/bloquesFlujo');
  const ctx = { userId: w.user_id, conversationId: conv.id, contactPhone: conv.contact_phone, userMessage: '', flowId: null };
  const canalMudo = { texto: async () => {}, variables: async s => s };
  if ((w.tags_add || []).length || (w.tags_remove || []).length) await ejecutarBloque({ type: 'tag', data: { add: w.tags_add, remove: w.tags_remove } }, ctx, canalMudo);
  for (const k of w.kanban || []) if (k.columnId || k.action === 'remove') await ejecutarBloque({ type: 'kanban', data: { action: k.action, boardId: k.boardId, columnId: k.columnId } }, ctx, canalMudo);

  let nota = 'Lead actualizado.';
  if (w.trigger_flow && w.flow_id) {
    const { data: flow } = await supabase.from('flows').select('nodes').eq('id', w.flow_id).eq('user_id', w.user_id).maybeSingle();
    const ini = (flow?.nodes || []).find(n => n.type === 'start' || n.type === 'trigger');
    if (!ini) return { status: 'failed', detail: 'El flujo de destino no existe o no tiene Inicio.', conversation_id: conv.id };
    await supabase.from('conversations').update({ flow_active: true }).eq('id', conv.id);
    if (con.phone_number_id && con.access_token) {
      const { executeFlow } = require('../services/flowEngine');
      executeFlow(w.flow_id, conv.contact_phone, '', con, conv.id, ini.id).catch(e => console.error('[Webhook entrada] flujo API:', e.message));
    } else {
      const { executeFlowBaileys, activeSessions } = require('../services/baileys');
      const sock = activeSessions[con.id];
      if (!sock) return { status: 'failed', detail: 'La conexión QR no está conectada: no se pudo disparar el flujo.', conversation_id: conv.id };
      const jid = conv.last_jid || `${conv.contact_phone}@s.whatsapp.net`;
      executeFlowBaileys(w.flow_id, sock, jid, conv.contact_phone, '', conv.id, ini.id).catch(e => console.error('[Webhook entrada] flujo QR:', e.message));
    }
    nota = 'Lead actualizado y flujo disparado.';
  }
  return { status: 'processed', detail: nota, conversation_id: conv.id };
}

/* ───────── URL pública ───────── */
publico.post('/in/:token', async (req, res) => {
  try {
    const { data: w } = await supabase.from('inbound_webhooks').select('*').eq('token', req.params.token).maybeSingle();
    if (!w) return res.status(404).json({ ok: false, error: 'Webhook no encontrado' });
    let payload = req.body;
    if (payload == null || typeof payload !== 'object') payload = { valor: payload };
    await supabase.from('inbound_webhooks').update({ sample: payload, sample_at: new Date().toISOString() }).eq('id', w.id);
    const { count } = await supabase.from('inbound_webhook_logs').select('id', { count: 'exact', head: true }).eq('user_id', w.user_id).gte('created_at', inicioMes());
    if ((count || 0) >= LIMITE_MES) return res.status(429).json({ ok: false, error: 'Límite mensual de webhooks alcanzado' });
    if (!w.active) {
      await supabase.from('inbound_webhook_logs').insert({ webhook_id: w.id, user_id: w.user_id, payload, status: 'skipped', detail: 'Webhook desactivado.' });
      return res.json({ ok: true, status: 'skipped' });
    }
    const { data: log } = await supabase.from('inbound_webhook_logs').insert({ webhook_id: w.id, user_id: w.user_id, payload, status: 'pending' }).select('id').single();
    res.json({ ok: true, id: log?.id });
    let r;
    try { r = await procesar(w, payload); } catch (e) { r = { status: 'failed', detail: e.message }; }
    if (log) await supabase.from('inbound_webhook_logs').update({ status: r.status, detail: r.detail, conversation_id: r.conversation_id || null }).eq('id', log.id);
  } catch (e) {
    console.error('[Webhook entrada]', e.message);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'Error interno' });
  }
});

module.exports = { privado, publico, resolver };
