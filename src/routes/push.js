const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');
// Si el paquete "web-push" no está instalado, esta ruta específica
// queda desactivada en vez de tumbar TODO el servidor — así un
// olvido de "npm install" no deja caído el resto del negocio.
let webPush = null;
try { webPush = require('web-push'); }
catch (e) { console.error('[Push] El paquete "web-push" no está instalado — notificaciones push desactivadas. Ejecuta: npm install web-push'); }

router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
function vapid() {
  if (!webPush) return null;
  const publicKey = process.env.VAPID_PUBLIC_KEY || '', privateKey = process.env.VAPID_PRIVATE_KEY || '', subject = process.env.VAPID_SUBJECT || '';
  if (!publicKey || !privateKey || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  try { webPush.setVapidDetails(subject, publicKey, privateKey); } catch { return null; }
  return { subject, publicKey, privateKey };
}
function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint), host = url.hostname;
    const provider = host === 'fcm.googleapis.com' || host === 'web.push.apple.com' || host.endsWith('.push.apple.com') || host === 'updates.push.services.mozilla.com' || host.endsWith('.push.services.mozilla.com') || host.endsWith('.notify.windows.com');
    return provider && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash;
  } catch { return false; }
}
function validKey(value, length) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(value) && value.length < 150 && Buffer.from(value, 'base64url').length === length;
}
function validSubscription(input) {
  return !!(input && validEndpoint(input.endpoint) && validKey(input.keys?.p256dh, 65) && Buffer.from(input.keys.p256dh, 'base64url')[0] === 4 && validKey(input.keys?.auth, 16) && (input.expirationTime == null || (Number.isFinite(input.expirationTime) && input.expirationTime >= 0)));
}
/* Bandera, símbolo e idioma de números de cada moneda: la venta se
   muestra en el país y la moneda en que se cobró. */
