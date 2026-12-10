// Central de Llamadas: historial, panel por agente, audio, transcripción y análisis.
// WhatsApp no deja iniciar llamadas desde el bot: las salientes se hacen desde el
// WhatsApp del agente y se registran aquí; las entrantes de conexiones QR se
// registran solas (ver baileys.js → registrarLlamadaEntrante).
const express = require('express');
const router = express.Router();
const axios = require('axios');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');

router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const txt = (v, n = 500) => (v == null ? null : String(v).slice(0, n));

async function nombreAgente(id) {
  if (!id) return null;
  const { data } = await supabase.from('users').select('name,email').eq('id', id).maybeSingle();
  return data?.name || data?.email || null;
}

function filtros(q, req) {
  q = q.eq('user_id', req.user.id);
  if (req.query.connection_id) q = q.eq('connection_id', req.query.connection_id);
  if (req.query.conversation_id) q = q.eq('conversation_id', req.query.conversation_id);
  if (req.query.agent_id) q = q.eq('agent_id', req.query.agent_id);
  if (req.query.from) q = q.gte('started_at', req.query.from);
  if (req.query.to) q = q.lt('started_at', req.query.to);
  return q;
}

// GET /api/calls — historial
router.get('/', async (req, res, next) => {
  try {
    const { data, error } = await filtros(supabase.from('calls').select('*'), req)
      .order('started_at', { ascending: false }).limit(500);
    if (error) throw error;
    res.json(data || []);
  } catch (e) { next(e); }
});

// GET /api/calls/stats — dashboard
router.get('/stats', async (req, res, next) => {
  try {
    const { data, error } = await filtros(supabase.from('calls').select('started_at,duration_s,status,order_closed,agent_id,agent_name'), req).limit(5000);
    if (error) throw error;
    const rows = data || [];
    const contestadas = rows.filter(r => r.status === 'answered');
    const total_s = rows.reduce((a, r) => a + (r.duration_s || 0), 0);
    const dias = {}; const agentes = {};
    for (const r of rows) {
      const d = new Date(new Date(r.started_at).getTime() - 5 * 3600e3).toISOString().slice(0, 10);
      dias[d] = dias[d] || { llamadas: 0, pedidos: 0 };
      dias[d].llamadas++; if (r.order_closed) dias[d].pedidos++;
      const k = r.agent_id || 'sin';
      const a = agentes[k] = agentes[k] || { agent_id: r.agent_id, nombre: r.agent_name || 'Sin agente', llamadas: 0, segundos: 0, pedidos: 0 };
      a.llamadas++; a.segundos += r.duration_s || 0; if (r.order_closed) a.pedidos++;
    }
    res.json({
      llamadas: rows.length, total_s,
      promedio_s: contestadas.length ? Math.round(contestadas.reduce((a, r) => a + (r.duration_s || 0), 0) / contestadas.length) : 0,
      pedidos: rows.filter(r => r.order_closed).length,
      dias, agentes: Object.values(agentes).sort((a, b) => b.llamadas - a.llamadas),
    });
  } catch (e) { next(e); }
});

// GET /api/calls/agents — agentes que pueden aparecer en filtros
router.get('/agents', async (req, res, next) => {
  try {
    const { data } = await supabase.from('users').select('id,name,email').or(`id.eq.${req.user.id},owner_id.eq.${req.user.id}`);
    res.json((data || []).map(u => ({ id: u.id, nombre: u.name || u.email })));
  } catch (e) { next(e); }
});

// POST /api/calls — registrar una llamada (al pulsar "Llamar")
router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    let conv = null;
    if (b.conversation_id) {
      const { data } = await supabase.from('conversations').select('id,contact_name,contact_phone,connection_id').eq('id', b.conversation_id).eq('user_id', req.user.id).maybeSingle();
      if (!data) return res.status(404).json({ error: 'Chat no encontrado' });
      conv = data;
    }
    const fila = {
      user_id: req.user.id,
      connection_id: b.connection_id || conv?.connection_id || null,
      conversation_id: conv?.id || null,
      contact_name: txt(b.contact_name || conv?.contact_name, 120),
      contact_phone: txt(b.contact_phone || conv?.contact_phone, 40),
      agent_id: req.user.actualId || req.user.id,
      agent_name: await nombreAgente(req.user.actualId || req.user.id),
      direction: b.direction === 'in' ? 'in' : 'out',
      status: ['answered', 'missed', 'rejected', 'ongoing'].includes(b.status) ? b.status : 'ongoing',
      started_at: b.started_at || new Date().toISOString(),
      duration_s: Math.max(0, Math.round(Number(b.duration_s) || 0)),
      notes: txt(b.notes, 2000),
    };
    const { data, error } = await supabase.from('calls').insert(fila).select('*').single();
    if (error) throw error;
    res.json(data);
  } catch (e) { next(e); }
});

