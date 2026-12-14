// Cobros dentro de los flujos (XPag) y envío de ventas a UTMify.
// - XPag: POST https://api.xpag.global/cashin con X-Client-Id / X-Client-Secret.
//   La respuesta trae el código para pagar; el aviso de pago llega al webhook
//   /webhook/xpag/:userId y el flujo sigue por la salida "Pago aprobado".
// - UTMify: POST https://api.utmify.com.br/api-credentials/orders con x-api-token.
const axios = require('axios');
const supabase = require('../models/supabase');
const extra = require('./bloquesExtra');
const integ = require('../routes/integraciones');

const XPAG = 'https://api.xpag.global';
const BASE_PUBLICA = (process.env.PUBLIC_API_URL || 'https://flowbot-backend-production-ee08.up.railway.app').replace(/\/$/, '');

const aNum = v => { const s = String(v ?? '').replace(/[^\d.,-]/g, ''); if (!s) return 0; const n = s.includes(',') && s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, ''); return Number(n) || 0 };
const utc = d => new Date(d || Date.now()).toISOString().replace('T', ' ').slice(0, 19);

/* ── Bloque Pago (XPag) ───────────────────────────────────── */
async function ejecutarPago(d, ctx, canal) {
  const { userId, conversationId, contactPhone } = ctx;
  const gw = String(d.gateway || d.gw || 'xpag').toLowerCase();
  if (gw !== 'xpag') { console.warn('[Pago] Pasarela no soportada:', gw); return { hecho: true, handle: 'error' }; }
  const cred = (d.int && await integ.claveId(userId, d.int)) || await integ.claveDe(userId, 'xpag');
  if (!cred || !cred.public_id) {
    await extra.guardarVars(conversationId, { 'gateway.erro': 'No hay clave de XPag registrada en Integraciones' });
    console.warn('[Pago] No hay clave de XPag en Integraciones');
    return { hecho: true, handle: 'error' };
  }
  const moneda = String(await canal.variables(String(d.currency || 'BRL'))).trim().toUpperCase() || 'BRL';
  const monto = d.noAmount ? 0 : aNum(await canal.variables(String(d.value ?? '')));
  if (!d.noAmount && !(monto > 0)) {
    await extra.guardarVars(conversationId, { 'gateway.erro': 'Valor inválido' });
    return { hecho: true, handle: 'error' };
  }
  const nombre = String(await canal.variables(String(d.name || '{full_name}'))).trim();
  const telefono = String(await canal.variables(String(d.phone || '{phone_number}'))).replace(/\D/g, '') || String(contactPhone || '').replace(/\D/g, '');
  const externo = 'nb_' + conversationId + '_' + Date.now().toString(36);
  const cuerpo = {
    currency: moneda,
    ...(monto > 0 ? { amount: Math.round(monto * 100) / 100 } : {}),
    ...(d.method && moneda === 'BRL' ? { method: String(d.method).toUpperCase() } : {}),
    external_id: externo,
    description: d.description ? String(await canal.variables(String(d.description))).slice(0, 140) : 'Pedido',
    webhook_url: `${BASE_PUBLICA}/webhook/xpag/${userId}`,
    ...(nombre && !/[{}]/.test(nombre) ? { name: nombre } : {}),
    ...(telefono ? { phone: telefono } : {})
  };
  try {
    const { data: r } = await axios.post(XPAG + '/cashin', cuerpo, {
      headers: { 'X-Client-Id': cred.public_id, 'X-Client-Secret': cred.secret, 'Content-Type': 'application/json' }, timeout: 25000
    });
    if (r && r.ok === false) throw new Error(r.error_code || r.message || 'XPag rechazó el cobro');
    const codigo = r.copyPaste || r.copy_paste || r.code || r.clabe || r.reference || '';
    await extra.guardarVars(conversationId, {
      'gateway.transaction_id': r.transaction_id || '', 'gateway.request_number': r.request_number || '',
      'gateway.payment_code': codigo, 'gateway.qr_img': r.qr_img || r.qr_url || '', 'gateway.bank_name': r.bank_name || '',
      'gateway.beneficiary': r.beneficiary || '', 'gateway.value': monto ? String(monto) : '', 'gateway.currency': moneda,
      'gateway.external_id': externo, 'gateway.node': ctx.nodeId || '', 'gateway.flow': ctx.flowId || '', 'gateway.erro': ''
    });
    await supabase.from('conversations').update({ pending_payment_method: 'xpag' }).eq('id', conversationId).then(() => {}, () => {});
    console.log(`[Pago] Cobro XPag generado (${moneda} ${monto || 'valor abierto'})${r.sandbox ? ' [sandbox]' : ''}`);
    return { hecho: true, handle: 'charge_created' };
  } catch (e) {
    const msg = e.response?.data?.error_code || e.response?.data?.message || e.message;
    await extra.guardarVars(conversationId, { 'gateway.erro': String(msg).slice(0, 200) });
    console.error('[Pago] XPag no generó el cobro:', msg);
    return { hecho: true, handle: 'error' };
  }
}