const MONEDAS = {
  PEN: ['🇵🇪', 'S/', 'es-PE'], COP: ['🇨🇴', 'COL$', 'es-CO'], MXN: ['🇲🇽', 'MX$', 'es-MX'], CLP: ['🇨🇱', 'CLP$', 'es-CL'],
  ARS: ['🇦🇷', 'ARS$', 'es-AR'], BRL: ['🇧🇷', 'R$', 'pt-BR'], USD: ['🇺🇸', 'US$', 'en-US'], EUR: ['🇪🇺', '€', 'es-ES'],
  BOB: ['🇧🇴', 'Bs', 'es-BO'], GTQ: ['🇬🇹', 'Q', 'es-GT'], DOP: ['🇩🇴', 'RD$', 'es-DO'], CRC: ['🇨🇷', '₡', 'es-CR'],
  PYG: ['🇵🇾', '₲', 'es-PY'], UYU: ['🇺🇾', '$U', 'es-UY'], VES: ['🇻🇪', 'Bs.', 'es-VE'], HNL: ['🇭🇳', 'L', 'es-HN'],
  NIO: ['🇳🇮', 'C$', 'es-NI'], PAB: ['🇵🇦', 'B/.', 'es-PA'], CAD: ['🇨🇦', 'CA$', 'en-CA'], GBP: ['🇬🇧', '£', 'en-GB']
};
function notification(sale) {
  const cur = String(sale.sale_currency || 'PEN').toUpperCase();
  const [bandera, simbolo, locale] = MONEDAS[cur] || ['💰', cur, 'es-PE'];
  const raw = sale.sale_amount_original ?? sale.sale_amount;
  const amount = raw === null || raw === undefined || raw === '' ? null : Number(raw);
  const valor = amount !== null && Number.isFinite(amount)
    ? simbolo + ' ' + amount.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : null;
  return {
    title: bandera + ' ¡Nueva venta!',
    body: valor ? 'Valor: 💰 ' + valor : (sale.contact_name ? 'Cliente: ' + sale.contact_name : 'Tienes una venta nueva'),
    icon: '/icon-192.png', badge: '/icon-192.png',
    tag: 'nubify-venta-' + sale.id,
    data: { url: '/chats', chat: sale.id }
  };
}
router.get('/config', async (req, res, next) => {
  try {
    const config = vapid();
    const { count, error } = await supabase.from('push_subscriptions').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ available: !!config, publicKey: config?.publicKey || '', hasDevices: count > 0 });
  } catch (error) { next(error); }
});
router.post('/subscriptions', async (req, res, next) => {
  try {
    if (!vapid()) fail('Configura las claves VAPID del servidor para activar las notificaciones.', 503);
    if (!validSubscription(req.body)) fail('La suscripción push no es válida.');
    const { endpoint, keys, expirationTime } = req.body;
    const subscription = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, expirationTime: expirationTime ?? null };
    // One browser subscription belongs to the latest signed-in account, never two accounts.
    const { error } = await supabase.from('push_subscriptions').upsert({ user_id: req.user.id, endpoint, subscription, updated_at: new Date().toISOString() }, { onConflict: 'endpoint' });
    if (error) throw error;
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});
router.delete('/subscriptions', async (req, res, next) => {
  try {
    const endpoint = req.body?.endpoint;
    if (!validEndpoint(endpoint)) fail('La suscripción push no es válida.');
    const { error } = await supabase.from('push_subscriptions').delete().eq('user_id', req.user.id).eq('endpoint', endpoint);
    if (error) throw error;
    res.json({ ok: true });
  } catch (error) { next(error); }
});
// Call this after committing a confirmed sale, including sales approved by the AI.
// The frontend also calls /sale as a fallback while a session is open.
async function notifySale(userId, conversationId, propio) {
  const config = vapid();
  if (!config) fail('Las notificaciones push aún no están configuradas.', 503);
  if (typeof conversationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) fail('Selecciona una conversación válida.');
  const { data: sale, error: saleError } = await supabase.from('conversations').select('*').eq('user_id', userId).eq('id', conversationId).maybeSingle();
  if (saleError) throw saleError;
  if (!sale) fail('No se encontró esta conversación.', 404);
  if (sale.is_sale !== true) fail('Esta conversación no tiene una venta confirmada.', 409);
  const { data: subscriptions, error } = await supabase.from('push_subscriptions').select('id,endpoint,subscription').eq('user_id', userId);
  if (error) throw error;
  const eventKey = String(sale.id) + ':' + String(sale.sale_at || 'approved');
  const base = notification(sale);
  if (propio && propio.title) base.title = String(propio.title).slice(0, 120);
  if (propio && propio.body) base.body = String(propio.body).slice(0, 240);
  const payload = JSON.stringify(base);
  let sent = 0, skipped = 0, retry = 0;
  for (const device of subscriptions) {
    if (!validSubscription(device.subscription)) { skipped++; continue; }
    const claim = { user_id: userId, event_key: eventKey, endpoint: device.endpoint };
    const claimed = await supabase.from('push_deliveries').insert(claim);
    if (claimed.error?.code === '23505') { skipped++; continue; }
    if (claimed.error) throw claimed.error;
    const owned = await supabase.from('push_subscriptions').select('id').eq('user_id', userId).eq('endpoint', device.endpoint).maybeSingle();
    if (owned.error || !owned.data) {
      await release(claim);
      if (owned.error) throw owned.error;
      skipped++; continue;
    }
    try {
      await webPush.sendNotification(device.subscription, payload, { vapidDetails: config, TTL: 3600, timeout: 10000, urgency: 'normal' });
      sent++;
    } catch (deliveryError) {
      await release(claim);
      if ([404, 410].includes(deliveryError.statusCode)) {
        const removed = await supabase.from('push_subscriptions').delete().eq('user_id', userId).eq('endpoint', device.endpoint);
        if (removed.error) throw removed.error;
        skipped++;
      } else { retry++; }
    }
  }
  return { ok: true, sent, skipped, retry };
}
/* Manda un aviso a todos los celulares de la cuenta. eventKey evita repetirlo. */
async function enviarAviso(userId, eventKey, aviso) {
  const config = vapid();
  if (!config || !userId) return { ok: false, sent: 0 };
  const { data: subscriptions, error } = await supabase.from('push_subscriptions').select('id,endpoint,subscription').eq('user_id', userId);
  if (error) throw error;
  const payload = JSON.stringify(aviso);
  let sent = 0;
  for (const device of subscriptions || []) {
    if (!validSubscription(device.subscription)) continue;
    const claim = { user_id: userId, event_key: eventKey, endpoint: device.endpoint };
    const claimed = await supabase.from('push_deliveries').insert(claim);
    if (claimed.error) continue; // ya se mandó este aviso a este celular
    try { await webPush.sendNotification(device.subscription, payload, { vapidDetails: config, TTL: 3600 * 6, timeout: 10000, urgency: 'high' }); sent++; }
    catch (e) {
      await release(claim).catch(() => {});
      if ([404, 410].includes(e.statusCode)) await supabase.from('push_subscriptions').delete().eq('user_id', userId).eq('endpoint', device.endpoint);
    }
  }
  return { ok: true, sent };
}
/* Aviso de número bloqueado. Se manda una vez por bloqueo. */
async function avisarBloqueo(conn) {
  try {
    if (!conn?.user_id) return;
    const nombre = conn.name || 'tu WhatsApp';
    const tel = conn.phone_number ? ' (' + conn.phone_number + ')' : '';
    await enviarAviso(conn.user_id, 'bloqueo:' + conn.id + ':' + String(conn.blocked_detected_at || new Date().toISOString().slice(0, 10)), {
      title: '🚫 WhatsApp bloqueado',
      body: 'Se bloqueó ' + nombre + tel + '. Revísalo en Conexiones.',
      icon: '/icon-192.png', badge: '/icon-192.png', tag: 'nubify-bloqueo-' + conn.id,
      data: { url: '/connections' }
    });
  } catch (e) { console.error('[Push] No se pudo avisar el bloqueo:', e.message); }
}
/* Aviso de pago rechazado (captura falsa, repetida o a otro titular). Una vez por rechazo. */
async function avisarRechazo(conversationId) {
  try {
    const { data: c } = await supabase.from('conversations')
      .select('id,user_id,contact_name,contact_phone,sale_amount,suggested_sale_amount,active_price,sale_currency,payment_reason,payment_status,payment_status_at')
      .eq('id', conversationId).maybeSingle();
    if (!c || c.payment_status !== 'rejected' || !c.user_id) return;
    const cur = String(c.sale_currency || 'PEN').toUpperCase();
    const [bandera, simbolo, locale] = MONEDAS[cur] || ['💰', cur, 'es-PE'];
    const n = Number(c.sale_amount ?? c.suggested_sale_amount ?? c.active_price);
    const monto = Number.isFinite(n) && n > 0 ? simbolo + ' ' + n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : null;
    const quien = c.contact_name || c.contact_phone || 'Un cliente';
    const motivo = c.payment_reason ? String(c.payment_reason).split(';')[0].slice(0, 90) : 'Revisa el comprobante';
    await enviarAviso(c.user_id, 'rechazo:' + c.id + ':' + String(c.payment_status_at || ''), {
      title: '❌ Pago rechazado' + (monto ? ' · ' + monto : ''),
      body: quien + ': ' + motivo,
      icon: '/icon-192.png', badge: '/icon-192.png', tag: 'nubify-rechazo-' + c.id,
      data: { url: '/ventas', chat: c.id }
    });
  } catch (e) { console.error('[Push] No se pudo avisar el rechazo:', e.message); }
}
/* Aviso de venta: nunca debe romper el registro de la venta. */
function avisarVenta(userId, conversationId, propio) {
  notifySale(userId, conversationId, propio).catch(e => { if (e.status !== 503) console.error('[Push] Aviso de venta:', e.message); });
}
async function release(claim) {
  const { error } = await supabase.from('push_deliveries').delete().eq('user_id', claim.user_id).eq('event_key', claim.event_key).eq('endpoint', claim.endpoint);
  if (error) throw error;
}
router.post('/test', async (req, res, next) => {
  try { res.json(await enviarAviso(req.user.id, 'prueba:' + Date.now(), { title: '🔔 Notificaciones activadas', body: 'Así te avisaremos de tus ventas y si se bloquea un WhatsApp.', icon: '/icon-192.png', badge: '/icon-192.png', tag: 'nubify-prueba', data: { url: '/welcome' } })); }
  catch (error) { next(error); }
});
router.post('/sale', async (req, res, next) => {
  try { res.json(await notifySale(req.user.id, req.body?.id)); }
  catch (error) { next(error); }
});
module.exports = router;
module.exports.notifySale = notifySale;
module.exports.avisarVenta = avisarVenta;
module.exports.avisarBloqueo = avisarBloqueo;
module.exports.enviarAviso = enviarAviso;
module.exports.avisarRechazo = avisarRechazo;