// PATCH /api/calls/:id — terminar, duración, pedido cerrado, notas, audio
router.patch('/:id', async (req, res, next) => {
  try {
    const b = req.body || {}; const c = {};
    if (b.status) c.status = ['answered', 'missed', 'rejected', 'ongoing'].includes(b.status) ? b.status : 'answered';
    if (b.duration_s !== undefined) c.duration_s = Math.max(0, Math.round(Number(b.duration_s) || 0));
    if (b.order_closed !== undefined) c.order_closed = !!b.order_closed;
    if (b.notes !== undefined) c.notes = txt(b.notes, 2000);
    if (b.audio_url !== undefined) c.audio_url = txt(b.audio_url, 1000);
    if (b.end) c.ended_at = new Date().toISOString();
    const { data, error } = await supabase.from('calls').update(c).eq('id', req.params.id).eq('user_id', req.user.id).select('*').single();
    if (error) throw error;
    res.json(data);
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase.from('calls').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /api/calls/:id/transcribe — transcribe el audio y lo analiza con IA
router.post('/:id/transcribe', async (req, res, next) => {
  try {
    const { data: call } = await supabase.from('calls').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!call) return res.status(404).json({ error: 'Llamada no encontrada' });
    if (!call.audio_url) return res.status(400).json({ error: 'Primero sube el audio de la llamada.' });
    const key = process.env.OPENAI_API_KEY;
    if (!key) return res.status(400).json({ error: 'Falta la clave de OpenAI en el servidor.' });
    const audio = await axios.get(call.audio_url, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 25 * 1024 * 1024 });
    const tipo = audio.headers['content-type'] || 'audio/mpeg';
    const ext = (tipo.split('/')[1] || 'mp3').split(';')[0].replace('mpeg', 'mp3').replace('x-m4a', 'm4a');
    const form = new FormData();
    form.append('file', new Blob([audio.data], { type: tipo }), 'llamada.' + ext);
    form.append('model', 'whisper-1');
    form.append('language', 'es');
    const t = await axios.post('https://api.openai.com/v1/audio/transcriptions', form, { headers: { Authorization: 'Bearer ' + key }, timeout: 120000 });
    const transcript = String(t.data?.text || '').trim();
    let analysis = null, cerrado = call.order_closed;
    if (transcript) {
      const r = await axios.post('https://api.openai.com/v1/chat/completions', {
        model: 'gpt-4o-mini', temperature: 0.2, response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Eres un analista de ventas. Responde SOLO JSON: {"resumen": string corto en español, "puntos": [hasta 4 observaciones útiles para el vendedor], "pedido_cerrado": boolean}' },
          { role: 'user', content: 'Transcripción de una llamada de venta por WhatsApp:\n\n' + transcript.slice(0, 12000) },
        ],
      }, { headers: { Authorization: 'Bearer ' + key }, timeout: 60000 });
      try {
        const j = JSON.parse(r.data.choices[0].message.content);
        analysis = [j.resumen, ...(j.puntos || []).map(p => '• ' + p)].filter(Boolean).join('\n');
        if (j.pedido_cerrado === true) cerrado = true;
      } catch (_) { analysis = r.data?.choices?.[0]?.message?.content || null; }
    }
    const { data, error } = await supabase.from('calls').update({ transcript, analysis, order_closed: cerrado }).eq('id', call.id).select('*').single();
    if (error) throw error;
    res.json(data);
  } catch (e) {
    const m = e.response?.data?.error?.message || e.message;
    res.status(500).json({ error: 'No se pudo transcribir: ' + m });
  }
});

module.exports = router;