/* ── Webhook de XPag ──────────────────────────────────────── */
async function webhookXpag(userId, crudo, firma) {
  const crypto = require('crypto');
  const claves = await integ.clavesDe(userId, 'xpag');
  if (!claves.length) return { ok: false, motivo: 'sin clave' };
  const valida = !firma || claves.some(k => {
    const h = crypto.createHmac('sha256', k.secret).update(crudo).digest('hex');
    try { return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(String(firma).toLowerCase())); } catch { return false; }
  });
  if (!valida) return { ok: false, motivo: 'firma inválida' };
  let ev; try { ev = JSON.parse(crudo.toString('utf8')); } catch { return { ok: false, motivo: 'json' }; }
  if (ev.type && ev.type !== 'cashin') return { ok: true };
  const estado = String(ev.status || '').toLowerCase();
  const pagado = ['confirmed', 'completed', 'paid'].includes(estado);
  const fallo = ['failed', 'expired'].includes(estado);
  if (!pagado && !fallo) return { ok: true };
  const m = String(ev.external_id || '').match(/^nb_([0-9a-f-]{36})_/i);
  if (!m) return { ok: true, motivo: 'sin referencia' };
  const { data: conv } = await supabase.from('conversations').select('*').eq('user_id', userId).eq('id', m[1]).maybeSingle();
  if (!conv) return { ok: true, motivo: 'sin conversación' };
  const vars = conv.flow_vars || {};
  if (vars['gateway.external_id'] !== ev.external_id) return { ok: true, motivo: 'cobro viejo' };
  if (pagado && vars['gateway.pagado'] === '1') return { ok: true, motivo: 'repetido' };
  const monto = Number(ev.amount) || aNum(vars['gateway.value']);
  if (pagado) {
    await extra.guardarVars(conv.id, { 'gateway.pagado': '1', 'gateway.value': String(monto || ''), 'gateway.e2e': ev.e2e || '' });
    await supabase.from('conversations').update({ is_sale: true, sale_at: new Date().toISOString(), sale_amount: monto || null, sale_currency: ev.currency || vars['gateway.currency'] || null, sale_method: 'XPag', sale_closed_by: 'xpag', pending_payment_method: null }).eq('id', conv.id);
    try { require('../routes/push').avisarVenta(userId, conv.id, null); } catch (_) {}
    require('./seguimiento').alVender(userId, conv, monto, ev.currency || vars['gateway.currency']).catch(() => {});
  } else {
    await extra.guardarVars(conv.id, { 'gateway.erro': estado });
  }
  // El flujo sigue por "Pago aprobado" o "Pago expirado" si está conectado.
  const flowId = vars['gateway.flow']; const nodeId = vars['gateway.node'];
  if (flowId && nodeId) {
    try {
      const { data: flujo } = await supabase.from('flows').select('id, nodes, edges').eq('id', flowId).maybeSingle();
      const bloques = require('./bloquesFlujo');
      const destino = flujo && bloques.siguientePorSalida(flujo, nodeId, pagado ? 'payment_approved' : 'payment_expired');
      if (destino) await require('./tiemposDeEspera').seguirFlujo(conv, flujo, destino);
    } catch (e) { console.error('[Pago] No se pudo continuar el flujo:', e.message); }
  }
  console.log(`[Pago] XPag avisó ${estado} para ${conv.contact_phone}`);
  return { ok: true };
}

/* ── UTMify ───────────────────────────────────────────────── */
async function enviarUtmify(userId, conversationId, { id, monto, moneda, producto, cliente, status = 'paid' } = {}) {
  const cred = (id && await integ.claveId(userId, id)) || null;
  if (!cred || cred.provider !== 'utmify') return false;
  const { data: c } = await supabase.from('conversations').select('*').eq('id', conversationId).maybeSingle();
  if (!c) return false;
  const centavos = Math.round((Number(monto) || Number(c.sale_amount) || 0) * 100);
  const creado = c.created_at || new Date().toISOString();
  const cur = String(moneda || c.sale_currency || 'BRL').toUpperCase();
  const cuerpo = {
    orderId: 'nubify-' + c.id, platform: 'Nubify', paymentMethod: 'pix', status,
    createdAt: utc(creado), approvedDate: status === 'paid' ? utc(c.sale_at || Date.now()) : null, refundedAt: null,
    customer: { name: cliente || c.sale_client || c.contact_name || 'Cliente', email: (String(c.contact_phone || '').replace(/\D/g, '') || 'cliente') + '@nubify.app', phone: String(c.contact_phone || '').replace(/\D/g, '') || null, document: null },
    products: [{ id: String(producto || c.sale_product || 'producto'), name: String(producto || c.sale_product || 'Producto'), planId: null, planName: null, quantity: 1, priceInCents: centavos }],
    trackingParameters: { src: c.ctwa_clid || null, sck: null, utm_source: c.ad_id ? 'FB' : null, utm_campaign: c.campaign_name || null, utm_medium: c.adset_name || null, utm_content: c.ad_name || null, utm_term: null },
    commission: { totalPriceInCents: centavos, gatewayFeeInCents: 0, userCommissionInCents: centavos, ...(cur !== 'BRL' ? { currency: cur } : {}) }
  };
  try {
    await axios.post('https://api.utmify.com.br/api-credentials/orders', cuerpo, { headers: { 'x-api-token': cred.secret, 'Content-Type': 'application/json' }, timeout: 15000 });
    console.log('[UTMify] Venta enviada');
    return true;
  } catch (e) { console.error('[UTMify] No se pudo enviar la venta:', e.response?.data?.message || e.message); return false; }
}

module.exports = { ejecutarPago, webhookXpag, enviarUtmify };
