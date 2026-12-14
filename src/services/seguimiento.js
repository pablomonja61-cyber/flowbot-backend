// Seguimiento: enlaces que van del anuncio a WhatsApp y devuelven la
// conversión (contacto y compra) al píxel de TikTok, Kwai o Google.
//
// Cómo funciona:
// 1. El anuncio apunta a /t/<slug>. Ahí se guarda el clic (con ttclid,
//    click_id o gclid que manda la plataforma), se elige un número de
//    WhatsApp según los porcentajes y se abre wa.me con el mensaje.
// 2. El mensaje lleva un código corto (#ABCDE) metido después de la 5ª
//    letra. Cuando ese mensaje entra por WhatsApp, el clic queda unido a
//    la conversación y, si el enlace lo pide, se manda el evento Contacto.
// 3. Cuando esa conversación se marca como venta, se manda el evento de
//    compra al píxel con el valor y la moneda.
const axios = require('axios');
const crypto = require('crypto');
const supabase = require('../models/supabase');

const RE_CODIGO = /#([A-Z0-9]{5})(?![A-Z0-9])/;
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function codigoNuevo() {
  let s = '';
  const b = crypto.randomBytes(5);
  for (let i = 0; i < 5; i++) s += LETRAS[b[i] % LETRAS.length];
  return s;
}

// El código entra después de la 5ª letra del mensaje.
function meterCodigo(mensaje, codigo) {
  const m = String(mensaje || '');
  return m.slice(0, 5) + '#' + codigo + ' ' + m.slice(5).replace(/^\s+/, '');
}

function conectada(c) {
  if (!c) return false;
  if (c.connection_type === 'qr') return c.qr_status === 'connected';
  return c.is_active !== false;
}

// Sorteo por porcentajes entre las instancias conectadas. Si ninguna
// está conectada: con "sortear" se sortea igual entre todas; con
// "bloquear" no se abre WhatsApp (se muestra un aviso).
function elegirInstancia(instancias, conexiones, fallback) {
  const todas = (instancias || [])
    .map(i => ({ ...i, c: conexiones.find(c => c.id === i.connection_id) }))
    .filter(i => i.c && i.c.phone_number && Number(i.pct) > 0);
  const vivas = todas.filter(i => conectada(i.c));
  const lista = vivas.length ? vivas : (fallback === 'bloquear' ? [] : todas);
  if (!lista.length) return null;
  const total = lista.reduce((a, i) => a + Number(i.pct), 0);
  let r = Math.random() * total;
  for (const i of lista) { r -= Number(i.pct); if (r <= 0) return i.c; }
  return lista[lista.length - 1].c;
}

const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');

// ── Envío de eventos a cada plataforma ─────────────────────────
async function enviarTikTok(pixel, evento, datos) {
  if (!pixel.token) throw new Error('El píxel de TikTok no tiene token.');
  const user = {};
  if (datos.telefono) user.phone = sha(datos.telefono);
  if (datos.params?.ttclid) user.ttclid = datos.params.ttclid;
  if (datos.ip) user.ip = datos.ip;
  if (datos.ua) user.user_agent = datos.ua;
  const cuerpo = {
    event_source: 'web',
    event_source_id: pixel.pixel_code,
    data: [{
      event: evento === 'compra' ? 'CompletePayment' : 'Contact',
      event_time: Math.floor(Date.now() / 1000),
      event_id: datos.eventId || crypto.randomUUID(),
      user,
      ...(evento === 'compra' ? { properties: { currency: datos.currency || 'USD', value: Number(datos.value) || 0, content_type: 'product' } } : {})
    }]
  };
  if (datos.testCode) cuerpo.test_event_code = datos.testCode;
  const r = await axios.post('https://business-api.tiktok.com/open_api/v1.3/event/track/', cuerpo,
    { headers: { 'Access-Token': pixel.token, 'Content-Type': 'application/json' }, timeout: 10000 });
  if (r.data && r.data.code !== 0) throw new Error(r.data.message || 'TikTok rechazó el evento');
  return r.data;
}

