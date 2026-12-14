// Agentes de IA: "Crear con IA" (arma el agente a partir de un flujo, una
// etiqueta o el link del sitio) y "Voces" (clonar voz con ElevenLabs).
const express = require('express');
const axios = require('axios');
const multer = require('multer');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');
const integ = require('./integraciones');

const router = express.Router();
router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const subir = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 3 } });

// Junta el texto útil de un flujo (mensajes, botones, preguntas).
function textoDeFlujo(nodes) {
  const out = [];
  const visitar = v => {
    if (!v) return;
    if (typeof v === 'string') { const t = v.trim(); if (t.length > 2 && !/^https?:\/\//.test(t) && !/^[a-z0-9_-]{8,}$/i.test(t)) out.push(t); return; }
    if (Array.isArray(v)) return v.forEach(visitar);
    if (typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/^(id|type|position|x|y|width|height|color|icon|mediaUrl|url|image|src)$/i.test(k)) continue; visitar(x) }
  };
  (nodes || []).forEach(n => visitar(n.data || n));
  return [...new Set(out)].join('\n').slice(0, 9000);
}

function textoDeHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 9000);
}

router.post('/generar', async (req, res) => {
  try {
    const { callAIProvider, iaPlataformaPermitida } = require('../services/flowEngine');
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'La IA de la plataforma no está disponible ahora.' });
    if (!(await iaPlataformaPermitida(req.user.id))) return res.status(402).json({ error: 'Ya usaste todos los tokens de IA de este mes.' });
    const b = req.body || {};
    const partes = [];
    let flujoNombre = '';
    if (b.fuente === 'link') {
      if (!String(b.que_vende || '').trim()) return res.status(400).json({ error: 'Cuenta qué vendes.' });
      partes.push('Lo que vende el negocio: ' + String(b.que_vende).slice(0, 2000));
      if (b.url && /^https?:\/\//i.test(b.url)) {
        try {
          const r = await axios.get(b.url, { timeout: 12000, maxContentLength: 3 * 1024 * 1024, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NubifyBot/1.0)' }, responseType: 'text' });
          const t = textoDeHtml(r.data); if (t) partes.push('Contenido del sitio:\n' + t);
        } catch (e) { partes.push('(No se pudo leer el sitio: ' + e.message + ')'); }
      }
    } else {
      if (b.flow_id) {
        const { data: f } = await supabase.from('flows').select('name, nodes').eq('id', b.flow_id).eq('user_id', req.user.id).maybeSingle();
        if (f) { flujoNombre = f.name; partes.push(`Mensajes del flujo "${f.name}":\n` + textoDeFlujo(f.nodes)); }
      }
      if (b.tag) {
        const { data: convs } = await supabase.from('conversations').select('id').eq('user_id', req.user.id).contains('tags', [b.tag]).order('last_message_at', { ascending: false }).limit(8);
        const ids = (convs || []).map(c => c.id);
        if (ids.length) {
          const { data: msgs } = await supabase.from('messages').select('conversation_id, content, direction').in('conversation_id', ids).order('created_at', { ascending: true }).limit(400);
          const porConv = {};
          (msgs || []).forEach(m => { (porConv[m.conversation_id] = porConv[m.conversation_id] || []).push((m.direction === 'inbound' ? 'Cliente: ' : 'Negocio: ') + String(m.content || '').slice(0, 300)) });
          partes.push(`Conversaciones recientes con la etiqueta "${b.tag}":\n` + Object.values(porConv).map(l => l.slice(-25).join('\n')).join('\n---\n').slice(0, 9000));
        }
      }
      if (!partes.length && !String(b.extra || '').trim()) return res.status(400).json({ error: 'Elige un flujo, una etiqueta o escribe algo que deba saber.' });
    }
    if (String(b.extra || '').trim()) partes.push('Datos extra del dueño: ' + String(b.extra).slice(0, 2000));

    const sistema = 'Eres experto en ventas por WhatsApp en Latinoamérica. Con la información que te dan, escribe las instrucciones (system prompt) de un agente de IA que atiende clientes por WhatsApp: saca dudas, responde corto (máximo 3 líneas), en español neutro, cálido y sin inventar datos que no estén en la información. Si la persona acepta comprar, el agente debe decir que le envía los datos de pago (el pago sigue en el flujo). Responde SOLO con JSON: {"name": "nombre corto del agente", "system_prompt": "instrucciones completas en segunda persona"}.';
    const out = await callAIProvider('openai', process.env.OPENAI_API_KEY, process.env.PLATFORM_AI_MODEL || 'gpt-4o-mini', sistema, [{ role: 'user', content: partes.join('\n\n') }], 1400);
    const m = String(out || '').match(/\{[\s\S]*\}/);
    let j = null; try { j = m ? JSON.parse(m[0]) : null } catch { j = null }
    if (!j || !j.system_prompt) return res.status(502).json({ error: 'La IA no devolvió un agente válido. Intenta otra vez.' });
    try { await supabase.rpc('increment_ai_usage', { p_user: req.user.id, p_month: new Date().toISOString().slice(0, 7), p_platform: true }); } catch {}
    res.json({ name: String(j.name || flujoNombre || 'Agente').slice(0, 60), system_prompt: String(j.system_prompt).slice(0, 8000) });
  } catch (e) {
    console.error('[Agentes] generar:', e.response?.data || e.message);
    res.status(500).json({ error: 'No se pudo armar el agente: ' + (e.response?.data?.error?.message || e.message) });
  }
});

