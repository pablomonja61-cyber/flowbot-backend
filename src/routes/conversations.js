const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');
const axios = require('axios');
const crypto = require('crypto');
const { sendManualTextBaileys, sendManualMediaBaileys, executeFlowBaileys, activeSessions } = require('../services/baileys');
const {
  sendWhatsAppImage, sendWhatsAppVideo, sendWhatsAppAudio, sendWhatsAppDocument, sendPurchaseEventToMeta, executeFlow
} = require('../services/flowEngine');
const metaSvc = require('../services/metaProfiles');
const plans = require('../services/plans');
const { traerTodo } = require('../services/dbPaginado');

// Una conversación está "finalizada" hasta que alguien vuelve a escribir (el cliente o tú).
function estaFinalizada(c) {
  if (!c?.finished_at) return false;
  const ult = c.last_message_at ? new Date(c.last_message_at).getTime() : 0;
  return ult <= new Date(c.finished_at).getTime() + 2000;
}

// ── Envío manual por el canal correcto (compartido por mensajes y respuestas rápidas) ──
// Devuelve { ok, error }: ya no se oculta si WhatsApp rechazó el envío.
async function enviarManual(conv, { content, media_url, media_type, file_name }) {
  const esMedia = !!media_url;
  if (!conv.connections) return { ok: false, error: 'La conversación no tiene conexión' };
  const esCloudAPI = !!(conv.connections.phone_number_id && conv.connections.access_token);
  try {
    if (esCloudAPI) {
      const { phone_number_id: pnid, access_token: tok } = conv.connections;
      // Los identificadores de privacidad de Meta (BSUID, "PE.1733311707727685") van en "recipient", nunca en "to".
      const esBSUID = /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(conv.contact_phone);
      const destinatarioField = esBSUID ? { recipient: conv.contact_phone } : { to: conv.contact_phone };
      if (esMedia) {
        if (media_type === 'image') await sendWhatsAppImage(pnid, tok, conv.contact_phone, media_url, content || '', null);
        else if (media_type === 'video') await sendWhatsAppVideo(pnid, tok, conv.contact_phone, media_url, content || '', null);
        else if (media_type === 'audio') await sendWhatsAppAudio(pnid, tok, conv.contact_phone, media_url, null);
        else if (media_type === 'document') await sendWhatsAppDocument(pnid, tok, conv.contact_phone, media_url, file_name || '', null);
        else if (media_type === 'sticker') {
          await axios.post(`https://graph.facebook.com/v26.0/${pnid}/messages`,
            { messaging_product: 'whatsapp', ...destinatarioField, type: 'sticker', sticker: { link: media_url } },
            { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' } });
        } else return { ok: false, error: `Tipo de archivo no soportado: ${media_type}` };
      } else {
        await axios.post(`https://graph.facebook.com/v26.0/${pnid}/messages`,
          { messaging_product: 'whatsapp', ...destinatarioField, type: 'text', text: { body: content } },
          { headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' } });
      }
      return { ok: true };
    }
    // Conexión QR (Baileys) — usa el jid exacto guardado (puede ser @lid)
    const result = esMedia
      ? await sendManualMediaBaileys(conv.connection_id, conv.contact_phone, media_type, media_url, { caption: content, fileName: file_name }, conv.last_jid)
      : await sendManualTextBaileys(conv.connection_id, conv.contact_phone, content, conv.id, conv.last_jid);
    if (!result.success) {
      console.error('[Manual send error - QR]', result.error);
      return { ok: false, error: result.error };
    }
    return { ok: true };
  } catch (e) {
    const detalle = e.response?.data?.error?.message || e.message;
    console.error('[Manual send error]', e.response?.data || e.message);
    return { ok: false, error: detalle };
  }
}

// Envía una lista de pasos (texto/imagen/video/audio/documento/sticker) en orden. Devuelve [{index, ok, error?}]
async function enviarPasos(conv, acciones) {
    const tipos = { text: null, image: 'image', video: 'video', audio: 'audio', file: 'document', document: 'document', sticker: 'sticker' };
    const { aplicarVariablesGlobales } = require('../services/flowEngine');
    const resultados = [];
    for (let i = 0; i < acciones.length; i++) {
      const a = acciones[i] || {};
      if (!(a.type in tipos)) { resultados.push({ index: i, ok: false, error: 'Tipo no válido' }); continue; }
      const mediaType = tipos[a.type];
      let texto = typeof a.text === 'string' ? a.text : '';
      try { texto = await aplicarVariablesGlobales(conv.id, texto); } catch (_) { /* se envía tal cual */ }
      let paso;
      if (!mediaType) {
        if (!texto.trim()) { resultados.push({ index: i, ok: false, error: 'Texto vacío' }); continue; }
        paso = { content: texto };
      } else {
        let u; try { u = new URL(a.url); } catch (_) { u = null; }
        if (!u || !['https:', 'http:'].includes(u.protocol)) { resultados.push({ index: i, ok: false, error: 'Falta el archivo' }); continue; }
        // En audio y sticker WhatsApp no admite leyenda
        paso = { content: ['audio', 'sticker'].includes(mediaType) ? '' : texto, media_url: u.href, media_type: mediaType, file_name: a.fileName || '' };
      }
      const envio = await enviarManual(conv, paso);
      if (envio.ok) { await guardarSaliente(conv.id, paso); resultados.push({ index: i, ok: true }); }
      else resultados.push({ index: i, ok: false, error: envio.error });
      if (i < acciones.length - 1) await new Promise(r => setTimeout(r, 700));
    }
  return resultados;
}

async function guardarSaliente(convId, { content, media_url, media_type, file_name }) {
  const esMedia = !!media_url;
  const guardado = content || (media_type === 'document' ? `[Documento: ${file_name || 'archivo'}]` : `[${(media_type || 'Media').replace(/^\w/, c => c.toUpperCase())}]`);
  const ahora = new Date().toISOString();
  const { data: msg } = await supabase.from('messages').insert({
    conversation_id: convId, content: guardado, direction: 'outbound',
    msg_type: esMedia ? media_type : 'text', media_url: esMedia ? media_url : null, created_at: ahora
  }).select().single();
  await supabase.from('conversations').update({
    last_message: guardado.slice(0, 100), last_message_at: ahora, last_message_direction: 'outbound', bot_ever_responded: true
  }).eq('id', convId);
  return msg;
}

// ── Conversión de moneda real para el Dashboard ─────────────────
// Todos los montos de venta se guardan en Soles (PEN), la moneda del
// negocio. Cuando el usuario elige ver el Dashboard en otra moneda,
// convertimos de verdad usando tasas de cambio reales — antes solo
// se cambiaba la etiqueta sin convertir el número.
// API gratuita, sin key, 166 monedas: https://www.exchangerate-api.com/docs/free
let cacheTasasCambio = { rates: null, fetchedAt: 0 };
const UNA_HORA_MS = 60 * 60 * 1000;

async function obtenerTasasCambio() {
  const ahora = Date.now();
  if (cacheTasasCambio.rates && (ahora - cacheTasasCambio.fetchedAt) < UNA_HORA_MS) {
    return cacheTasasCambio.rates;
  }
  try {
    const { data } = await axios.get('https://open.er-api.com/v6/latest/PEN', { timeout: 8000 });
    if (data?.result === 'success' && data.rates) {
      cacheTasasCambio = { rates: data.rates, fetchedAt: ahora };
      return data.rates;
    }
  } catch (e) {
    console.error('[Dashboard] Error obteniendo tasas de cambio:', e.message);
  }
  // Si falla la API y hay un caché viejo, mejor usarlo que no convertir nada
  return cacheTasasCambio.rates || null;
}

async function convertirDesdeSoles(monto, monedaDestino) {
  if (!monedaDestino || monedaDestino === 'PEN') return monto;
  const rates = await obtenerTasasCambio();
  if (!rates || !rates[monedaDestino]) return monto; // sin tasa disponible, devuelve el original sin convertir
  return monto * rates[monedaDestino];
}
// Inversa de la anterior — para el gasto de Meta Ads, que puede venir
// en dólares u otra moneda según cómo esté configurada cada cuenta
// publicitaria, y hay que pasarlo a soles antes de sumarlo con las
// ventas (que siempre se registran en soles).
async function convertirASoles(monto, monedaOrigen) {
  if (!monedaOrigen || monedaOrigen === 'PEN') return monto;
  const rates = await obtenerTasasCambio();
  if (!rates || !rates[monedaOrigen]) return monto; // sin tasa disponible, devuelve el original sin convertir
  return monto / rates[monedaOrigen];
}
// Convierte un monto de cualquier moneda a Soles. A diferencia de convertirASoles, si no hay
// tasa de cambio devuelve null (para no guardar una venta con un valor equivocado).
async function aSolesEstricto(monto, moneda) {
  if (!moneda || moneda === 'PEN') return monto;
  const rates = await obtenerTasasCambio();
  if (!rates || !rates[moneda]) return null;
  return monto / rates[moneda];
}

function nombreMoneda(code) {
  try { return new Intl.DisplayNames(['es'], { type: 'currency' }).of(code) || code; } catch (_) { return code; }
}

router.use(auth);
// ── GET /api/conversations ────────────────────────────────────
// ── GET /api/conversations/currencies ─────────────────────────
// Lista de monedas disponibles para la venta manual (con su valor en Soles).
router.get('/currencies', async (req, res, next) => {
  try {
    const rates = await obtenerTasasCambio();
    const principales = ['PEN', 'USD', 'EUR', 'MXN', 'COP', 'CLP', 'ARS', 'BRL', 'BOB', 'UYU', 'PYG', 'VES', 'CRC', 'GTQ', 'HNL', 'NIO', 'PAB', 'DOP', 'GBP', 'CAD'];
    const codigos = rates ? Object.keys(rates).filter(c => /^[A-Z]{3}$/.test(c)) : principales;
    const lista = codigos.map(code => ({
      code,
      name: nombreMoneda(code),
      pen_per_unit: rates && rates[code] ? Number((1 / rates[code]).toFixed(6)) : null,
      popular: principales.includes(code)
    })).sort((a, b) => {
      const ia = principales.indexOf(a.code), ib = principales.indexOf(b.code);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      return a.code.localeCompare(b.code);
    });
    res.json({ base: 'PEN', updated: rates ? true : false, currencies: lista });
  } catch (err) { next(err); }
});

router.get('/', async (req, res, next) => {
  try {
    const { page = 1, is_sale, search, payments } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 200);
    const offset = req.query.offset !== undefined && Number.isFinite(Number(req.query.offset)) ? Math.max(Number(req.query.offset), 0) : (page - 1) * limit;
    let query = supabase
      .from('conversations')
      .select(`
        id, contact_phone, contact_name, last_message,
        last_message_at, unread_count, status, connection_id, tag, manual_tags, profile_pic_url, flow_active, is_blocked, finished_at, last_message_direction, bot_ever_responded, ever_replied, assigned_to, department_id, notes, contact_extra, contact_email, manual_paused, created_at, current_flow_id,
        is_sale, sale_amount, sale_amount_original, sale_currency, sale_method, sale_at, operation_code, meta_event_status, sale_closed_by,
        payment_status, payment_reason, payment_status_at, payment_requested_at, payment_resolved_from, suggested_sale_amount, suggested_operation_code, pending_payment_method,
        current_flow_id, ad_id, ad_name, campaign_name, ctwa_clid, ad_source_url, ad_headline, ad_image_url,
        connections(name)
      `, { count: 'exact' })
      .eq('user_id', req.user.id);
    if (is_sale !== undefined) query = query.eq('is_sale', is_sale === 'true');
    if (payments === 'true') {
      // Pantalla Ventas: ventas confirmadas + pagos que requieren seguimiento.
      // Los "pendientes" muy viejos se omiten para no llenar la lista.
      const hace14 = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
      query = query.or(`is_sale.eq.true,payment_status.in.(review,rejected,resolved),and(payment_status.eq.pending,payment_status_at.gte.${hace14}),and(payment_status.is.null,payment_requested_at.gte.${hace14})`);
    }
    if (typeof search === 'string' && search.trim()) {
      const termino = search.trim().slice(0, 60).replace(/[,()%*\\]/g, ' ').trim();
      if (termino) query = query.or(`contact_phone.ilike.%${termino}%,contact_name.ilike.%${termino}%`);
    }
    const { data, error, count } = await query
      .order('last_message_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) throw error;
    // "Flujo" (de dónde viene la persona) necesita salir SIEMPRE,
    // incluso en ventas ya cerradas — current_flow_id se borra apenas
    // se completa una venta, así que se busca aparte en
    // trigger_executions, que nunca se borra.
    const idsDeEstaPagina = (data || []).map(c => c.id);
    if (idsDeEstaPagina.length > 0) {
      const { data: origenes } = await supabase
        .from('trigger_executions')
        .select('conversation_id, triggers(flows(name))')
        .in('conversation_id', idsDeEstaPagina);
      const nombrePorConversacion = {};
      (origenes || []).forEach(o => { nombrePorConversacion[o.conversation_id] = o.triggers?.flows?.name; });
      data.forEach(c => { c.flow_name = nombrePorConversacion[c.id] || null; });
    }
    (data || []).forEach(c => { c.finished = estaFinalizada(c); });
    if (payments === 'true') {
      (data || []).forEach(c => {
        // Si ya pagó, sale de pendientes y de rechazados (la venta manda)
        if (c.is_sale && c.payment_status !== 'resolved') c.payment_status = 'approved';
        if (!c.payment_status && c.payment_requested_at && !c.is_sale) c.payment_status = 'pedido';
        // Monto esperado: la venta, lo que leyó la IA o el último precio que se le dio al cliente
        c.payment_amount = c.sale_amount ?? c.suggested_sale_amount ?? c.active_price ?? null;
        c.payment_method = c.sale_method || c.pending_payment_method || null;
        c.payment_date = c.sale_at || c.payment_status_at || c.last_message_at || null;
        c.payment_operation_code = c.operation_code || c.suggested_operation_code || null;
      });
    }

    res.json({ data, total: count, page: +page, limit: +limit });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/messages (envío manual) ───────
router.post('/:id/messages', plans.requireActive, async (req, res, next) => {
  try {
    const { content, direction = 'outbound', media_url, media_type, file_name } = req.body;
    const esMedia = !!media_url;
    if (!content && !esMedia) return res.status(400).json({ error: 'content o media_url requerido' });

    const { data: conv } = await supabase
      .from('conversations')
      .select('*, connections(*)')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    if (conv.is_blocked && direction === 'outbound') return res.status(403).json({ code: 'CHAT_BLOCKED', error: 'Este chat está bloqueado. Desbloquéalo para escribir.' });

    // Enviar por WhatsApp si es outbound (QR/Baileys o Cloud API, según la conexión)
    let envio = { ok: true };
    if (direction === 'outbound' && conv.connections) {
      envio = await enviarManual(conv, { content, media_url: esMedia ? media_url : null, media_type, file_name });
    }

    const contentGuardado = content || (media_type === 'document' ? `[Documento: ${file_name || 'archivo'}]` : `[${(media_type || 'Media').replace(/^\w/, c => c.toUpperCase())}]`);

    const { data: msg, error } = await supabase
      .from('messages')
      .insert({
        conversation_id: req.params.id,
        content: contentGuardado,
        direction,
        msg_type: esMedia ? media_type : 'text',
        media_url: esMedia ? media_url : null,
        created_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error) throw error;

    await supabase.from('conversations').update({
      last_message: contentGuardado.slice(0, 100),
      last_message_at: new Date().toISOString(),
      last_message_direction: direction,
      ...(direction === 'outbound' ? { bot_ever_responded: true } : {})
    }).eq('id', req.params.id);

    res.status(201).json({ ...msg, delivered: envio.ok, ...(envio.ok ? {} : { delivery_error: envio.error }) });
  } catch (err) { next(err); }
});

// ── Nota de voz grabada en Chat en vivo ──────────────────────
// Llega el audio del navegador (webm o mp4), se pasa a OGG/Opus mono
// (el formato de las notas de voz de WhatsApp) y se envía como nota de voz.
function aNotaDeVoz(buffer, ext) {
  const { execFile } = require('child_process');
  const fs = require('fs'), os = require('os'), path = require('path');
  let bin = 'ffmpeg'; try { const f = require('ffmpeg-static'); if (f && fs.existsSync(f)) bin = f; } catch (_) {}
  const base = path.join(os.tmpdir(), 'voz-' + crypto.randomUUID());
  const ent = base + '.' + (ext || 'webm'), sal = base + '.ogg';
  fs.writeFileSync(ent, buffer);
  return new Promise((ok, mal) => {
    execFile(bin, ['-y', '-i', ent, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', sal], { timeout: 60000 }, (err) => {
      try { fs.unlinkSync(ent); } catch (_) {}
      if (err) { try { fs.unlinkSync(sal); } catch (_) {} return mal(new Error('No se pudo convertir el audio')); }
      const out = fs.readFileSync(sal); try { fs.unlinkSync(sal); } catch (_) {}
      ok(out);
    });
  });
}

router.post('/:id/voice', plans.requireActive, async (req, res, next) => {
  try {
    const { data: b64, type } = req.body || {};
    if (!b64) return res.status(400).json({ error: 'Falta el audio' });
    const crudo = Buffer.from(String(b64).replace(/^data:[^;]+;base64,/, ''), 'base64');
    if (!crudo.length || crudo.length > 16 * 1024 * 1024) return res.status(400).json({ error: 'El audio está vacío o es muy grande' });

    const { data: conv } = await supabase.from('conversations').select('*, connections(*)').eq('id', req.params.id).eq('user_id', req.user.id).single();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    if (conv.is_blocked) return res.status(403).json({ code: 'CHAT_BLOCKED', error: 'Este chat está bloqueado. Desbloquéalo para escribir.' });
    if (!conv.connections) return res.status(400).json({ error: 'La conversación no tiene conexión' });

    const ext = /mp4|m4a|aac/i.test(type || '') ? 'mp4' : /ogg/i.test(type || '') ? 'ogg' : 'webm';
    const ogg = await aNotaDeVoz(crudo, ext);
    const ruta = `${req.user.id}/voz-${crypto.randomUUID()}.ogg`;
    const { error: eSub } = await supabase.storage.from('media').upload(ruta, ogg, { contentType: 'audio/ogg', upsert: false });
    if (eSub) throw eSub;
    const url = supabase.storage.from('media').getPublicUrl(ruta).data.publicUrl;

    const c = conv.connections;
    if (c.phone_number_id && c.access_token) {
      const esBSUID = /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(conv.contact_phone);
      const dest = esBSUID ? { recipient: conv.contact_phone } : { to: conv.contact_phone };
      const enviar = audio => axios.post(`https://graph.facebook.com/v26.0/${c.phone_number_id}/messages`,
        { messaging_product: 'whatsapp', ...dest, type: 'audio', audio }, { headers: { Authorization: `Bearer ${c.access_token}` } });
      try { await enviar({ link: url, voice: true }); }
      catch (e1) {
        try { await enviar({ link: url }); }
        catch (e2) { return res.status(502).json({ error: e2.response?.data?.error?.message || e2.message }); }
      }
    } else {
      const r = await sendManualMediaBaileys(conv.connection_id, conv.contact_phone, 'audio', url, {}, conv.last_jid);
      if (!r || r.success === false) return res.status(502).json({ error: r?.error || 'No se pudo enviar el audio' });
    }

    const ahora = new Date().toISOString();
    const { data: msg, error } = await supabase.from('messages').insert({
      conversation_id: conv.id, content: '[Audio]', direction: 'outbound', msg_type: 'audio', media_url: url, created_at: ahora
    }).select().single();
    if (error) throw error;
    await supabase.from('conversations').update({ last_message: '🎤 Nota de voz', last_message_at: ahora, last_message_direction: 'outbound', bot_ever_responded: true }).eq('id', conv.id);
    res.status(201).json(msg);
  } catch (err) { next(err); }
});

// ── GET /api/conversations/:id/leido — hasta cuándo leyó el cliente ──
router.get('/:id/leido', async (req, res, next) => {
  try {
    const { data } = await supabase.from('conversations').select('contact_read_at').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    res.json({ read_at: data?.contact_read_at || null });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/:id/messages ───────────────────────
router.get('/:id/messages', async (req, res, next) => {
  try {
    const { data: conv } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    // Se piden los más NUEVOS primero (la base corta en 1000 filas por
    // consulta): antes salían los 1000 más viejos y los últimos no se veían.
    const limite = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
    let q = supabase.from('messages').select('*').eq('conversation_id', req.params.id);
    if (req.query.after) q = q.gt('created_at', String(req.query.after));
    const { data: desc, error } = await q.order('created_at', { ascending: false }).limit(limite);
    if (error) throw error;
    const data = (desc || []).reverse();
    // Marcar como leído no necesita bloquear la respuesta — el usuario
    // ya tiene sus mensajes, esto puede terminar de guardarse en paralelo.
    supabase.from('conversations').update({ unread_count: 0 }).eq('id', req.params.id).then(() => {}).catch(() => {});
    res.json(data);
  } catch (err) { next(err); }
});

// ── Calcular "medianoche de hoy" en hora de Perú (America/Lima,
// UTC-5 fijo, sin horario de verano) — sin esto, el servidor usa su
// propia zona horaria (normalmente UTC en Railway), y "HOY" no
// coincide con el día real del negocio, dando números que no cuadran
// entre las tarjetas "HOY" y "30D" incluso el primer día de uso.
function inicioDeHoyLima() {
  const ahoraUTC = Date.now();
  const limaMs = ahoraUTC - 5 * 60 * 60 * 1000; // hora de Lima, en timestamp
  const limaDate = new Date(limaMs);
  const y = limaDate.getUTCFullYear();
  const m = limaDate.getUTCMonth();
  const d = limaDate.getUTCDate();
  // 00:00 en Lima equivale a 05:00 UTC del mismo día
  return new Date(Date.UTC(y, m, d, 5, 0, 0, 0));
}

// ── GET /api/conversations/stats/summary ─────────────────────
router.get('/stats/summary', async (req, res, next) => {
  try {
    const today = inicioDeHoyLima();
    const thirtyDaysAgo = new Date(today);
    thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);
    const [
      { count: total },
      { count: today_count },
      { count: active },
      { count: last30 }
    ] = await Promise.all([
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).gte('created_at', today.toISOString()),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('status', 'active'),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).gte('created_at', thirtyDaysAgo.toISOString())
    ]);
    const { count: msgs_today } = await supabase
      .from('messages')
      .select('conversations!inner(user_id)', { count: 'exact', head: true })
      .eq('conversations.user_id', req.user.id)
      .gte('created_at', today.toISOString());
    res.json({ total, today: today_count, active, messages_today: msgs_today, last_30_days: last30 });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/dashboard ─────────────────────────
// ── Calcula el rango de fechas [desde, hasta] según el preset
// elegido en el botón "Fecha" del Dashboard. Todo en hora de Lima.
function calcularRangoFechas(range, fromParam, toParam) {
  const inicioHoy = inicioDeHoyLima(); // 00:00 de hoy, en Lima
  const ahora = new Date();

  switch (range) {
    case 'yesterday': {
      const desde = new Date(inicioHoy);
      desde.setUTCDate(desde.getUTCDate() - 1);
      return { desde, hasta: inicioHoy }; // ayer completo, hasta las 00:00 de hoy
    }
    case '7d': {
      const desde = new Date(inicioHoy);
      desde.setUTCDate(desde.getUTCDate() - 7);
      return { desde, hasta: ahora };
    }
    case '14d': {
      const desde = new Date(inicioHoy);
      desde.setUTCDate(desde.getUTCDate() - 14);
      return { desde, hasta: ahora };
    }
    case '30d': {
      // Rango fijo de 30 días — lo usan los 2 gráficos de abajo del
      // Dashboard ("Contactos y ventas últimos 30 días" / "Ingresos
      // últimos 30 días"), que NO cambian con el botón "Fecha".
      const desde = new Date(inicioHoy);
      desde.setUTCDate(desde.getUTCDate() - 30);
      return { desde, hasta: ahora };
    }
    case 'last_month': {
      // Primer y último día del mes calendario ANTERIOR, en hora de Lima
      const limaMs = inicioHoy.getTime();
      const limaDate = new Date(limaMs);
      const y = limaDate.getUTCFullYear();
      const m = limaDate.getUTCMonth(); // mes actual (0-indexado)
      const desde = new Date(Date.UTC(y, m - 1, 1, 5, 0, 0, 0)); // 1ro del mes pasado, 00:00 Lima
      const hasta = new Date(Date.UTC(y, m, 1, 5, 0, 0, 0)); // 1ro de este mes, 00:00 Lima (límite exclusivo)
      return { desde, hasta };
    }
    case 'custom': {
      const desde = fromParam ? new Date(fromParam) : inicioHoy;
      // "hasta" incluye el día completo indicado (hasta las 23:59:59)
      const hasta = toParam ? new Date(new Date(toParam).getTime() + 24 * 60 * 60 * 1000) : ahora;
      return { desde, hasta };
    }
    case 'all': {
      // "TODO" — suma absolutamente todo el histórico, sin límite de
      // fecha hacia atrás.
      return { desde: new Date('2000-01-01T00:00:00.000Z'), hasta: ahora };
    }
    case 'today':
    default:
      return { desde: inicioHoy, hasta: ahora };
  }
}

router.get('/dashboard/stats', async (req, res, next) => {
  try {
    const { range = 'today', from, to } = req.query;
    const { desde, hasta } = calcularRangoFechas(range, from, to);

    const [
      { count: total_conversations },
      { count: active_conversations },
      { count: messages },
      { count: sales },
      { count: pending },
      { data: salesData },
      { data: convByDay }
    ] = await Promise.all([
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).gte('created_at', desde.toISOString()).lte('created_at', hasta.toISOString()),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('status', 'active'),
      supabase.from('messages').select('conversations!inner(user_id)', { count: 'exact', head: true }).eq('conversations.user_id', req.user.id).gte('created_at', desde.toISOString()).lte('created_at', hasta.toISOString()),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('is_sale', true).gte('sale_at', desde.toISOString()).lte('sale_at', hasta.toISOString()),
      // "Pendientes" = se le pidió el pago (payment_requested_at) pero
      // todavía no se confirmó la venta (is_sale sigue en false).
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('is_sale', false).not('payment_requested_at', 'is', null).gte('payment_requested_at', desde.toISOString()).lte('payment_requested_at', hasta.toISOString()),
      supabase.from('conversations').select('sale_amount, sale_at, contact_phone, sale_method').eq('user_id', req.user.id).eq('is_sale', true).gte('sale_at', desde.toISOString()).lte('sale_at', hasta.toISOString()),
      supabase.from('conversations').select('created_at').eq('user_id', req.user.id).gte('created_at', desde.toISOString()).lte('created_at', hasta.toISOString()).order('created_at', { ascending: true })
    ]);

    const total_revenue = (salesData || []).reduce((sum, s) => sum + (s.sale_amount || 0), 0);
    const avg_ticket = sales > 0 ? total_revenue / sales : 0;
    const conversion_rate = total_conversations > 0 ? ((sales / total_conversations) * 100).toFixed(1) : 0;

    // Fecha (YYYY-MM-DD) en hora de Lima — la fecha "cruda" del
    // timestamp UTC puede caer en el día equivocado cerca de la
    // medianoche si no se convierte primero.
    function fechaLimaYMD(fechaISO) {
      const ms = new Date(fechaISO).getTime() - 5 * 60 * 60 * 1000;
      return new Date(ms).toISOString().split('T')[0];
    }
    function diaSemanaLima(fechaISO) {
      const ms = new Date(fechaISO).getTime() - 5 * 60 * 60 * 1000;
      return new Date(ms).getUTCDay();
    }

    // Gráfico diario — siempre un punto por día dentro del rango
    // elegido (sin importar si el rango es corto, como Hoy). Esto es
    // lo que usan las mini-gráficas (sparklines) de cada tarjeta.
    const chart_granularity = 'daily';
    // Si el rango es muy largo (ej. "TODO" o un "personalizado" de
    // varios meses/años), lo topamos en 90 días para no reventar la
    // respuesta.
    const diasEnRango = Math.min(Math.ceil((hasta - desde) / (24 * 60 * 60 * 1000)) + 1, 90);
    const dailyMap = {};
    for (let i = 0; i < diasEnRango; i++) {
      const d = new Date(desde);
      d.setUTCDate(d.getUTCDate() + i);
      const key = d.toISOString().split('T')[0];
      dailyMap[key] = { date: key, conversations: 0, sales: 0, revenue: 0 };
    }
    (convByDay || []).forEach(c => {
      const key = fechaLimaYMD(c.created_at);
      if (dailyMap[key]) dailyMap[key].conversations++;
    });
    (salesData || []).forEach(s => {
      if (!s.sale_at) return;
      const key = fechaLimaYMD(s.sale_at);
      if (dailyMap[key]) {
        dailyMap[key].sales++;
        dailyMap[key].revenue += (s.sale_amount || 0);
      }
    });
    const daily_chart = Object.values(dailyMap).map(d => ({ ...d, revenue: Number(d.revenue.toFixed(2)) }));

    // Ventas/contactos por día de la semana, dentro del mismo rango.
    const weekdays = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const byWeekday = weekdays.map(day => ({ day, sales: 0, conversations: 0 }));
    (convByDay || []).forEach(c => {
      byWeekday[diaSemanaLima(c.created_at)].conversations++;
    });
    (salesData || []).forEach(s => {
      if (!s.sale_at) return;
      byWeekday[diaSemanaLima(s.sale_at)].sales++;
    });

    // Ventas por hora del día (0-23h, hora de Lima) — útil para saber
    // a qué hora conviene más estar pendiente / mandar promociones.
    const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0, conversations: 0 }));
    function horaLima(fechaISO) {
      const ms = new Date(fechaISO).getTime() - 5 * 60 * 60 * 1000;
      return new Date(ms).getUTCHours();
    }
    (convByDay || []).forEach(c => { byHour[horaLima(c.created_at)].conversations++; });
    (salesData || []).forEach(s => { if (s.sale_at) byHour[horaLima(s.sale_at)].sales++; });

    // Ventas por estado de la conversación (vendido / pendiente de
    // pago / en conversación / sin respuesta) — para el desglose de
    // "Ventas por estado".
    const { data: statusData } = await supabase
      .from('conversations')
      .select('is_sale, payment_requested_at, flow_active')
      .eq('user_id', req.user.id)
      .gte('created_at', desde.toISOString())
      .lte('created_at', hasta.toISOString());
    const byStatus = { vendido: 0, pendiente_de_pago: 0, en_conversacion: 0, sin_respuesta: 0 };
    (statusData || []).forEach(c => {
      if (c.is_sale) byStatus.vendido++;
      else if (c.payment_requested_at) byStatus.pendiente_de_pago++;
      else if (c.flow_active) byStatus.en_conversacion++;
      else byStatus.sin_respuesta++;
    });

    // Rendimiento por flujo — usa trigger_executions (que vincula de
    // forma permanente cada conversación con el disparador/flujo que
    // la originó, sin borrarse nunca) en vez de current_flow_id (que
    // sí se limpia apenas se completa una venta).
    const { data: flowPerfData } = await supabase
      .from('trigger_executions')
      .select('conversation_id, triggers(flow_id, flows(name)), conversations(is_sale, sale_amount, user_id, created_at)')
      .gte('executed_at', desde.toISOString())
      .lte('executed_at', hasta.toISOString());
    const byFlowMap = {};
    (flowPerfData || []).forEach(te => {
      if (te.conversations?.user_id !== req.user.id) return;
      const nombre = te.triggers?.flows?.name || 'Sin flujo';
      byFlowMap[nombre] ??= { flow: nombre, conversations: 0, sales: 0, revenue: 0 };
      byFlowMap[nombre].conversations++;
      if (te.conversations?.is_sale) { byFlowMap[nombre].sales++; byFlowMap[nombre].revenue += (te.conversations.sale_amount || 0); }
    });
    const byFlow = Object.values(byFlowMap).map(f => ({ ...f, revenue: Number(f.revenue.toFixed(2)) }));

    // Ventas por país — usa el código de país del número de teléfono
    // (o las primeras 2 letras si es un identificador de privacidad
    // tipo "PE.xxxx", que ya vienen con el código de país incluido).
    const PAISES_POR_CODIGO = {
      '51': 'Perú', '57': 'Colombia', '52': 'México', '54': 'Argentina',
      '56': 'Chile', '593': 'Ecuador', '58': 'Venezuela', '591': 'Bolivia',
      '595': 'Paraguay', '598': 'Uruguay', '506': 'Costa Rica', '502': 'Guatemala',
      '503': 'El Salvador', '504': 'Honduras', '505': 'Nicaragua', '507': 'Panamá',
      '34': 'España', '1': 'Estados Unidos/Canadá'
    };
    function paisDesdeNumero(phone) {
      if (!phone) return 'Desconocido';
      const bsuidMatch = /^([A-Z]{2})\./.exec(phone);
      if (bsuidMatch) {
        const nombresPorIso = { PE: 'Perú', CO: 'Colombia', MX: 'México', AR: 'Argentina', CL: 'Chile', EC: 'Ecuador', VE: 'Venezuela', BO: 'Bolivia', ES: 'España', US: 'Estados Unidos' };
        return nombresPorIso[bsuidMatch[1]] || bsuidMatch[1];
      }
      const soloDigitos = phone.replace(/\D/g, '');
      for (const codigo of ['593', '591', '595', '598', '506', '502', '503', '504', '505', '507'].concat(['51', '57', '52', '54', '56', '58', '34', '1'])) {
        if (soloDigitos.startsWith(codigo)) return PAISES_POR_CODIGO[codigo];
      }
      return 'Otro';
    }
    const byCountryMap = {};
    (salesData || []).forEach(s => {
      const pais = paisDesdeNumero(s.contact_phone);
      byCountryMap[pais] ??= { country: pais, sales: 0, revenue: 0 };
      byCountryMap[pais].sales++;
      byCountryMap[pais].revenue += (s.sale_amount || 0);
    });
    const byCountry = Object.values(byCountryMap)
      .map(c => ({ ...c, revenue: Number(c.revenue.toFixed(2)) }))
      .sort((a, b) => b.revenue - a.revenue);

    // Ventas por método de pago (Yape, Plin, etc. — el mismo texto
    // que ya guarda sale_method al confirmarse cada venta).
    const byPaymentMethodMap = {};
    (salesData || []).forEach(s => {
      const metodo = s.sale_method || 'Sin especificar';
      byPaymentMethodMap[metodo] ??= { method: metodo, sales: 0, revenue: 0 };
      byPaymentMethodMap[metodo].sales++;
      byPaymentMethodMap[metodo].revenue += (s.sale_amount || 0);
    });
    const byPaymentMethod = Object.values(byPaymentMethodMap)
      .map(m => ({ ...m, revenue: Number(m.revenue.toFixed(2)) }))
      .sort((a, b) => b.revenue - a.revenue);

    // Gasto real en Meta Ads (de todas las cuentas conectadas, de
    // todos los perfiles) para el mismo rango de fechas — usado para
    // "Gasto Meta (Ad)", ROAS y Lucro. Si algo falla o no hay ninguna
    // cuenta conectada, se deja en null (el frontend debe mostrar
    // "--"), nunca se rompe el resto del Dashboard por esto.
    let ad_spend = null;
    try {
      const cuentas = await metaSvc.listAllAccounts(req.user.id);
      if (cuentas.length > 0) {
        const since = desde.toISOString().slice(0, 10);
        const until = hasta.toISOString().slice(0, 10);
        const gastosPorCuenta = await Promise.all(cuentas.map(async cuenta => {
          try {
            const gastoOriginal = await metaSvc.withToken(req.user.id, cuenta.account_id, async token => {
              const r = await axios.get(`${metaSvc.GRAPH}/act_${cuenta.account_id}/insights`, {
                params: { access_token: token, time_range: JSON.stringify({ since, until }), fields: 'spend', level: 'account' },
                timeout: 15000
              });
              return parseFloat(r.data?.data?.[0]?.spend || 0);
            });
            // Cada cuenta publicitaria puede estar en una moneda
            // distinta (USD, etc.) — se convierte a soles con su
            // propia moneda real antes de sumarla con las demás.
            return await convertirASoles(gastoOriginal, cuenta.currency);
          } catch (e) {
            console.error(`[Dashboard] No se pudo traer el gasto de la cuenta ${cuenta.account_id}:`, metaSvc.metaError(e).message);
            return 0;
          }
        }));
        ad_spend = Number(gastosPorCuenta.reduce((a, b) => a + b, 0).toFixed(2));
      }
    } catch (e) {
      console.error('[Dashboard] Error general trayendo gasto de Meta Ads:', e.message);
    }
    const roas = ad_spend && ad_spend > 0 ? Number((total_revenue / ad_spend).toFixed(2)) : null;
    const lucro = ad_spend !== null ? Number((total_revenue - ad_spend).toFixed(2)) : null;


    // Todos los montos se calcularon en Soles (PEN) — si el frontend
    // pidió otra moneda (?currency=USD), se convierten de verdad acá,
    // con tasas de cambio reales, antes de responder.
    const monedaSolicitada = (req.query.currency || 'PEN').toUpperCase();
    const [total_revenue_conv, avg_ticket_conv, ad_spend_conv, lucro_conv] = await Promise.all([
      convertirDesdeSoles(total_revenue, monedaSolicitada),
      convertirDesdeSoles(avg_ticket, monedaSolicitada),
      ad_spend !== null ? convertirDesdeSoles(ad_spend, monedaSolicitada) : Promise.resolve(null),
      lucro !== null ? convertirDesdeSoles(lucro, monedaSolicitada) : Promise.resolve(null)
    ]);
    const tasaParaChart = monedaSolicitada === 'PEN' ? 1 : (await obtenerTasasCambio())?.[monedaSolicitada] || 1;
    const daily_chart_convertido = daily_chart.map(d => ({ ...d, revenue: Number((d.revenue * tasaParaChart).toFixed(2)) }));

    res.json({
      range,
      chart_granularity,
      from: desde.toISOString(),
      to: hasta.toISOString(),
      total_conversations: total_conversations || 0,
      active_conversations: active_conversations || 0,
      messages: messages || 0,
      sales: sales || 0,
      pending: pending || 0,
      currency: monedaSolicitada,
      total_revenue: Number(total_revenue_conv.toFixed(2)),
      avg_ticket: Number(avg_ticket_conv.toFixed(2)),
      conversion_rate: parseFloat(conversion_rate),
      daily_chart: daily_chart_convertido,
      by_weekday: byWeekday,
      by_hour: byHour,
      by_status: byStatus,
      by_flow: byFlow,
      by_country: byCountry,
      by_payment_method: byPaymentMethod,
      ad_spend: ad_spend !== null ? Number(ad_spend_conv.toFixed(2)) : null,
      roas,
      lucro: lucro !== null ? Number(lucro_conv.toFixed(2)) : null
    });
  } catch (err) {
    console.error('[Dashboard error]', err);
    next(err);
  }
});

// ── PATCH /api/conversations/:id/sale ─────────────────────────
router.patch('/:id/sale', async (req, res, next) => {
  try {
    const { is_sale, sale_amount, sale_method, operation_code } = req.body;
    // Moneda de la venta (por defecto Soles). El monto se guarda en Soles para que todos los totales sigan funcionando,
    // y además se conserva el monto original y su moneda.
    const moneda = String(req.body.currency || req.body.sale_currency || 'PEN').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(moneda)) return res.status(400).json({ error: 'Moneda no válida.' });
    const productoVenta = typeof req.body.product === 'string' ? req.body.product.trim().slice(0, 120) : undefined;
    const montoOriginal = Number(sale_amount) || 0;
    let montoSoles = montoOriginal;
    if ((is_sale ?? true) && moneda !== 'PEN' && montoOriginal > 0) {
      const conv = await aSolesEstricto(montoOriginal, moneda);
      if (conv === null) return res.status(400).json({ error: `No se pudo obtener el tipo de cambio de ${moneda}. Inténtalo de nuevo en unos minutos.` });
      montoSoles = Number(conv.toFixed(2));
    }
    // Si la conversación ya estaba marcada como venta, esto es una
    // corrección: hay que conservar la fecha original (si no, la venta
    // "salta" al día de hoy y descuadra el Dashboard), no volver a
    // avisarle a Meta y sumar al total histórico solo la diferencia.
    const { data: antes } = await supabase
      .from('conversations')
      .select('is_sale, sale_at, sale_amount')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();
    const yaEraVenta = !!(antes && antes.is_sale);
    const updates = {
      is_sale: is_sale ?? true,
      sale_amount: montoSoles,
      sale_amount_original: (is_sale ?? true) ? montoOriginal : null,
      sale_currency: (is_sale ?? true) ? moneda : null,
      ...(productoVenta !== undefined ? { sale_product: productoVenta || null } : {}),
      sale_at: (is_sale ?? true) ? ((yaEraVenta && antes.sale_at) || new Date().toISOString()) : null
    };
    if (is_sale ?? true) {
      updates.sale_closed_by = 'manual';
      if (sale_method !== undefined) updates.sale_method = sale_method || null;
      if (operation_code !== undefined) updates.operation_code = operation_code || null;
    }
    const { data, error } = await supabase
      .from('conversations')
      .update(updates)
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .select()
      .single();
    if (error) throw error;

    // Si se marcó como venta y la conexión es WhatsApp API, avisarle
    // a Meta (Conversions API) para que pueda optimizar los anuncios.
    if (is_sale && data) {
      // El evento a Meta solo la primera vez: repetirlo en una corrección
      // le contaría dos compras al anuncio.
      if (!yaEraVenta) sendPurchaseEventToMeta(req.user.id, data, montoOriginal, { currency: moneda, amountPen: montoSoles }).catch(e => console.error('[Meta Conversions API] Error inesperado:', e.message));
      // Aviso al celular (la primera vez que se marca como venta).
      if (!yaEraVenta) require('./push').avisarVenta(req.user.id, data.id);

      // Sistema de recompensas: sumar esta venta al total histórico
      // en dólares del usuario — permanente, no depende de ninguna
      // conexión de WhatsApp ni conversación (aunque se borre el
      // WhatsApp conectado, este número nunca baja, solo suma).
      (async () => {
        try {
          // En una corrección solo entra la diferencia, para no contar
          // dos veces la misma venta en el total histórico.
          const diferencia = yaEraVenta ? (montoSoles || 0) - (antes.sale_amount || 0) : (montoSoles || 0);
          if (!diferencia) return;
          const montoEnDolares = await convertirDesdeSoles(diferencia, 'USD');
          const { data: userActual } = await supabase.from('users').select('lifetime_revenue_usd').eq('id', req.user.id).single();
          const nuevoTotal = Math.max(0, (userActual?.lifetime_revenue_usd || 0) + montoEnDolares);
          await supabase.from('users').update({ lifetime_revenue_usd: nuevoTotal }).eq('id', req.user.id);
        } catch (e) {
          console.error('[Recompensas] Error sumando al total histórico:', e.message);
        }
      })();
    }

    res.json(data);
  } catch (err) { next(err); }
});

// ── PATCH /api/conversations/:id/ai-toggle ─────────────────────
// Prende/apaga el botón "IA" de una conversación específica.
// Cuando está apagado (flow_active = false), el bot se queda en
// silencio y el negocio responde manualmente. Ya funciona así en
// el backend (QR y API) — esta ruta solo expone el interruptor.
// ── PATCH /api/conversations/:id/payment-status ─────────────────
// Acciones de la pantalla Ventas: aprobar, rechazar (fraude), marcar
// como resuelto o devolver a revisión. Todo queda guardado de verdad.
router.patch('/:id/payment-status', async (req, res, next) => {
  try {
    const estados = ['pending', 'review', 'rejected', 'approved', 'resolved'];
    const { status, reason, amount, method, operation_code } = req.body || {};
    if (!estados.includes(status)) return res.status(400).json({ error: 'Estado de pago no válido.' });

    const { data: conv, error: e1 } = await supabase.from('conversations').select('*')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (e1) throw e1;
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada.' });

    const anterior = conv.payment_status || (conv.is_sale ? 'approved' : null);
    const ahora = new Date().toISOString();
    const updates = { payment_status: status, payment_status_at: ahora, payment_resolved_from: anterior };
    if (typeof reason === 'string') updates.payment_reason = reason.slice(0, 500) || null;
    let nuevaVenta = false;

    if (status === 'approved') {
      const monto = Number(amount ?? conv.sale_amount ?? conv.suggested_sale_amount);
      if (!Number.isFinite(monto) || monto <= 0) return res.status(400).json({ error: 'Indica el monto del pago para aprobarlo.' });
      nuevaVenta = !conv.is_sale;
      Object.assign(updates, {
        is_sale: true, sale_amount: monto, sale_at: conv.sale_at || ahora, payment_reason: null,
        sale_method: (method ?? conv.sale_method ?? conv.pending_payment_method) || null,
        operation_code: (operation_code ?? conv.operation_code ?? conv.suggested_operation_code) || null,
        sale_closed_by: conv.sale_closed_by || 'manual'
      });
    } else if (status === 'rejected') {
      updates.is_sale = false;                      // deja de sumar a los totales (se conserva el monto)
      if (reason === undefined) updates.payment_reason = conv.is_sale ? 'Marcado como fraude' : (conv.payment_reason || 'Rechazado manualmente');
    } else if (status === 'resolved') {
      updates.is_sale = anterior === 'approved' || (anterior === 'resolved' && !!conv.is_sale);    // resuelto desde aprobado sigue contando como venta
    } else {
      updates.is_sale = false;                      // pending / review
    }

    const { data, error } = await supabase.from('conversations').update(updates)
      .eq('id', conv.id).eq('user_id', req.user.id).select().single();
    if (error) throw error;

    if (nuevaVenta) {
      require('./push').avisarVenta(req.user.id, data.id);
      sendPurchaseEventToMeta(req.user.id, data, data.sale_amount || 0).catch(e => console.error('[Meta Conversions API] Error inesperado:', e.message));
      (async () => {
        try {
          const usd = await convertirDesdeSoles(data.sale_amount || 0, 'USD');
          const { data: u } = await supabase.from('users').select('lifetime_revenue_usd').eq('id', req.user.id).single();
          await supabase.from('users').update({ lifetime_revenue_usd: (u?.lifetime_revenue_usd || 0) + usd }).eq('id', req.user.id);
        } catch (e) { console.error('[Recompensas] Error sumando al total histórico:', e.message); }
      })();
    }
    res.json({ data });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/assign-flow ─────────────────────
// Asigna manualmente un flujo a una conversación que no activó
// ningún disparador (el cliente escribió algo distinto a la frase
// clave) — el botón verde "Seleccionar flujo" en Chat en Vivo.
router.post('/:id/assign-flow', plans.requireActive, async (req, res, next) => {
  try {
    const { flow_id } = req.body;
    if (!flow_id) return res.status(400).json({ error: 'Falta flow_id.' });

    const { data: conv, error: convError } = await supabase
      .from('conversations')
      .select('*, connections(*)')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();
    if (convError) throw convError;
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada.' });

    const { data: flow, error: flowError } = await supabase
      .from('flows')
      .select('id, name')
      .eq('id', flow_id)
      .eq('user_id', req.user.id)
      .single();
    if (flowError || !flow) return res.status(404).json({ error: 'Flujo no encontrado.' });

    await executeFlow(flow.id, conv.contact_phone, '', conv.connections, conv.id);

    res.json({ success: true, flow_name: flow.name });
  } catch (err) { next(err); }
});

router.patch('/:id/ai-toggle', async (req, res, next) => {
  try {
    const raw = req.body.active;
    // Acepta boolean real (true/false), string ("true"/"false", "1"/"0")
    // o número (1/0) — algunos frontends serializan distinto según cómo
    // arman el request, así que no hay que ser estrictos con el tipo,
    // solo con el significado.
    let active;
    if (typeof raw === 'boolean') active = raw;
    else if (typeof raw === 'string') active = raw.toLowerCase() === 'true' || raw === '1';
    else if (typeof raw === 'number') active = raw === 1;
    else active = undefined;

    if (active === undefined) {
      return res.status(400).json({ error: 'El campo "active" (true/false) es requerido' });
    }
    const { data, error } = await supabase
      .from('conversations')
      .update({ flow_active: active })
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) { next(err); }
});

// ── GET /api/conversations/:id/flows-list ──────────────────────
// Lista los flujos del usuario, para el selector del botón que
// reemplazó al de emojis en el Chat en Vivo.
router.get('/:id/flows-list', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('flows')
      .select('id, name')
      .eq('user_id', req.user.id)
      .order('name', { ascending: true });
    if (error) throw error;
    res.json(data || []);
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/activate-flow ───────────────────
// Manda un flujo COMPLETO a un cliente manualmente (sin que haya
// escrito ninguna palabra activadora) — usado cuando el negocio
// entra al chat y elige un flujo del selector. Activa el flujo
// (incluyendo sus pausas y seguimientos adjuntos, igual que un
// disparador automático) y prende el botón "IA" de la conversación.
router.post('/:id/activate-flow', plans.requireActive, async (req, res, next) => {
  try {
    const { flow_id } = req.body;
    if (!flow_id) return res.status(400).json({ error: 'flow_id requerido' });

    const { data: conv } = await supabase
      .from('conversations')
      .select('*, connections(*)')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });

    const { data: flow } = await supabase
      .from('flows')
      .select('nodes')
      .eq('id', flow_id)
      .eq('user_id', req.user.id)
      .single();
    if (!flow) return res.status(404).json({ error: 'Flujo no encontrado' });

    const startNode = (flow.nodes || []).find(n => n.type === 'start');
    if (!startNode) return res.status(400).json({ error: 'Ese flujo no tiene un nodo de Inicio configurado' });

    // Prender el botón IA — a partir de ahora el bot sí participa
    // en esta conversación (seguimientos, pausas, todo lo normal).
    await supabase.from('conversations').update({ flow_active: true }).eq('id', conv.id);

    const esCloudAPI = !!(conv.connections?.phone_number_id && conv.connections?.access_token);

    if (esCloudAPI) {
      executeFlow(flow_id, conv.contact_phone, '', conv.connections, conv.id, startNode.id).catch(err => {
        console.error('[Activar flujo manual - Cloud API]', err.message);
      });
    } else {
      const sock = activeSessions[conv.connection_id];
      if (!sock) {
        return res.status(400).json({ error: 'No hay una sesión de WhatsApp QR activa para esta conexión ahora mismo' });
      }
      const jid = conv.last_jid || `${conv.contact_phone}@s.whatsapp.net`;
      executeFlowBaileys(flow_id, sock, jid, conv.contact_phone, '', conv.id, startNode.id).catch(err => {
        console.error('[Activar flujo manual - QR]', err.message);
      });
    }

    res.json({ success: true });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════════
// DASHBOARD — detalle de ventas
// Ventas por instancia · Facturación por instancia · Ventas por estado ·
// Distribución geográfica · Historial de ventas · Rendimiento de productos
// GET /api/conversations/dashboard/sales-detail?range=today|yesterday|7d|30d|all|custom&from=&to=&currency=PEN
//     &page=1&limit=25&q=texto&connection_id=
// ════════════════════════════════════════════════════════════
const PAISES_DASH = [
  ['593', 'Ecuador', 'EC'], ['591', 'Bolivia', 'BO'], ['595', 'Paraguay', 'PY'], ['598', 'Uruguay', 'UY'],
  ['506', 'Costa Rica', 'CR'], ['502', 'Guatemala', 'GT'], ['503', 'El Salvador', 'SV'], ['504', 'Honduras', 'HN'],
  ['505', 'Nicaragua', 'NI'], ['507', 'Panamá', 'PA'], ['809', 'República Dominicana', 'DO'],
  ['51', 'Perú', 'PE'], ['57', 'Colombia', 'CO'], ['52', 'México', 'MX'], ['54', 'Argentina', 'AR'],
  ['56', 'Chile', 'CL'], ['58', 'Venezuela', 'VE'], ['55', 'Brasil', 'BR'], ['34', 'España', 'ES'], ['1', 'Estados Unidos/Canadá', 'US']
];
function paisDashboard(phone) {
  if (!phone) return { pais: 'Desconocido', iso: null };
  const b = /^([A-Z]{2})\./.exec(phone);
  if (b) { const p = PAISES_DASH.find(x => x[2] === b[1]); return { pais: p ? p[1] : b[1], iso: b[1] }; }
  const d = String(phone).replace(/\D/g, '');
  for (const [cod, nombre, iso] of PAISES_DASH) if (d.startsWith(cod)) return { pais: nombre, iso };
  return { pais: 'Otro', iso: null };
}

const ESTADOS_VENTA = {
  confirmada: 'Confirmadas', revision: 'En revisión', pendiente: 'Pago pendiente', rechazada: 'Rechazadas / fraude'
};

router.get('/dashboard/sales-detail', async (req, res, next) => {
  try {
    const { range = 'today', from, to } = req.query;
    const { desde, hasta } = calcularRangoFechas(range, from, to);
    const moneda = String(req.query.currency || 'PEN').toUpperCase();
    const factor = moneda === 'PEN' ? 1 : (await convertirDesdeSoles(1, moneda));
    const conv = n => Number(((Number(n) || 0) * factor).toFixed(2));
    const pct = (parte, total) => total > 0 ? Number(((parte / total) * 100).toFixed(1)) : 0;
    const iDesde = desde.toISOString(), iHasta = hasta.toISOString();

    const [{ data: conexiones }, { data: ventas }, { data: otros }, { data: ajustes }, { data: reglas }] = await Promise.all([
      supabase.from('connections').select('id, name, phone_number, connection_type, is_active').eq('user_id', req.user.id),
      traerTodo(() => supabase.from('conversations')
        .select('id, connection_id, contact_name, contact_phone, sale_amount, sale_amount_original, sale_currency, sale_product, operation_code, payment_status, sale_method, sale_at')
        .eq('user_id', req.user.id).eq('is_sale', true).gte('sale_at', iDesde).lt('sale_at', iHasta)
        .order('sale_at', { ascending: false }).order('id')).then(data => ({ data })),
      // Estados que NO son venta confirmada (rechazadas, en revisión, pago pedido sin confirmar)
      traerTodo(() => supabase.from('conversations')
        .select('id, sale_amount, suggested_sale_amount, payment_status, payment_status_at, payment_requested_at')
        .eq('user_id', req.user.id).eq('is_sale', false)
        .or(`and(payment_status_at.gte.${iDesde},payment_status_at.lt.${iHasta}),and(payment_requested_at.gte.${iDesde},payment_requested_at.lt.${iHasta})`)
        .order('id')).then(data => ({ data })),
      supabase.from('user_settings').select('data').eq('user_id', req.user.id).maybeSingle(),
      supabase.from('payment_rules').select('amount, context_keywords').eq('user_id', req.user.id).eq('is_active', true)
    ]);

    // ── Producto de cada venta: el guardado, o el que coincide por precio con tus productos / reglas de pago
    const productosCfg = Array.isArray(ajustes?.data?.settingsData?.products) ? ajustes.data.settingsData.products
      : Array.isArray(ajustes?.data?.products) ? ajustes.data.products : [];
    const porPrecio = new Map();
    for (const p of productosCfg) {
      const nombre = p?.name || p?.title, precio = Number(p?.price ?? p?.amount);
      if (nombre && Number.isFinite(precio) && !porPrecio.has(precio)) porPrecio.set(precio, String(nombre));
    }
    for (const r of reglas || []) {
      const precio = Number(r.amount), nombre = String(r.context_keywords || '').split(',')[0].trim();
      if (nombre && Number.isFinite(precio) && !porPrecio.has(precio)) porPrecio.set(precio, nombre.charAt(0).toUpperCase() + nombre.slice(1));
    }
    const productoDe = v => v.sale_product || porPrecio.get(Number(v.sale_amount_original ?? v.sale_amount)) || porPrecio.get(Number(v.sale_amount)) || 'Sin producto';

    const lista = ventas || [];
    const totalPen = lista.reduce((a, v) => a + (Number(v.sale_amount) || 0), 0);
    const mapaCon = new Map((conexiones || []).map(c => [c.id, c]));

    // ── Ventas / facturación por instancia (todas las conexiones activas, aunque tengan 0)
    const porInst = new Map((conexiones || []).filter(c => c.is_active !== false).map(c => [c.id, { connection_id: c.id, instancia: c.name, numero: c.phone_number, tipo: c.connection_type === 'qr' ? 'qr' : 'api', operaciones: 0, facturacion_pen: 0 }]));
    for (const v of lista) {
      const c = mapaCon.get(v.connection_id);
      if (!porInst.has(v.connection_id)) porInst.set(v.connection_id, { connection_id: v.connection_id, instancia: c?.name || 'Conexión eliminada', numero: c?.phone_number || null, tipo: c?.connection_type === 'qr' ? 'qr' : 'api', operaciones: 0, facturacion_pen: 0 });
      const f = porInst.get(v.connection_id); f.operaciones++; f.facturacion_pen += Number(v.sale_amount) || 0;
    }
    const por_instancia = [...porInst.values()].map(f => ({
      connection_id: f.connection_id, instancia: f.instancia, numero: f.numero, tipo: f.tipo,
      operaciones: f.operaciones, facturacion: conv(f.facturacion_pen),
      porcentaje_operaciones: pct(f.operaciones, lista.length), porcentaje_facturacion: pct(f.facturacion_pen, totalPen)
    })).sort((a, b) => b.facturacion - a.facturacion);

    // ── Ventas por estado
    const est = { confirmada: { n: 0, m: 0 }, revision: { n: 0, m: 0 }, pendiente: { n: 0, m: 0 }, rechazada: { n: 0, m: 0 } };
    for (const v of lista) { est.confirmada.n++; est.confirmada.m += Number(v.sale_amount) || 0; }
    for (const o of otros || []) {
      const monto = Number(o.sale_amount ?? o.suggested_sale_amount) || 0;
      let k = null;
      if (o.payment_status === 'rejected') k = 'rechazada';
      else if (o.payment_status === 'review' || o.payment_status === 'pending') k = 'revision';
      else if (o.payment_requested_at && !o.payment_status) k = 'pendiente';
      if (k) { est[k].n++; est[k].m += monto; }
    }
    const totalEst = Object.values(est).reduce((a, e) => a + e.n, 0);
    const por_estado = Object.entries(est).map(([clave, e]) => ({ estado: clave, etiqueta: ESTADOS_VENTA[clave], cantidad: e.n, monto: conv(e.m), porcentaje: pct(e.n, totalEst) }));

    // ── Distribución geográfica
    const paises = new Map();
    for (const v of lista) {
      const { pais, iso } = paisDashboard(v.contact_phone);
      if (!paises.has(pais)) paises.set(pais, { pais, iso, ventas: 0, ingresos_pen: 0 });
      const p = paises.get(pais); p.ventas++; p.ingresos_pen += Number(v.sale_amount) || 0;
    }
    const por_pais = [...paises.values()].map(p => ({ pais: p.pais, iso: p.iso, ventas: p.ventas, ingresos: conv(p.ingresos_pen), porcentaje_ventas: pct(p.ventas, lista.length), porcentaje_ingresos: pct(p.ingresos_pen, totalPen) }))
      .sort((a, b) => b.ingresos - a.ingresos);

    // ── Rendimiento de productos + participación en el total
    const prods = new Map();
    for (const v of lista) {
      const n = productoDe(v);
      if (!prods.has(n)) prods.set(n, { producto: n, ventas: 0, ingresos_pen: 0 });
      const p = prods.get(n); p.ventas++; p.ingresos_pen += Number(v.sale_amount) || 0;
    }
    const productos = [...prods.values()].map(p => ({
      producto: p.producto, ventas: p.ventas, ingresos: conv(p.ingresos_pen),
      ticket_promedio: conv(p.ventas ? p.ingresos_pen / p.ventas : 0),
      participacion: pct(p.ingresos_pen, totalPen), participacion_ventas: pct(p.ventas, lista.length)
    })).sort((a, b) => b.ingresos - a.ingresos);

    // ── Historial: pagos confirmados del período (tabla paginada)
    const q = String(req.query.q || '').trim().toLowerCase();
    const filtroCon = req.query.connection_id ? String(req.query.connection_id) : null;
    let filas = lista;
    if (filtroCon) filas = filas.filter(v => v.connection_id === filtroCon);
    const nombreMon = v => v.sale_currency || 'PEN';
    if (q) {
      filas = filas.filter(v => {
        const c = mapaCon.get(v.connection_id);
        return [v.contact_name, v.contact_phone, productoDe(v), v.operation_code, v.id, c?.name, c?.phone_number].some(x => String(x || '').toLowerCase().includes(q));
      });
    }
    const limite = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 200);
    const pagina = Math.max(parseInt(req.query.page) || 1, 1);
    const pagFilas = filas.slice((pagina - 1) * limite, pagina * limite).map(v => {
      const c = mapaCon.get(v.connection_id);
      const valor = Number(v.sale_amount_original ?? v.sale_amount) || 0;
      return {
        conversation_id: v.id, connection_id: v.connection_id,
        instancia: c?.name || 'Conexión eliminada', numero_instancia: c?.phone_number || null,
        numero_lead: v.contact_phone, cliente: v.contact_name || v.contact_phone || '—',
        producto: productoDe(v), id: v.operation_code || ('V-' + String(v.id).replace(/-/g, '').slice(0, 8).toUpperCase()),
        valor, moneda: nombreMon(v), valor_en_moneda_dashboard: conv(v.sale_amount), metodo: v.sale_method || null,
        fecha: v.sale_at,
        acciones: { ver_chat: true, reenviar_a_meta: true }
      };
    });

    res.json({
      range, desde: iDesde, hasta: iHasta, currency: moneda,
      resumen: { ventas: lista.length, ingresos: conv(totalPen), ticket_promedio: conv(lista.length ? totalPen / lista.length : 0) },
      por_instancia, por_estado, por_pais, productos,
      historial: { page: pagina, limit: limite, total: filas.length, pages: Math.max(Math.ceil(filas.length / limite), 1), rows: pagFilas }
    });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════════
// DASHBOARD — Funnel de conversión (WhatsApp)
// Leads → Clics (en anuncio) → Respondieron → Ventas
// GET /api/conversations/dashboard/funnel?range=today|yesterday|7d|30d|all|custom&from=&to=&connection_id=
// Grupo (cohorte): los chats que NACIERON en el período. Cada etapa cuenta cuántos de
// ellos llegaron ahí, así los porcentajes nunca pasan de 100 %.
//   leads        = chats nuevos
//   clics        = chats que llegaron desde un anuncio (tienen ctwa_clid)
//   respondieron = chats donde el cliente contestó al menos una vez
//   ventas       = chats que terminaron en venta confirmada
// ════════════════════════════════════════════════════════════
router.get('/dashboard/funnel', async (req, res, next) => {
  try {
    const { range = 'today', from, to, connection_id } = req.query;
    const { desde, hasta } = calcularRangoFechas(range, from, to);
    const iDesde = desde.toISOString(), iHasta = hasta.toISOString();
    const pct = (parte, total) => total > 0 ? Number(((parte / total) * 100).toFixed(1)) : 0;

    const filas = await traerTodo(() => {
      let q = supabase.from('conversations')
        .select('id, ctwa_clid, ever_replied, is_sale')
        .eq('user_id', req.user.id)
        .gte('created_at', iDesde).lt('created_at', iHasta)
        .order('id');
      if (connection_id) q = q.eq('connection_id', connection_id);
      return q;
    });

    let ventasPeriodoQ = supabase.from('conversations')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', req.user.id).eq('is_sale', true)
      .gte('sale_at', iDesde).lt('sale_at', iHasta);
    if (connection_id) ventasPeriodoQ = ventasPeriodoQ.eq('connection_id', connection_id);
    const { count: ventasPeriodo } = await ventasPeriodoQ;

    const leads = filas.length;
    const clics = filas.filter(f => !!f.ctwa_clid).length;
    const respondieron = filas.filter(f => f.ever_replied === true).length;
    const ventas = filas.filter(f => f.is_sale === true).length;

    res.json({
      range, desde: iDesde, hasta: iHasta,
      etapas: [
        { clave: 'leads',        nombre: 'Leads',        valor: leads,        pct_leads: leads ? 100 : 0, pct_anterior: leads ? 100 : 0 },
        { clave: 'clics',        nombre: 'Clics',        valor: clics,        pct_leads: pct(clics, leads),        pct_anterior: pct(clics, leads) },
        { clave: 'respondieron', nombre: 'Respondieron', valor: respondieron, pct_leads: pct(respondieron, leads), pct_anterior: pct(respondieron, leads) },
        { clave: 'ventas',       nombre: 'Ventas',       valor: ventas,       pct_leads: pct(ventas, leads),       pct_anterior: pct(ventas, respondieron) }
      ],
      conversion_total: pct(ventas, leads),
      ventas_del_periodo: ventasPeriodo || 0
    });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/dashboard/sales-by-flow ─────────────
// Cuántas ventas (y cuánto ingreso) generó cada flujo — para el
// gráfico de barras "¿Qué flujo vende más?" del Dashboard.
router.get('/dashboard/sales-by-flow', async (req, res, next) => {
  try {
    // 1. Todos los triggers del usuario, con el nombre de su flujo
    const { data: triggers } = await supabase
      .from('triggers')
      .select('id, flow_id, flows(id, name)')
      .eq('user_id', req.user.id);

    if (!triggers?.length) return res.json({ flows: [] });

    const triggerIds = triggers.map(t => t.id);
    const triggerToFlow = {};
    triggers.forEach(t => { triggerToFlow[t.id] = t.flows; });

    // 2. Todas las ejecuciones de esos triggers
    const { data: executions } = await supabase
      .from('trigger_executions')
      .select('trigger_id, conversation_id')
      .in('trigger_id', triggerIds);

    if (!executions?.length) return res.json({ flows: [] });

    // 3. Conversaciones involucradas, para saber cuáles terminaron en venta
    const convIds = [...new Set(executions.map(e => e.conversation_id).filter(Boolean))];
    const { data: convs } = await supabase
      .from('conversations')
      .select('id, is_sale, sale_amount')
      .in('id', convIds);

    const convMap = {};
    (convs || []).forEach(c => { convMap[c.id] = c; });

    // 4. Agrupar por flujo — una conversación cuenta una sola vez por
    // flujo aunque el trigger se haya ejecutado varias veces ahí.
    const porFlujo = {};
    const conversacionesContadasPorFlujo = {};

    for (const exec of executions) {
      const flow = triggerToFlow[exec.trigger_id];
      if (!flow) continue;
      const flowId = flow.id;
      if (!porFlujo[flowId]) {
        porFlujo[flowId] = { flow_id: flowId, flow_name: flow.name || 'Sin nombre', sales: 0, revenue: 0, conversations: 0 };
        conversacionesContadasPorFlujo[flowId] = new Set();
      }
      if (conversacionesContadasPorFlujo[flowId].has(exec.conversation_id)) continue;
      conversacionesContadasPorFlujo[flowId].add(exec.conversation_id);

      porFlujo[flowId].conversations += 1;
      const conv = convMap[exec.conversation_id];
      if (conv?.is_sale) {
        porFlujo[flowId].sales += 1;
        porFlujo[flowId].revenue += parseFloat(conv.sale_amount || 0);
      }
    }

    const flows = Object.values(porFlujo)
      .map(f => ({ ...f, revenue: Number(f.revenue.toFixed(2)) }))
      .sort((a, b) => b.sales - a.sales);

    res.json({ flows });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/dashboard/sales-by-hour ──────────────
// Ventas de HOY agrupadas por hora (0-23), en hora de Perú — para el
// gráfico "ACTIVIDAD CADA 1H". Se reinicia solo cada día, porque
// solo mira las ventas de hoy (no acumula entre días).
router.get('/dashboard/sales-by-hour', async (req, res, next) => {
  try {
    const inicioHoy = inicioDeHoyLima();

    const { data: ventasHoy } = await supabase
      .from('conversations')
      .select('sale_at')
      .eq('user_id', req.user.id)
      .eq('is_sale', true)
      .gte('sale_at', inicioHoy.toISOString());

    // 24 horas en 0, listas para llenar
    const porHora = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0 }));

    for (const v of (ventasHoy || [])) {
      if (!v.sale_at) continue;
      // Convertir la hora UTC guardada a hora de Lima (UTC-5 fijo)
      const ms = new Date(v.sale_at).getTime() - 5 * 60 * 60 * 1000;
      const horaLima = new Date(ms).getUTCHours();
      porHora[horaLima].sales += 1;
    }

    res.json({ hours: porHora });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/rewards ──────────────────────────────
// Sistema de recompensas por dinero generado históricamente (en
// dólares, acumulado para siempre, sin importar si se cambia o
// borra la conexión de WhatsApp).
const NIVELES_RECOMPENSA = [
  { nivel: 1, nombre: 'Novato', min: 0, max: 10000 },
  { nivel: 2, nombre: 'Vendedor Pro', min: 10000, max: 50000 },
  { nivel: 3, nombre: 'Disparador de Elite', min: 50000, max: 100000 },
  { nivel: 4, nombre: 'Leyenda de Ventas', min: 100000, max: 200000 }
];

router.get('/rewards', async (req, res, next) => {
  try {
    const { data: user } = await supabase
      .from('users')
      .select('lifetime_revenue_usd')
      .eq('id', req.user.id)
      .single();

    const total = user?.lifetime_revenue_usd || 0;

    // Encontrar el nivel actual — el último tramo donde el total ya
    // superó el mínimo (si superó los 200k, se queda en el último
    // nivel, mostrando la barra llena).
    let nivelActual = NIVELES_RECOMPENSA[0];
    for (const n of NIVELES_RECOMPENSA) {
      if (total >= n.min) nivelActual = n;
    }

    const progresoEnNivel = Math.min(total - nivelActual.min, nivelActual.max - nivelActual.min);
    const metaDelNivel = nivelActual.max - nivelActual.min;

    res.json({
      total_usd: Number(total.toFixed(2)),
      nivel: nivelActual.nivel,
      nombre_nivel: nivelActual.nombre,
      progreso_usd: Number(progresoEnNivel.toFixed(2)),
      meta_usd: metaDelNivel,
      nivel_maximo_alcanzado: total >= NIVELES_RECOMPENSA[NIVELES_RECOMPENSA.length - 1].max
    });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/dashboard/ranking-tiendas ────────────
// Métricas por CADA WhatsApp conectado por separado (cada conexión
// es una "tienda") — para la tabla de ranking del Dashboard.
router.get('/dashboard/ranking-tiendas', async (req, res, next) => {
  try {
    const { data: conexiones } = await supabase
      .from('connections')
      .select('id, name, phone_number')
      .eq('user_id', req.user.id);

    if (!conexiones?.length) return res.json({ tiendas: [] });

    const monedaSolicitada = (req.query.currency || 'PEN').toUpperCase();
    const inicioMes = new Date(); inicioMes.setDate(1); inicioMes.setHours(0, 0, 0, 0);

    const tiendas = await Promise.all(conexiones.map(async (conn) => {
      const [
        { count: contactos },
        { count: mensajes },
        { count: ventas },
        { data: ventasData },
        { data: ventasMesData }
      ] = await Promise.all([
        supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('connection_id', conn.id),
        supabase.from('messages').select('conversations!inner(connection_id)', { count: 'exact', head: true }).eq('conversations.connection_id', conn.id),
        supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('connection_id', conn.id).eq('is_sale', true),
        supabase.from('conversations').select('sale_amount, ad_id').eq('connection_id', conn.id).eq('is_sale', true),
        supabase.from('conversations').select('sale_amount').eq('connection_id', conn.id).eq('is_sale', true).gte('sale_at', inicioMes.toISOString())
      ]);

      const facturacionSoles = (ventasData || []).reduce((sum, v) => sum + (v.sale_amount || 0), 0);
      const ingresosMesSoles = (ventasMesData || []).reduce((sum, v) => sum + (v.sale_amount || 0), 0);
      const ticketPromSoles = ventas > 0 ? facturacionSoles / ventas : 0;
      const tasaDeCierre = contactos > 0 ? ((ventas / contactos) * 100) : 0;

      // ROAS por tienda: se busca el gasto real de los anuncios
      // puntuales que trajeron a ESTOS clientes (por su ad_id), no el
      // gasto general de la cuenta — así cada WhatsApp tiene su ROAS
      // real, aunque compartan la misma cuenta publicitaria.
      const adIds = [...new Set((ventasData || []).map(v => v.ad_id).filter(Boolean))];
      let gastoAnuncios = 0;
      if (adIds.length > 0) {
        const gastos = await Promise.all(adIds.map(async adId => {
          try {
            return await metaSvc.withToken(req.user.id, null, async token => {
              const r = await axios.get(`${metaSvc.GRAPH}/${adId}/insights`, {
                params: { access_token: token, date_preset: 'maximum', fields: 'spend' },
                timeout: 15000
              });
              return parseFloat(r.data?.data?.[0]?.spend || 0);
            });
          } catch (e) {
            return 0; // anuncio viejo/inaccesible — no debe tumbar el ranking completo
          }
        }));
        gastoAnuncios = gastos.reduce((a, b) => a + b, 0);
      }
      // El gasto de Meta ya viene en la moneda de cada cuenta publicitaria
      // mezclada — se aproxima convirtiendo con la tasa general, igual
      // que el resto del Dashboard (no hay forma más precisa sin saber
      // la cuenta exacta de cada anuncio individual).
      const roasTienda = gastoAnuncios > 0 ? Number((facturacionSoles / gastoAnuncios).toFixed(2)) : null;

      const [facturacion, ticketProm, ingresosMes] = await Promise.all([
        convertirDesdeSoles(facturacionSoles, monedaSolicitada),
        convertirDesdeSoles(ticketPromSoles, monedaSolicitada),
        convertirDesdeSoles(ingresosMesSoles, monedaSolicitada)
      ]);

      return {
        connection_id: conn.id,
        tienda: conn.name || conn.phone_number || 'Sin nombre',
        contactos: contactos || 0,
        mensajes: mensajes || 0,
        ventas: ventas || 0,
        facturacion: Number(facturacion.toFixed(2)),
        ingresos_mes: Number(ingresosMes.toFixed(2)),
        ticket_promedio: Number(ticketProm.toFixed(2)),
        tasa_de_cierre: Number(tasaDeCierre.toFixed(1)),
        roas: roasTienda
      };
    }));

    tiendas.sort((a, b) => b.facturacion - a.facturacion);

    res.json({ currency: monedaSolicitada, tiendas });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/send-purchase-event ────────────
// Reenvía el evento Purchase a Meta para una venta ya registrada
// (botón "Enviar compra a Meta" del Chat en Vivo).
router.post('/:id/send-purchase-event', async (req, res, next) => {
  try {
    const { data: conv, error } = await supabase
      .from('conversations').select('*')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (error) throw error;
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada.' });
    if (!conv.is_sale) return res.status(400).json({ error: 'Esta conversación todavía no tiene una venta registrada.' });
    await sendPurchaseEventToMeta(req.user.id, conv, conv.sale_amount_original ?? conv.sale_amount ?? 0, { reenvio: true, currency: conv.sale_currency || undefined });
    const { data: despues } = await supabase.from('conversations').select('meta_event_status').eq('id', conv.id).maybeSingle();
    res.json({ success: true, meta_event_status: despues?.meta_event_status || null });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/messages/audio ──────────────────
// Audio grabado en el navegador → se sube a Meta y se envía (API Oficial).
let multer = null;
try { multer = require('multer'); } catch (e) { console.warn('[Audio] multer no está instalado: npm i multer'); }
const audioUpload = multer
  ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } })
  : { single: () => (req, res) => res.status(501).json({ error: 'Falta instalar multer en el servidor (npm i multer).' }) };
router.post('/:id/messages/audio', plans.requireActive, audioUpload.single('audio'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo de audio.' });
    const { data: conv, error: convError } = await supabase
      .from('conversations').select('*, connections(*)')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (convError) throw convError;
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada.' });
    if (conv.is_blocked) return res.status(403).json({ code: 'CHAT_BLOCKED', error: 'Este chat está bloqueado. Desbloquéalo para escribir.' });
    const { phone_number_id, access_token } = conv.connections || {};
    if (!phone_number_id || !access_token) return res.status(400).json({ error: 'El envío de audio por ahora solo está disponible para conexiones de API Oficial.' });

    const form = new FormData();
    form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || 'audio.ogg');
    form.append('messaging_product', 'whatsapp');
    const uploadRes = await fetch(`https://graph.facebook.com/v26.0/${phone_number_id}/media`, { method: 'POST', headers: { Authorization: `Bearer ${access_token}` }, body: form });
    const uploadData = await uploadRes.json();
    if (!uploadRes.ok) return res.status(502).json({ error: 'No se pudo subir el audio a Meta: ' + (uploadData.error?.message || 'error desconocido') });

    const esBsuid = /^[A-Z]{2}\.\w+/.test(String(conv.contact_phone || ''));
    const destino = esBsuid ? { recipient: conv.contact_phone, recipient_type: 'individual' } : { to: conv.contact_phone };
    const sendRes = await fetch(`https://graph.facebook.com/v26.0/${phone_number_id}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...destino, type: 'audio', audio: { id: uploadData.id } })
    });
    const sendData = await sendRes.json();
    if (!sendRes.ok) return res.status(502).json({ error: 'No se pudo enviar el audio: ' + (sendData.error?.message || 'error desconocido') });

    const { data: msg, error: insertError } = await supabase.from('messages')
      .insert({ conversation_id: req.params.id, content: '[Audio]', direction: 'outbound', msg_type: 'audio', created_at: new Date().toISOString() })
      .select().single();
    if (insertError) console.error('[Audio] No se pudo guardar el mensaje:', insertError.message);
    await supabase.from('conversations').update({ last_message: '[Audio]', last_message_at: new Date().toISOString(), last_message_direction: 'outbound', bot_ever_responded: true }).eq('id', req.params.id);
    res.status(201).json(msg || { success: true });
  } catch (err) { next(err); }
});

// ── PUT /api/conversations/:id/tags (etiquetas manuales del chat) ──

// ── POST /api/conversations/:id/quick-reply ───────────────────
// Envía una respuesta rápida completa (texto, imagen, video, audio, documento, sticker) en orden.
// Body: { actions: [{ type, text, url, fileName }] }
router.post('/:id/quick-reply', plans.requireActive, async (req, res, next) => {
  try {
    const acciones = Array.isArray(req.body?.actions) ? req.body.actions.slice(0, 20) : [];
    if (!acciones.length) return res.status(400).json({ error: 'La respuesta rápida no tiene pasos' });
    const { data: conv } = await supabase.from('conversations').select('*, connections(*)')
      .eq('id', req.params.id).eq('user_id', req.user.id).single();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    if (conv.is_blocked) return res.status(403).json({ code: 'CHAT_BLOCKED', error: 'Este chat está bloqueado. Desbloquéalo para escribir.' });

    const resultados = await enviarPasos(conv, acciones);
    const enviados = resultados.filter(r => r.ok).length;
    res.status(enviados ? 200 : 502).json({ sent: enviados, total: acciones.length, results: resultados });
  } catch (err) { next(err); }
});

// ── PATCH /api/conversations/:id/block ────────────────────────
// Bloquear / desbloquear un chat. Bloqueado: el bot no responde, no se inician flujos
// ni seguimientos, y tampoco se pueden enviar mensajes desde el panel. Lo que llegue se sigue guardando.
router.patch('/:id/block', async (req, res, next) => {
  try {
    const raw = req.body?.blocked;
    const blocked = typeof raw === 'boolean' ? raw : (typeof raw === 'string' ? raw.toLowerCase() === 'true' || raw === '1' : (typeof raw === 'number' ? raw === 1 : undefined));
    if (blocked === undefined) return res.status(400).json({ error: 'El campo "blocked" (true/false) es requerido' });
    const { data: conv } = await supabase.from('conversations').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const cambios = { is_blocked: blocked };
    if (blocked) { cambios.flow_active = false; }
    const { data, error } = await supabase.from('conversations').update(cambios).eq('id', req.params.id).select('id, is_blocked, flow_active').single();
    if (error) throw error;
    if (blocked) {
      const { cancelFollowups } = require('../services/flowEngine');
      await cancelFollowups(req.params.id);
    }
    res.json({ data });
  } catch (err) { next(err); }
});

// ── PATCH /api/conversations/:id/info ─────────────────────────
// Lo que se edita desde el panel derecho del chat: asignación, departamento,
// notas, datos del contacto, pausa del bot y reabrir/finalizar.
router.patch('/:id/info', async (req, res, next) => {
  try {
    const b = req.body || {};
    const { data: conv } = await supabase.from('conversations').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const c = {};
    const txt = (v, n) => (v === null || v === undefined ? null : String(v).trim().slice(0, n) || null);
    if (b.assigned_to !== undefined) { c.assigned_to = txt(b.assigned_to, 120); if (c.assigned_to) c.status = 'active'; }
    if (b.department_id !== undefined) c.department_id = txt(b.department_id, 120);
    if (b.contact_name !== undefined) c.contact_name = txt(b.contact_name, 120);
    if (b.contact_email !== undefined) c.contact_email = txt(b.contact_email, 160);
    if (Array.isArray(b.manual_tags)) c.manual_tags = b.manual_tags.map(t => String(t).trim().slice(0, 60)).filter(Boolean).slice(0, 50);
    if (Array.isArray(b.notes)) c.notes = b.notes.slice(0, 200).map(n => ({ id: String(n.id || '').slice(0, 40), x: String(n.x || '').slice(0, 2000), ts: Number(n.ts) || Date.now(), by: String(n.by || '').slice(0, 120) })).filter(n => n.x);
    if (Array.isArray(b.contact_extra)) c.contact_extra = b.contact_extra.slice(0, 50).map(f => ({ k: String(f.k || '').slice(0, 80), v: String(f.v || '').slice(0, 500) })).filter(f => f.k);
    if (b.paused !== undefined) { c.manual_paused = !!b.paused; c.flow_active = !b.paused; if (b.paused) c.flow_paused_at = new Date().toISOString(); }
    if (b.reopen) { c.finished_at = null; c.status = 'open'; }
    if (b.status && ['open', 'active', 'closed'].includes(b.status)) { c.status = b.status; if (b.status === 'closed') c.finished_at = new Date().toISOString(); }
    if (!Object.keys(c).length) return res.status(400).json({ error: 'No hay nada que guardar' });
    const { data, error } = await supabase.from('conversations').update(c).eq('id', req.params.id).select('id, assigned_to, department_id, notes, contact_extra, contact_email, contact_name, manual_tags, manual_paused, flow_active, status, finished_at').single();
    if (error) throw error;
    if (b.paused === true || b.status === 'closed') { try { await require('../services/flowEngine').cancelFollowups(req.params.id); } catch (_) {} }
    res.json({ data });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/:id/finish ────────────────────────
// Finalizar la conversación: detiene el flujo en curso y cancela los seguimientos pendientes.
// Si el cliente vuelve a escribir, la conversación se reabre sola (y un disparador puede iniciar un flujo nuevo).
router.post('/:id/finish', async (req, res, next) => {
  try {
    const { data: conv } = await supabase.from('conversations').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const ahora = new Date().toISOString();
    const { data, error } = await supabase.from('conversations').update({
      finished_at: ahora, flow_active: false, current_flow_id: null, current_node_id: null
    }).eq('id', req.params.id).select('id, finished_at, flow_active, last_message_at').single();
    if (error) throw error;
    const { cancelFollowups } = require('../services/flowEngine');
    await cancelFollowups(req.params.id);
    res.json({ data: { ...data, finished: true } });
  } catch (err) { next(err); }
});

// ── POST /api/conversations/new ────────────────────────────────
// Botón "Nuevo" del Chat en vivo: abre un chat con un número nuevo, desde cero.
// Body: { connection_id, phone, name?, message?, template_name?, template_language?, template_components? }
//  - QR: se puede enviar un mensaje de texto directo.
//  - API oficial: WhatsApp solo deja iniciar un chat con una PLANTILLA aprobada (texto libre solo dentro de las 24 h
//    después de que el cliente escribe). Si se manda "message" y WhatsApp lo rechaza, el chat igual se crea.
router.post('/new', plans.requireActive, async (req, res, next) => {
  try {
    const { connection_id, phone, name, message, template_name, template_language, template_components } = req.body || {};
    if (!connection_id) return res.status(400).json({ error: 'Elige el WhatsApp desde el que escribirás.' });
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      return res.status(400).json({ error: 'Escribe el número con código de país y solo dígitos (por ejemplo 51900123456).' });
    }

    const { data: con } = await supabase.from('connections').select('*').eq('id', connection_id).eq('user_id', req.user.id).maybeSingle();
    if (!con) return res.status(404).json({ error: 'Ese WhatsApp no existe en tu cuenta.' });
    const esQr = con.connection_type === 'qr';
    if (!esQr && (!con.phone_number_id || !con.access_token)) {
      return res.status(400).json({ error: 'Este WhatsApp API todavía no está configurado por completo.' });
    }

    // QR: la sesión debe estar activa y el número debe tener WhatsApp
    let jid = null;
    if (esQr) {
      const sock = activeSessions[con.id];
      if (!sock) return res.status(409).json({ code: 'SESSION_OFFLINE', error: 'Este WhatsApp QR no está conectado ahora. Vuelve a escanear el QR en Conexiones.' });
      try {
        const r = await sock.onWhatsApp(`${digits}@s.whatsapp.net`);
        if (r && r[0]) {
          if (!r[0].exists) return res.status(422).json({ code: 'NOT_ON_WHATSAPP', error: 'Ese número no tiene WhatsApp.' });
          jid = r[0].jid || null;
        }
      } catch (e) { /* si no se puede comprobar, se intenta igual */ }
    }

    // ¿Ya existe el chat con ese número en ese WhatsApp?
    let { data: conv } = await supabase.from('conversations').select('*')
      .eq('user_id', req.user.id).eq('connection_id', con.id).eq('contact_phone', digits).maybeSingle();
    const yaExistia = !!conv;
    if (!conv) {
      const nombre = String(name || '').trim().slice(0, 100) || digits;
      const { data: nueva, error: insErr } = await supabase.from('conversations').insert({
        id: crypto.randomUUID(), user_id: req.user.id, connection_id: con.id,
        contact_phone: digits, contact_name: nombre, status: 'active',
        unread_count: 0, flow_active: false, last_message_at: new Date().toISOString(),
        ...(jid ? { last_jid: jid } : {})
      }).select().single();
      if (insErr) throw insErr;
      conv = nueva;
      supabase.from('contacts').upsert(
        { user_id: req.user.id, phone: digits, name: nombre, origin: 'WhatsApp' },
        { onConflict: 'user_id,phone', ignoreDuplicates: false }
      ).then(() => {}, () => {});
    } else if (name && String(name).trim() && (!conv.contact_name || conv.contact_name === conv.contact_phone)) {
      await supabase.from('conversations').update({ contact_name: String(name).trim().slice(0, 100) }).eq('id', conv.id);
      conv.contact_name = String(name).trim().slice(0, 100);
    }

    const respuesta = { conversation: conv, created: !yaExistia, sent: false };
    const texto = typeof message === 'string' ? message.trim() : '';

    if ((texto || template_name) && conv.is_blocked) {
      return res.status(403).json({ code: 'CHAT_BLOCKED', error: 'Este chat está bloqueado. Desbloquéalo para escribir.', conversation: conv });
    }

    // Primer mensaje (opcional)
    const convParaEnvio = { ...conv, connections: con, last_jid: conv.last_jid || jid };
    if (template_name && !esQr) {
      try {
        await axios.post(`https://graph.facebook.com/v26.0/${con.phone_number_id}/messages`, {
          messaging_product: 'whatsapp', to: digits, type: 'template',
          template: {
            name: String(template_name), language: { code: String(template_language || 'es') },
            ...(Array.isArray(template_components) && template_components.length ? { components: template_components } : {})
          }
        }, { headers: { Authorization: `Bearer ${con.access_token}`, 'Content-Type': 'application/json' }, timeout: 15000 });
        await guardarSaliente(conv.id, { content: `[Plantilla: ${template_name}]` });
        respuesta.sent = true;
      } catch (e) {
        respuesta.delivery_error = e.response?.data?.error?.message || e.message;
      }
    } else if (texto) {
      const envio = await enviarManual(convParaEnvio, { content: texto });
      if (envio.ok) { await guardarSaliente(conv.id, { content: texto }); respuesta.sent = true; }
      else {
        respuesta.delivery_error = envio.error;
        if (!esQr) respuesta.code = 'NEEDS_TEMPLATE';
        if (!esQr) respuesta.delivery_error = 'WhatsApp API solo permite iniciar una conversación nueva con una plantilla aprobada. El chat quedó creado: elige una plantilla para enviar el primer mensaje.';
      }
    }

    res.status(201).json(respuesta);
  } catch (err) { next(err); }
});

router.put('/:id/tags', async (req, res, next) => {
  try {
    const tags = req.body?.tags;
    if (!Array.isArray(tags) || tags.length > 20 || tags.some(t => typeof t !== 'string' || !t.trim() || t.length > 40)) return res.status(400).json({ error: 'Revisa las etiquetas (máximo 20, hasta 40 caracteres).' });
    const limpias = [...new Map(tags.map(t => [t.trim().toLowerCase(), t.trim()])).values()];
    const { data, error } = await supabase.from('conversations').update({ manual_tags: limpias })
      .eq('id', req.params.id).eq('user_id', req.user.id).select('id, manual_tags').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Conversación no encontrada.' });
    res.json({ data });
  } catch (err) { next(err); }
});

// ── GET /api/conversations/:id (detalle) ───────────────────────
// Va al final y solo acepta UUID para no chocar con /rewards, /stats, etc.
router.get('/:id', async (req, res, next) => {
  try {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.id)) return next();
    const { data, error } = await supabase.from('conversations')
      .select(`id, contact_phone, contact_name, last_message, last_message_at, unread_count, status, connection_id, tag, manual_tags, profile_pic_url, flow_active, is_blocked, finished_at, last_message_direction, bot_ever_responded, ever_replied, assigned_to, department_id, notes, contact_extra, contact_email, manual_paused, created_at,
        is_sale, sale_amount, sale_amount_original, sale_currency, sale_method, sale_at, operation_code, meta_event_status, sale_closed_by, suggested_sale_amount, suggested_operation_code,
        current_flow_id, ad_id, ad_name, campaign_name, ctwa_clid, ad_source_url, ad_headline, ad_image_url, connections(name)`)
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Conversación no encontrada.' });
    const { data: origenes } = await supabase.from('trigger_executions').select('conversation_id, triggers(flows(name))').eq('conversation_id', data.id).limit(1);
    data.flow_name = origenes?.[0]?.triggers?.flows?.name || null;
    data.finished = estaFinalizada(data);
    res.json({ data });
  } catch (err) { next(err); }
});

router.enviarPasos = enviarPasos;
module.exports = router;