async function enviarKwai(pixel, evento, datos) {
  if (!pixel.token) throw new Error('El píxel de Kwai no tiene token.');
  const clickid = datos.params?.click_id || datos.params?.clickid || datos.params?.callback || '';
  if (!clickid && !datos.prueba) throw new Error('Este clic no trajo click_id de Kwai.');
  const r = await axios.post('https://www.adsnebula.com/log/common/api', {
    access_token: pixel.token,
    clickid,
    event_name: evento === 'compra' ? 'EVENT_PURCHASE' : 'EVENT_CONTACT',
    pixelId: pixel.pixel_code,
    is_attributed: 1,
    mmpcode: 'PL',
    pixelSdkVersion: '9.9.9',
    properties: JSON.stringify(evento === 'compra' ? { value: Number(datos.value) || 0, currency: datos.currency || 'USD' } : {}),
    testFlag: !!datos.prueba,
    trackFlag: !!datos.prueba
  }, { timeout: 10000 });
  if (r.data && r.data.result !== undefined && r.data.result !== 1) throw new Error(r.data.error_msg || 'Kwai rechazó el evento');
  return r.data;
}

async function enviarEvento(pixel, evento, datos) {
  if (pixel.platform === 'tiktok') return enviarTikTok(pixel, evento, datos);
  if (pixel.platform === 'kwai') return enviarKwai(pixel, evento, datos);
  throw new Error('El envío de conversiones a Google todavía no está disponible.');
}

async function pixelesDe(link) {
  if (!link.pixel_ids || !link.pixel_ids.length) return [];
  const { data } = await supabase.from('tracking_pixels').select('*').in('id', link.pixel_ids);
  return data || [];
}

// ── Mensaje entrante: ¿trae código de un clic? ────────────────
async function alEntrarMensaje(conversationId, texto) {
  try {
    const m = RE_CODIGO.exec(String(texto || '').toUpperCase());
    if (!m || !conversationId) return;
    const { data: clic } = await supabase.from('tracking_clicks').select('*').eq('code', m[1]).maybeSingle();
    if (!clic || clic.conversation_id) return;
    await supabase.from('tracking_clicks').update({ conversation_id: conversationId }).eq('id', clic.id);
    const { data: link } = await supabase.from('tracking_links').select('*').eq('id', clic.link_id).maybeSingle();
    if (!link || !link.send_contact) return;
    const { data: conv } = await supabase.from('conversations').select('contact_phone').eq('id', conversationId).maybeSingle();
    let ok = false;
    for (const px of await pixelesDe(link)) {
      try { await enviarEvento(px, 'contacto', { telefono: (conv?.contact_phone || '').replace(/\D/g, ''), params: clic.params, ip: clic.ip, ua: clic.ua }); ok = true; }
      catch (e) { console.error('[Seguimiento] Contacto no enviado a', px.platform, e.response?.data || e.message); }
    }
    if (ok) await supabase.from('tracking_clicks').update({ contact_sent: true }).eq('id', clic.id);
  } catch (e) { console.error('[Seguimiento] alEntrarMensaje:', e.message); }
}

// ── Venta: manda la compra a los píxeles del enlace ───────────
async function alVender(userId, conversation, monto, moneda) {
  try {
    if (!conversation?.id) return;
    const { data: clic } = await supabase.from('tracking_clicks').select('*').eq('conversation_id', conversation.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!clic || clic.purchase_sent) return;
    const { data: link } = await supabase.from('tracking_links').select('*').eq('id', clic.link_id).maybeSingle();
    if (!link) return;
    let ok = false;
    for (const px of await pixelesDe(link)) {
      try {
        await enviarEvento(px, 'compra', { telefono: (conversation.contact_phone || '').replace(/\D/g, ''), params: clic.params, ip: clic.ip, ua: clic.ua, value: monto, currency: (moneda || conversation.sale_currency || 'USD').toUpperCase() });
        ok = true;
      } catch (e) { console.error('[Seguimiento] Compra no enviada a', px.platform, e.response?.data || e.message); }
    }
    if (ok) await supabase.from('tracking_clicks').update({ purchase_sent: true }).eq('id', clic.id);
  } catch (e) { console.error('[Seguimiento] alVender:', e.message); }
}

module.exports = { codigoNuevo, meterCodigo, elegirInstancia, enviarEvento, alEntrarMensaje, alVender, conectada };