// ── Voces (ElevenLabs, con la clave de Integraciones) ──────────
async function clave(userId) {
  const c = await integ.claveDe(userId, 'elevenlabs');
  if (!c) { const e = new Error('Conecta tu clave de ElevenLabs en Configuración → Integraciones para crear voces.'); e.status = 400; throw e; }
  return c.secret;
}

router.get('/voces', async (req, res) => {
  try {
    const c = await integ.claveDe(req.user.id, 'elevenlabs');
    if (!c) return res.json({ conectada: false, voces: [] });
    const r = await axios.get('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': c.secret }, timeout: 15000 });
    const voces = (r.data?.voices || []).filter(v => v.category === 'cloned' || v.category === 'generated')
      .map(v => ({ id: v.voice_id, name: v.name, preview: v.preview_url || null, idioma: v.labels?.language || v.labels?.idioma || null }));
    res.json({ conectada: true, voces });
  } catch (e) { res.status(e.status || 502).json({ error: e.response?.data?.detail?.message || e.message }); }
});

router.post('/voces', subir.array('audios', 3), async (req, res) => {
  try {
    const key = await clave(req.user.id);
    const nombre = String(req.body?.name || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Ponle un nombre a la voz.' });
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'Adjunta de 1 a 3 audios.' });
    const FormData = require('form-data');
    const fd = new FormData();
    fd.append('name', nombre.slice(0, 60));
    fd.append('labels', JSON.stringify({ language: String(req.body?.idioma || 'es') }));
    req.files.forEach(f => fd.append('files', f.buffer, { filename: f.originalname || 'audio.mp3', contentType: f.mimetype || 'audio/mpeg' }));
    const r = await axios.post('https://api.elevenlabs.io/v1/voices/add', fd, { headers: { ...fd.getHeaders(), 'xi-api-key': key }, timeout: 90000, maxBodyLength: Infinity });
    res.status(201).json({ id: r.data?.voice_id, name: nombre });
  } catch (e) {
    const d = e.response?.data; const msg = d?.detail?.message || (typeof d?.detail === 'string' ? d.detail : null) || e.message;
    res.status(e.status || 502).json({ error: 'ElevenLabs no creó la voz: ' + msg });
  }
});

router.delete('/voces/:id', async (req, res) => {
  try {
    const key = await clave(req.user.id);
    await axios.delete('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(req.params.id), { headers: { 'xi-api-key': key }, timeout: 15000 });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 502).json({ error: e.response?.data?.detail?.message || e.message }); }
});

module.exports = router;
