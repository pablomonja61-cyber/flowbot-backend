const axios = require('axios');
const plans = require('./plans');
const crypto = require('crypto');
const supabase = require('../models/supabase');
const disparadores = require('./triggerMatch');
const { v4: uuidv4 } = require('uuid');

const { avisarSiNumeroBloqueado } = require('./connectionStatus');
const bloques = require('./bloquesFlujo');
const GRAPH_VERSION = 'v26.0';

// ── Detectar automáticamente si un mensaje del bot está pidiendo el
// pago (sin que el negocio tenga que marcar nada manualmente) — se
// usa para contar "Pendientes" en el Dashboard: clientes a los que
// se les mandó esto pero todavía no confirmaron la venta.
const PALABRAS_CLAVE_PAGO = [
  'yape', 'plin', 'transferencia', 'transferir', 'número de cuenta',
  'numero de cuenta', 'nro de cuenta', 'código de operación',
  'codigo de operacion', 'depósito', 'deposito', 'realizar el pago',
  'realiza tu pago', 'envía tu comprobante', 'envia tu comprobante',
  'manda tu comprobante', 'manda el comprobante', 'captura de pago',
  'código qr', 'codigo qr', 'monto a pagar', 'para pagar'
];

function pareceSolicitudDePago(texto) {
  if (!texto) return false;
  const t = texto.toLowerCase();
  return PALABRAS_CLAVE_PAGO.some(p => t.includes(p));
}

// ── Anti-Baneo: elige una variación al azar del texto (si el item la
// tiene configurada), en vez de mandar siempre el texto original —
// mismo motivo que en baileys.js, evitar el patrón de "mensaje
// idéntico repetido" que WhatsApp usa para detectar bots.
function elegirTextoConVariacion(item, textoOriginal) {
  if (!item?.antiBaneo || !Array.isArray(item.variaciones) || item.variaciones.length === 0) {
    return textoOriginal;
  }
  const opciones = [textoOriginal, ...item.variaciones];
  return opciones[Math.floor(Math.random() * opciones.length)];
}

function marcarSolicitudDePagoSiAplica(conversationId, textoCompleto) {
  if (!pareceSolicitudDePago(textoCompleto)) return;
  supabase.from('conversations')
    .select('payment_requested_at, is_sale')
    .eq('id', conversationId)
    .single()
    .then(({ data }) => {
      if (data && !data.payment_requested_at && !data.is_sale) {
        supabase.from('conversations').update({ payment_requested_at: new Date().toISOString() }).eq('id', conversationId)
          .then(() => {}).catch(() => {});
      }
    })
    .catch(() => {});
}

// ════════════════════════════════════════════════════════════
// ENVÍO DE MENSAJES (WhatsApp Cloud API)
// ════════════════════════════════════════════════════════════

// ── Mostrar "escribiendo..." + marcar como leído (Cloud API) ──
// Meta permite mostrar el indicador de escritura junto con marcar el
// mensaje como leído. Dura hasta 25 segundos o hasta que se envíe la
// respuesta real, lo que ocurra primero.
async function showTypingCloud(phoneNumberId, accessToken, messageId) {
  if (!messageId) return;
  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
        typing_indicator: { type: 'text' }
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    // No es crítico si falla (ej. cuenta sin este feature habilitado aún)
    console.log('[CloudAPI] No se pudo mostrar indicador de escritura:', err.response?.data?.error?.message || err.message);
  }
}

// ── Detecta si el destinatario es un BSUID (identificador especial
// para clientes que ocultan su número, ej. "PE.1733311707727685") en
// vez de un número de teléfono normal. Formato: 2 letras + punto +
// hasta 128 caracteres alfanuméricos.
function esBsuid(to) {
  return /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(to || '');
}

// Para un número normal, Meta espera { to: "51987654321" }. Para un
// BSUID, en cambio, espera { recipient: "PE.xxx", recipient_type:
// "individual" } — un campo distinto, no "to". (Probamos antes con
// recipient_type: "business_scoped_user_id", pero Meta lo rechaza —
// el valor correcto sigue siendo "individual", solo cambia el nombre
// del campo que lleva el identificador.)
function destinatarioFields(to) {
  return esBsuid(to)
    ? { recipient: to, recipient_type: 'individual' }
    : { to };
}

// ── Variables en mensajes ──────────────────────────────────────
// {{g_nombre}}   → Variables globales (Configuraciones)
// {{c_campo}}    → Campos personalizados del contacto
// Variables del sistema: {{full_name}} {{first_name}} {{phone_number}}
// {{hora}} {{data}} {{dia}} {{ctwa_clid}} {{source_id}} {{source_url}}
// {{media_url}} {{thumbnail_url}}
const _cacheVarsGlobales = new Map();   // userId -> { t, vars }
const _DIAS_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const _slugCampo = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
function _variablesDeTiempo() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Lima' })).getDay();
  return { hora: `${p.hour}:${p.minute}`, data: `${p.day}/${p.month}`, dia: _DIAS_ES[dow] };
}
async function aplicarVariablesGlobales(conversationId, texto) {
  try {
    if (typeof texto !== 'string' || !conversationId || !texto.includes('{')) return texto;
    if (!/\{\{?\s*[a-zA-Z_][\w.]*\s*\}?\}/.test(texto)) return texto;
    const { data: conv } = await supabase.from('conversations')
      .select('user_id, contact_name, contact_phone, ctwa_clid, ad_id, ad_source_url, ad_image_url, flow_vars').eq('id', conversationId).maybeSingle();
    if (!conv?.user_id) return texto;
    const vars = { ..._variablesDeTiempo() };
    const nombre = (conv.contact_name || '').trim();
    const telefono = /^[A-Z]{2}\./.test(conv.contact_phone || '') ? '' : (conv.contact_phone || '');
    Object.assign(vars, {
      usernumber: telefono, full_name: nombre, first_name: nombre.split(/\s+/)[0] || '', phone_number: telefono,
      ctwa_clid: conv.ctwa_clid || '', source_id: conv.ad_id || '', source_url: conv.ad_source_url || '',
      media_url: conv.ad_image_url || '', thumbnail_url: conv.ad_image_url || '',
      // Los mismos datos con los nombres que usa el editor
      nombre: nombre, nome: nombre, name: nombre, telefono: telefono, phone: telefono, usuario: nombre
    });
    // Variables globales del usuario (caché 60 s)
    let entry = _cacheVarsGlobales.get(conv.user_id);
    if (!entry || Date.now() - entry.t > 60000) {
      const { data } = await supabase.from('user_settings').select('data').eq('user_id', conv.user_id).maybeSingle();
      const g = {};
      const lista = data?.data?.settingsData?.variables;
      if (Array.isArray(lista)) for (const v of lista) if (v && typeof v.name === 'string') g[v.name.toLowerCase()] = v.value;
      entry = { t: Date.now(), vars: g };
      if (_cacheVarsGlobales.size > 2000) _cacheVarsGlobales.clear();
      _cacheVarsGlobales.set(conv.user_id, entry);
    }
    Object.assign(vars, entry.vars);
    // Campos personalizados del contacto: {{c_ciudad}} o {ciudad}
    if (conv.contact_phone) {
      const solo = String(conv.contact_phone).replace(/\D/g, '');
      const { data: contactos } = await supabase.from('contacts').select('phone, email, custom_fields').eq('user_id', conv.user_id).in('phone', [conv.contact_phone, '+' + solo, solo]).limit(1);
      const contacto = contactos?.[0];
      if (contacto?.email) vars.email = contacto.email;
      const campos = contacto?.custom_fields;
      if (Array.isArray(campos)) for (const c of campos) if (c?.name) {
        vars['c_' + _slugCampo(c.name)] = c.value ?? '';
        const llano = String(c.name).trim().toLowerCase();
        if (!Object.hasOwn(vars, llano)) vars[llano] = c.value ?? '';
      }
    }
    // Variables que dejan los bloques del flujo: {ai.response}, {kie.ai.result_audio}, {comprovante.valor}…
    const fv = conv.flow_vars && typeof conv.flow_vars === 'object' ? conv.flow_vars : {};
    for (const [k, v] of Object.entries(fv)) vars[String(k).toLowerCase()] = v;
    // {{variable}} siempre; {variable} solo si existe (así un JSON no se rompe)
    return texto.replace(/\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}|\{([a-zA-Z_][\w.]*)\}/g, (m, a, b) => {
      const key = (a || b).toLowerCase();
      const val = Object.hasOwn(vars, key) ? vars[key] : undefined;
      if (val === undefined || val === null) return m;
      return typeof val === 'object' ? JSON.stringify(val) : String(val);
    });
  } catch (e) { return texto; }
}

// Estado de pago que alimenta la pantalla Ventas (pendiente / requiere acción / rechazado).
async function marcarEstadoPago(conversationId, status, reason) {
  try {
    await supabase.from('conversations').update({
      payment_status: status, payment_reason: reason || null, payment_status_at: new Date().toISOString()
    }).eq('id', conversationId).or('is_sale.is.null,is_sale.eq.false');
    // Aviso al celular cuando Nubify rechaza un pago
    if (status === 'rejected') { try { require('../routes/push').avisarRechazo(conversationId); } catch (_) {} }
  } catch (e) { console.error('[Pago] No se pudo guardar el estado de pago:', e.message); }
}

/** "Enviar como respuesta al mensaje del lead": devuelve el id a citar y descuenta uno. */
async function citaPendiente(conversationId) {
  if (!conversationId) return null;
  try {
    const { data } = await supabase.from('conversations').select('flow_vars, last_in_wa_id').eq('id', conversationId).maybeSingle();
    const n = Number(data?.flow_vars?.__citar) || 0;
    if (n <= 0 || !data.last_in_wa_id) return null;
    await supabase.from('conversations').update({ flow_vars: { ...data.flow_vars, __citar: n - 1 } }).eq('id', conversationId);
    return data.last_in_wa_id;
  } catch { return null; }
}

async function sendWhatsAppMessage(phoneNumberId, accessToken, to, message, conversationId) {
  message = await aplicarVariablesGlobales(conversationId, message);
  if (!message || !message.trim()) return;
  try {
    const citar = await citaPendiente(conversationId);
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'text', text: { body: message }, ...(citar ? { context: { message_id: citar } } : {}) },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) await saveMessage(conversationId, message, 'outbound', 'text');
    console.log(`[CloudAPI] ✓ Texto enviado`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp send error]', err.response?.data || err.message);
  }
}

async function sendWhatsAppButtons(phoneNumberId, accessToken, to, bodyText, buttons, conversationId, header = null, footerText = null) {
  bodyText = await aplicarVariablesGlobales(conversationId, bodyText);
  if (footerText) footerText = await aplicarVariablesGlobales(conversationId, footerText);
  if (header?.type === 'text' && header.text) header = { ...header, text: await aplicarVariablesGlobales(conversationId, header.text) };
  try {
    const interactive = {
      type: 'button',
      body: { text: bodyText },
      action: {
        buttons: buttons.slice(0, 3).map((btn, i) => ({
          type: 'reply',
          reply: { id: `btn_${i}`, title: String(btn).slice(0, 20) }
        }))
      }
    };

    // Header opcional: texto, imagen, video o documento (formato real
    // de Meta para mensajes interactivos con botones).
    if (header?.type === 'text' && header.text) {
      interactive.header = { type: 'text', text: header.text.slice(0, 60) };
    } else if (header?.type === 'image' && header.url) {
      interactive.header = { type: 'image', image: { link: header.url } };
    } else if (header?.type === 'video' && header.url) {
      interactive.header = { type: 'video', video: { link: header.url } };
    } else if (header?.type === 'document' && header.url) {
      interactive.header = { type: 'document', document: { link: header.url, filename: header.filename || 'documento.pdf' } };
    }

    if (footerText) {
      interactive.footer = { text: footerText.slice(0, 60) };
    }

    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'interactive', interactive },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) {
      const fullText = bodyText + '\n\n' + buttons.map((b, i) => `${i + 1}. ${b}`).join('\n');
      await saveMessage(conversationId, fullText, 'outbound', 'text');
    }
    console.log(`[CloudAPI] ✓ Botones enviados${header ? ` (header: ${header.type})` : ''}`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp buttons error]', err.response?.data || err.message);
    const text = bodyText + '\n\n' + buttons.map((b, i) => `${i + 1}. ${b}`).join('\n');
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, text, conversationId);
  }
}

// ── Lista interactiva (el bloque Menú con más de 3 opciones) ──
// Meta permite hasta 10 filas en una sola sección.
async function sendWhatsAppList(phoneNumberId, accessToken, to, bodyText, botonTexto, opciones, conversationId, footerText = null) {
  bodyText = await aplicarVariablesGlobales(conversationId, bodyText);
  const filas = opciones.slice(0, 10).map((o, i) => ({
    id: String(o.id || 'op_' + i).slice(0, 200),
    title: String(o.title || '').slice(0, 24),
    ...(o.description ? { description: String(o.description).slice(0, 72) } : {})
  }));
  try {
    const interactive = {
      type: 'list',
      body: { text: bodyText },
      action: { button: String(botonTexto || 'Ver opciones').slice(0, 20), sections: [{ title: 'Opciones', rows: filas }] }
    };
    if (footerText) interactive.footer = { text: String(footerText).slice(0, 60) };
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'interactive', interactive },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) {
      await saveMessage(conversationId, bodyText + '\n\n' + filas.map((f, i) => `${i + 1}. ${f.title}`).join('\n'), 'outbound', 'text');
    }
    console.log('[CloudAPI] ✓ Lista enviada');
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp list error]', err.response?.data || err.message);
    // Si Meta la rechaza, al menos que el cliente vea las opciones.
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, bodyText + '\n\n' + filas.map((f, i) => `${i + 1}. ${f.title}`).join('\n'), conversationId);
  }
}

// ── Plantilla aprobada por Meta (bloque Template WhatsApp) ──
async function sendWhatsAppTemplate(phoneNumberId, accessToken, to, nombre, idioma, conversationId) {
  await axios.post(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'template', template: { name: nombre, language: { code: idioma || 'es' } } },
    { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 20000 }
  );
  if (conversationId) await saveMessage(conversationId, `[Plantilla: ${nombre}]`, 'outbound', 'text');
  console.log(`[CloudAPI] ✓ Plantilla "${nombre}" enviada`);
}

async function sendWhatsAppImage(phoneNumberId, accessToken, to, url, caption, conversationId) {
  caption = await aplicarVariablesGlobales(conversationId, caption);
  if (!url || url.startsWith('data:')) return;
  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'image', image: { link: url, caption: caption || '' } },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) await saveMessage(conversationId, caption || '[Imagen]', 'outbound', 'image', url);
    console.log(`[CloudAPI] ✓ Imagen enviada`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp image error]', err.response?.data || err.message);
    if (caption) await sendWhatsAppMessage(phoneNumberId, accessToken, to, caption, conversationId);
  }
}

async function sendWhatsAppVideo(phoneNumberId, accessToken, to, url, caption, conversationId) {
  caption = await aplicarVariablesGlobales(conversationId, caption);
  if (!url || url.startsWith('data:')) return;
  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'video', video: { link: url, caption: caption || '' } },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) await saveMessage(conversationId, caption || '[Video]', 'outbound', 'video', url);
    console.log(`[CloudAPI] ✓ Video enviado`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp video error]', err.response?.data || err.message);
  }
}

async function sendWhatsAppAudio(phoneNumberId, accessToken, to, url, conversationId) {
  if (!url || url.startsWith('data:')) return;
  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'audio', audio: { link: url, ...(/\.ogg(\?|$)/i.test(url) ? { voice: true } : {}) } },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) await saveMessage(conversationId, '[Audio]', 'outbound', 'audio', url);
    console.log(`[CloudAPI] ✓ Audio enviado`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp audio error]', err.response?.data || err.message);
  }
}

async function sendWhatsAppDocument(phoneNumberId, accessToken, to, url, fileName, conversationId) {
  if (!url || url.startsWith('data:')) return;
  try {
    const nombre = fileName || url.split('/').pop().split('?')[0] || 'documento.pdf';
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'document', document: { link: url, filename: nombre } },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    if (conversationId) await saveMessage(conversationId, `[Documento: ${nombre}]`, 'outbound', 'document', url);
    console.log(`[CloudAPI] ✓ Documento enviado: ${nombre}`);
  } catch (err) {
    avisarSiNumeroBloqueado(phoneNumberId, err);
    console.error('[WhatsApp document error]', err.response?.data || err.message);
  }
}

// ── Descargar media entrante (comprobantes de pago) ──────────
async function downloadWhatsAppMedia(mediaId, accessToken) {
  const metaRes = await axios.get(
    `https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const mediaUrl = metaRes.data.url;
  const mediaRes = await axios.get(mediaUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    responseType: 'arraybuffer'
  });
  return { buffer: Buffer.from(mediaRes.data), mimeType: metaRes.data.mime_type || 'image/jpeg' };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Guardar sticker/audio/documento/video entrante ───────────
// A diferencia de processIncomingImageCloud, esto NO intenta leer
// un comprobante de pago — solo descarga el archivo de Meta, lo
// sube a Storage, y lo guarda en la conversación para que el agente
// lo pueda ver/escuchar/abrir en Chat en Vivo. Antes, estos 3 tipos
// de mensaje se descartaban por completo, sin guardarse nada.
async function processIncomingMediaCloud(connection, contactPhone, mediaId, conversationId, tipo, nombreOriginal = null) {
  const accessToken = connection.access_token;
  const { data: conversation } = await supabase.from('conversations').select('id, user_id, is_blocked').eq('id', conversationId).single();
  if (!conversation || conversation.is_blocked) return;

  let buffer = null, mimeType = 'application/octet-stream';
  try {
    const media = await downloadWhatsAppMedia(mediaId, accessToken);
    buffer = media.buffer;
    mimeType = media.mimeType;
  } catch (err) {
    console.error(`[CloudAPI] Error descargando ${tipo}:`, err.response?.data || err.message);
    return;
  }

  let publicMediaUrl = null;
  try {
    const ext = (mimeType.split('/')[1] || tipo).split(';')[0];
    const filePath = `${connection.user_id}/${conversation.id}/${Date.now()}.${ext}`;
    const { error: uploadError } = await supabase.storage.from('media').upload(filePath, buffer, { contentType: mimeType, upsert: false });
    if (!uploadError) {
      const { data: publicUrlData } = supabase.storage.from('media').getPublicUrl(filePath);
      publicMediaUrl = publicUrlData?.publicUrl || null;
    }
  } catch (upErr) {
    console.error(`[CloudAPI] Error subiendo ${tipo} a Storage:`, upErr.message);
  }

  const etiquetas = { sticker: '[Sticker]', audio: '[Audio]', document: '[Documento]', video: '[Video]' };
  const contenido = nombreOriginal ? `[${tipo === 'document' ? 'Documento' : tipo}] ${nombreOriginal}` : (etiquetas[tipo] || `[${tipo}]`);
  await saveMessage(conversation.id, contenido, 'inbound', tipo, publicMediaUrl);
  if (!(await plans.botPermitido(connection.user_id))) return; // cuenta suspendida
}

// ════════════════════════════════════════════════════════════
// BLOQUEO POR PAÍS (idéntico al de baileys.js)
// ════════════════════════════════════════════════════════════
const CALLING_CODE_TO_ISO = [
  ['1809', 'DO'], ['1829', 'DO'], ['1849', 'DO'],
  ['54', 'AR'], ['55', 'BR'], ['56', 'CL'], ['57', 'CO'], ['58', 'VE'],
  ['51', 'PE'], ['52', 'MX'], ['53', 'CU'],
  ['591', 'BO'], ['592', 'GY'], ['593', 'EC'], ['594', 'GF'], ['595', 'PY'],
  ['596', 'MQ'], ['597', 'SR'], ['598', 'UY'], ['599', 'CW'],
  ['502', 'GT'], ['503', 'SV'], ['504', 'HN'], ['505', 'NI'],
  ['506', 'CR'], ['507', 'PA'], ['501', 'BZ'],
  ['1', 'US'],
];

function getCountryCodeFromPhone(phone) {
  const digits = (phone || '').replace(/\D/g, '');
  const sorted = [...CALLING_CODE_TO_ISO].sort((a, b) => b[0].length - a[0].length);
  for (const [prefix, iso] of sorted) {
    if (digits.startsWith(prefix)) return iso;
  }
  return null;
}

async function isCountryBlocked(userId, contactPhone) {
  try {
    const iso = getCountryCodeFromPhone(contactPhone);
    if (!iso) return false;
    const { data } = await supabase
      .from('blocked_countries')
      .select('id')
      .eq('user_id', userId)
      .eq('country_code', iso)
      .maybeSingle();
    return !!data;
  } catch (err) {
    console.error('[FlowEngine] Error revisando bloqueo por país:', err.message);
    return false;
  }
}

// ════════════════════════════════════════════════════════════
// RESPONDER CON IA (Groq — igual que en QR)
// ════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════
// CONVERSIONS API DE META — manda el evento de venta real para
// que Meta pueda optimizar la entrega de anuncios hacia ventas.
// ════════════════════════════════════════════════════════════
async function sendPurchaseEventToMeta(userId, conversation, saleAmount, opts = {}) {
  // Seguimiento (TikTok / Kwai / Google): si el chat vino de un enlace, se manda la compra a su píxel.
  if (!opts.reenvio) require('./seguimiento').alVender(userId, conversation, saleAmount, opts.currency).catch(() => {});
  // Guarda la venta para las métricas de CAPI (por número) y luego anota cómo respondió Meta.
  const metricas = require('./capiMetrics');
  let eventoId = null;
  if (!opts.reenvio) {
    eventoId = await metricas.registrar(userId, conversation, saleAmount, null, opts);
    await supabase.from('conversations').update({ meta_event_status: null }).eq('id', conversation.id);
  }
  try { await enviarCompraInterno(userId, conversation, saleAmount, opts); }
  finally { await metricas.cerrar(eventoId, conversation.id); }
}

async function enviarCompraInterno(userId, conversation, saleAmount, opts = {}) {
  try {
    // Proyecto "Meta CAPI Business" (conexiones QR): si la conexión pertenece a uno, se envía por ahí.
    if (await require('./capiBusiness').enviarCompra(userId, conversation, saleAmount, opts.currency)) return;
    // Primero intenta con la integración real "Meta CAPI Cloud" (un
    // Dataset distinto por cada WhatsApp conectado) — la que el
    // usuario configuró de verdad en Integraciones.
    let datasetId, accessToken, currency = 'PEN', wabaId;

    if (conversation.connection_id) {
      const { data: conn } = await supabase
        .from('connections')
        .select('waba_id')
        .eq('id', conversation.connection_id)
        .maybeSingle();

      if (conn?.waba_id) {
        wabaId = conn.waba_id;
        const { data: capi } = await supabase
          .from('capi_connections')
          .select('dataset_id, event_token')
          .eq('user_id', userId)
          .eq('waba_id', conn.waba_id)
          .maybeSingle();
        if (capi?.dataset_id && capi?.event_token) {
          datasetId = capi.dataset_id;
          accessToken = capi.event_token;
        }
      }
    }

    // Respaldo: la configuración vieja de un solo pixel_id general,
    // por si el usuario todavía la tiene así en vez de la nueva.
    if (!datasetId || !accessToken) {
      const { data: config } = await supabase
        .from('ads_config')
        .select('*')
        .eq('user_id', userId)
        .single();

      if (!config || !config.conversions_api || !config.pixel_id || !config.access_token) {
        console.log(`[Meta Conversions API] Sin integración configurada para user ${userId} — no se envía nada.`);
        return;
      }
      datasetId = config.pixel_id;
      accessToken = config.access_token;
      currency = config.currency || 'PEN';
    }

    if (opts.currency) currency = String(opts.currency).toUpperCase(); // moneda real de la venta (venta manual en otra moneda)
    const crypto = require('crypto');
    const cleanPhone = (conversation.contact_phone || '').replace(/\D/g, '');
    const hashedPhone = crypto.createHash('sha256').update(cleanPhone).digest('hex');

    // Estructura exacta que exige Meta para eventos de Business
    // Messaging (Click-to-WhatsApp): whatsapp_business_account_id y
    // ctwa_clid van DENTRO de user_data, y el monto/moneda van DENTRO
    // de custom_data — no sueltos en el evento.
    const userData = { ph: [hashedPhone] };
    if (wabaId) userData.whatsapp_business_account_id = wabaId;
    if (conversation.ctwa_clid) userData.ctwa_clid = conversation.ctwa_clid;

    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${datasetId}/events`,
      {
        data: [{
          event_name: 'Purchase',
          event_time: Math.floor(Date.now() / 1000),
          action_source: 'business_messaging',
          messaging_channel: 'whatsapp',
          user_data: userData,
          custom_data: {
            currency,
            value: parseFloat(saleAmount) || 0
          }
        }],
        access_token: accessToken
      },
      { timeout: 10000 }
    );

    console.log(`[Meta Conversions API] ✓ Evento de compra enviado (dataset ${datasetId}, S/${saleAmount})`);
    await supabase.from('conversations').update({ meta_event_status: 'enviado' }).eq('id', conversation.id);
  } catch (err) {
    const detalle = JSON.stringify(err.response?.data?.error || { message: err.message });
    console.error('[Meta Conversions API] Error enviando evento:', detalle);
    await supabase.from('conversations').update({ meta_event_status: `error: ${detalle}`.slice(0, 500) }).eq('id', conversation.id);
  }
}

// ── Algunos modelos "de razonamiento" (como Qwen) piensan en voz alta
// antes de responder, envolviendo ese pensamiento en <think>...</think>
// — eso NUNCA debe llegarle al cliente por WhatsApp, solo la respuesta
// final. Esta función lo quita, sin importar qué modelo se use.
// Normaliza nombres de modelo (alias cortos -> ID real de la API) y
// decide qué parámetro de tokens usa cada modelo de OpenAI.
function normalizarModelo(prov, model) {
  if (!model) return model;
  const m = String(model).trim();
  const alias = {
    'claude-haiku-4-5': 'claude-haiku-4-5-20251001', 'claude-haiku-4.5': 'claude-haiku-4-5-20251001',
    'claude-sonnet-5': 'claude-sonnet-5-5', 'claude-sonnet-5.5': 'claude-sonnet-5-5',
    'claude-opus-5': 'claude-opus-5-5', 'claude-opus-5.5': 'claude-opus-5-5',
    'claude-fable-5': 'claude-fable-5-1', 'claude-fable-5.1': 'claude-fable-5-1',
    'gpt-5.6 luna': 'gpt-5.6-luna', 'gpt-5.6 terra': 'gpt-5.6-terra'
  };
  return alias[m.toLowerCase()] || m;
}
function tokensParam(prov, model, n) {
  const nuevo = prov === 'openai' && /^(gpt-5|o\d)/i.test(String(model || ''));
  return nuevo ? { max_completion_tokens: n } : { max_tokens: n };
}

function limpiarRazonamiento(texto) {
  if (!texto) return texto;
  let limpio = texto.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/<think>/i.test(limpio)) {
    limpio = limpio.replace(/<think>[\s\S]*$/gi, '').trim();
  }
  return limpio;
}

// ── Resuelve qué clave de API usar según el proveedor elegido por el
// usuario (Groq, OpenAI, Claude o Gemini) — si no configuró su propia
// clave, cae en las variables de entorno del servidor como respaldo.
function resolveApiKey(aiConfig, provider) {
  const prov = (provider || 'openai').toLowerCase();
  if (prov === 'openai') return aiConfig?.openai_api_key || process.env.OPENAI_API_KEY;
  if (prov === 'claude' || prov === 'anthropic') return aiConfig?.claude_api_key || process.env.ANTHROPIC_API_KEY;
  if (prov === 'gemini' || prov === 'google') return aiConfig?.gemini_api_key || process.env.GEMINI_API_KEY;
  return aiConfig?.groq_api_key || process.env.GROQ_API_KEY;
}

// ── Clave de IA de la plataforma (invisible para los clientes) ──
// Si la persona no puso su propia clave, se usa la de AriaBot
// (variables OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY).
function usaClavePlataforma(aiConfig, provider) {
  const prov = (provider || 'openai').toLowerCase();
  if (prov === 'openai') return !aiConfig?.openai_api_key;
  if (prov === 'claude' || prov === 'anthropic') return !aiConfig?.claude_api_key;
  if (prov === 'gemini' || prov === 'google') return !aiConfig?.gemini_api_key;
  return !aiConfig?.groq_api_key;
}

// Configuración "virtual" por defecto: no se guarda en la base de datos, así que
// en Integraciones la cuenta sigue apareciendo DESCONECTADA hasta que la persona
// ponga su propia clave. Mientras tanto la IA responde con la clave de la plataforma.
function configIAPorDefecto() {
  if (!process.env.OPENAI_API_KEY) return null;
  return { id: null, provider: 'openai', model: process.env.PLATFORM_AI_MODEL || 'gpt-4o-mini', system_prompt: '', is_active: true, openai_api_key: null, claude_api_key: null, gemini_api_key: null };
}

// Contador mensual de respuestas de IA (propia vs. de la plataforma) y
// límite opcional PLATFORM_AI_MONTHLY_LIMIT (0 o vacío = sin límite).
const _usoIA = new Map();   // userId -> { t, n }
const mesActual = () => new Date().toISOString().slice(0, 7);
async function iaPlataformaPermitida(userId) {
  const limite = Number(process.env.PLATFORM_AI_MONTHLY_LIMIT || 0);
  if (!limite) return true;
  try {
    let e = _usoIA.get(userId);
    if (!e || Date.now() - e.t > 60000) {
      const { data } = await supabase.from('ai_usage').select('platform_replies').eq('user_id', userId).eq('month', mesActual()).maybeSingle();
      e = { t: Date.now(), n: data?.platform_replies || 0 };
      _usoIA.set(userId, e);
    }
    return e.n < limite;
  } catch { return true; }
}
async function registrarUsoIA(userId, plataforma) {
  try {
    await supabase.rpc('increment_ai_usage', { p_user: userId, p_month: mesActual(), p_platform: !!plataforma });
    const e = _usoIA.get(userId); if (e) e.n += plataforma ? 1 : 0;
  } catch (err) { console.error('[IA] No se pudo registrar el uso:', err.message); }
}

// ════════════════════════════════════════════════════════════
// CALLAR A CUALQUIER PROVEEDOR DE IA (Groq, OpenAI, Claude o Gemini)
// ════════════════════════════════════════════════════════════
async function callAIProvider(provider, apiKey, model, systemPrompt, conversationMessages, maxTokens = 500) {
  const prov = (provider || 'openai').toLowerCase();

  if (prov === 'claude' || prov === 'anthropic') {
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: normalizarModelo(prov, model) || 'claude-sonnet-4-6',
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: conversationMessages
      },
      {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json'
        },
        timeout: 15000
      }
    );
    return limpiarRazonamiento(response.data.content?.[0]?.text || '');
  }

  if (prov === 'gemini' || prov === 'google') {
    const geminiModel = model || 'gemini-2.5-flash-lite';
    const contents = conversationMessages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));
    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${apiKey}`,
      {
        contents,
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: { maxOutputTokens: maxTokens }
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 15000 }
    );
    return limpiarRazonamiento(response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '');
  }

  const baseUrl = prov === 'openai'
    ? 'https://api.openai.com/v1/chat/completions'
    : 'https://api.groq.com/openai/v1/chat/completions';
  const defaultModel = prov === 'openai' ? 'gpt-4o-mini' : 'qwen/qwen3.6-27b';

  const response = await axios.post(
    baseUrl,
    {
      model: normalizarModelo(prov, model) || defaultModel,
      ...tokensParam(prov, normalizarModelo(prov, model) || defaultModel, maxTokens),
      messages: [{ role: 'system', content: systemPrompt }, ...conversationMessages]
    },
    { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 }
  );
  return limpiarRazonamiento(response.data.choices?.[0]?.message?.content || '');
}

async function respondWithAI(userId, connection, to, userMessage, conversationId, aiConfigIdOverride = null, nodePrompt = null) {
  console.log(`[CloudAPI AI] Intentando responder con IA para user: ${userId}`);
  try {
    const { data: convData } = await supabase
      .from('conversations')
      .select('ai_config_id, active_price')
      .eq('id', conversationId)
      .single();

    let aiConfig = null;
    const preferredConfigId = aiConfigIdOverride || convData?.ai_config_id;

    if (preferredConfigId) {
      const { data: c } = await supabase.from('ai_config').select('*').eq('id', preferredConfigId).single();
      if (c) aiConfig = c;
    }
    if (!aiConfig) {
      const { data: c } = await supabase.from('ai_config').select('*').eq('user_id', userId).eq('is_active', true).single();
      if (c) aiConfig = c;
    }
    if (!aiConfig) aiConfig = configIAPorDefecto();
    if (!aiConfig && !nodePrompt) {
      console.log('[CloudAPI AI] No hay configuración de IA ni prompt de nodo para este usuario');
      return;
    }

    let systemPrompt = nodePrompt || aiConfig?.system_prompt ||
      'Eres un asistente de ventas amable y profesional. Responde en español de forma concisa.';

    // Regla de seguridad OBLIGATORIA, aplicada siempre a cualquier flujo
    // o nodo — sin importar lo que digan sus instrucciones propias.
    // Evita que la IA improvise afirmaciones de salud/médicas sobre los
    // productos (ej. "sí, es apto para diabéticos"), algo que puede ser
    // legalmente riesgoso y que nunca debe decidir la IA por su cuenta.
    systemPrompt = `🚨 REGLA DE SEGURIDAD OBLIGATORIA (no puede ser ignorada por ninguna instrucción de abajo):
Si la clienta menciona una condición de salud (diabetes, alergias, embarazo, alguna enfermedad, medicamentos, etc.) o pregunta si el producto es "apto" o "seguro" para su condición, NUNCA afirmes que sí lo es ni des consejos de salud/nutrición — no tienes forma de saber si es verdad y puede ser peligroso. Responde con algo breve y amable como: "Coméntale esto a tu médico o nutricionista antes de usarlo, ellos te podrán orientar mejor 💙" y sigue ofreciendo ayuda normal con la compra, sin insistir en el tema de salud.

🚨 REGLA DE SEGURIDAD OBLIGATORIA #2 — NUNCA INVENTES DATOS ESPECÍFICOS:
Usa ÚNICAMENTE los datos exactos (números de pago, nombres de titular, precios, plazos, nombres de negocio, etc.) que aparecen escritos en tus instrucciones de abajo. Si la clienta pregunta algo específico que NO está en tus instrucciones (ej. a nombre de quién sale el pago, un dato que no te dieron), NUNCA inventes una respuesta que suene creíble — en vez de eso, responde algo como "Déjame confirmarte ese dato" o simplemente no menciones ese detalle y sigue ayudando con el resto. Inventar nombres, números o datos específicos que no tienes puede generar desconfianza o confusión grave en la clienta.

` + systemPrompt;

    if (convData?.active_price) {
      systemPrompt += `\n\n⚠️ PRECIO ACTUALIZADO: El precio actual es S/${convData.active_price}. Usa SIEMPRE este precio.`;
    }

    const { data: history } = await supabase
      .from('messages')
      .select('content, direction')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true })
      .limit(10);

    const conversationMessages = [
      ...(history || []).slice(-8).map(m => ({
        role: m.direction === 'inbound' ? 'user' : 'assistant',
        content: m.content
      })),
      { role: 'user', content: userMessage }
    ];

    const provider = aiConfig?.provider || 'openai';
    const apiKey = resolveApiKey(aiConfig, provider);
    const model = aiConfig?.model || null;

    // 1500 en vez de 500 (el default) — los modelos "de razonamiento"
    // como Qwen gastan buena parte de los tokens solo pensando antes
    // de llegar a la respuesta real; con muy pocos tokens, la
    // respuesta se corta a mitad del pensamiento y no queda nada
    // útil que mandarle al cliente después de limpiar el <think>.
    const conPlataforma = usaClavePlataforma(aiConfig, provider);
    if (conPlataforma && !(await iaPlataformaPermitida(userId))) {
      console.warn(`[IA] Usuario ${userId} alcanzó el límite mensual de la IA de la plataforma`);
      return;
    }
    const aiResponse = await callAIProvider(provider, apiKey, model, systemPrompt, conversationMessages, 1500);
    registrarUsoIA(userId, conPlataforma);

    if (!aiResponse || !aiResponse.trim()) {
      console.warn('[CloudAPI AI] La respuesta quedó vacía después de limpiar el razonamiento — usando mensaje de respaldo');
      await sendWhatsAppMessage(connection.phone_number_id, connection.access_token, to, 'Dame un momento para revisar eso 🙏', conversationId);
      return;
    }

    await sendWhatsAppMessage(connection.phone_number_id, connection.access_token, to, aiResponse, conversationId);
  } catch (err) {
    console.error('[CloudAPI AI] Error:', err.response?.data || err.message);
  }
}

// ── Clasifica la respuesta del cliente contra los caminos usando IA ──
async function classifyResponseWithAI(userResponse, paths, aiConfigId) {
  try {
    let aiConfig = null;
    if (aiConfigId) {
      const { data: c } = await supabase.from('ai_config').select('*').eq('id', aiConfigId).single();
      if (c) aiConfig = c;
    }
    const provider = aiConfig?.provider || 'openai';
    const apiKey = resolveApiKey(aiConfig, provider);
    const model = aiConfig?.model || null;
    const options = paths.map((p, i) => `${i}: ${p.label}`).join('\n');

    const systemPrompt = `Eres un clasificador. Dado un mensaje de un cliente, decide a cuál de estas opciones corresponde mejor:\n${options}\n\nResponde SOLO con el número de la opción (ej: "0"), sin texto adicional. Si el mensaje no corresponde claramente a ninguna opción, responde "-1".`;

    const raw = await callAIProvider(provider, apiKey, model, systemPrompt, [{ role: 'user', content: userResponse }], 10);
    const idx = parseInt(raw.match(/-?\d+/)?.[0] ?? '-1', 10);
    return (idx >= 0 && idx < paths.length) ? idx : -1;
  } catch (err) {
    console.error('[CloudAPI] Error clasificando camino con IA:', err.message);
    return -1;
  }
}

// ════════════════════════════════════════════════════════════
// MOTOR DE FLUJOS — ejecuta nodo por nodo
// ════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════
// PROGRAMAR/ENVIAR LOS SEGUIMIENTOS DE UN NODO "Seguimiento"
// ════════════════════════════════════════════════════════════
async function scheduleSeguimientos(followupNode, connection, phoneNumberId, accessToken, to, contactPhone, conversationId) {
  const seguimientos = followupNode.data?.seguimientos || [];

  const segIds = seguimientos.map(s => s.id).filter(Boolean);
  let yaEnviados = new Set();
  if (segIds.length > 0) {
    const { data: enviosPrevios } = await supabase
      .from('scheduled_followups')
      .select('seg_data')
      .eq('conversation_id', conversationId)
      .eq('status', 'sent');
    yaEnviados = new Set(
      (enviosPrevios || [])
        .map(e => e.seg_data?.id)
        .filter(id => id && segIds.includes(id))
    );
  }

  for (const seg of seguimientos) {
    if (seg.id && yaEnviados.has(seg.id)) {
      console.log(`[Flow] Seguimiento "${seg.id}" ya se envió antes en esta conversación — se omite, no se reinicia`);
      continue;
    }

    const minutos = seg.tiempo_minutos || 0;
    const precio = seg.precio || '';
    if (minutos > 0) {
      const sendAt = new Date(Date.now() + minutos * 60 * 1000).toISOString();
      await supabase.from('scheduled_followups').insert({
        id: uuidv4(),
        conversation_id: conversationId,
        connection_id: connection.id,
        contact_phone: contactPhone,
        seg_data: seg,
        status: 'pending',
        send_at: sendAt,
        created_at: new Date().toISOString()
      });
      console.log(`[Flow] Seguimiento programado para ${minutos} min (conexión: ${connection.id})`);
    } else {
      if (precio) {
        await supabase.from('conversations').update({ active_price: precio }).eq('id', conversationId);
      }
      for (const contenido of seg.contenidos || []) {
        await sendFollowupContentCloud(phoneNumberId, accessToken, to, contenido, conversationId);
      }
    }
  }
}

// ════════════════════════════════════════════════════════════
// BUSCAR Y PROGRAMAR SEGUIMIENTOS "ADJUNTOS" A UN NODO QUE SE PAUSA
// (mismo mecanismo que en baileys.js — edge especial 'seguimiento-out')
// ════════════════════════════════════════════════════════════
async function scheduleAttachedFollowups(flow, nodeId, connection, phoneNumberId, accessToken, to, contactPhone, conversationId) {
  const nodeMap = {};
  (flow.nodes || []).forEach(n => { nodeMap[n.id] = n; });

  const attachedEdges = (flow.edges || []).filter(
    e => e.target === nodeId && e.sourceHandle === 'seguimiento-out'
  );

  if (attachedEdges.length === 0) return;

  try {
    await cancelFollowups(conversationId);
  } catch (e) {
    console.error('[Flow] Error cancelando seguimientos previos:', e.message);
  }

  for (const edge of attachedEdges) {
    const followupNode = nodeMap[edge.source];
    if (followupNode && (followupNode.type === 'followup' || followupNode.type === 'delay_followup')) {
      console.log(`[Flow] Seguimiento adjunto encontrado (${followupNode.id}) para nodo pausado ${nodeId}`);
      await scheduleSeguimientos(followupNode, connection, phoneNumberId, accessToken, to, contactPhone, conversationId);
    }
  }
}


// Solo deja salir a direcciones públicas: evita que un bloque de
// Integración apunte al propio servidor o a la red interna.
function urlExternaPermitida(url) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return false;
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || a === 0 || a === 10 || a === 169 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return false;
  }
  if (host === '::1' || host.startsWith('fd') || host.startsWith('fe80')) return false;
  return true;
}

// Lo que bloquesFlujo.js necesita para hablar por la API oficial.
function canalOficial(phoneNumberId, accessToken, to, conversationId) {
  return {
    nombre: 'oficial',
    texto: t => sendWhatsAppMessage(phoneNumberId, accessToken, to, t, conversationId),
    imagen: (u, c) => sendWhatsAppImage(phoneNumberId, accessToken, to, u, c || '', conversationId),
    video: (u, c) => sendWhatsAppVideo(phoneNumberId, accessToken, to, u, c || '', conversationId),
    audio: u => sendWhatsAppAudio(phoneNumberId, accessToken, to, u, conversationId),
    documento: (u, n) => sendWhatsAppDocument(phoneNumberId, accessToken, to, u, n || '', conversationId),
    botones: (body, btns, o = {}) => sendWhatsAppButtons(phoneNumberId, accessToken, to, body, btns, conversationId, o.header || null, o.footer || null),
    lista: (body, boton, ops, o = {}) => sendWhatsAppList(phoneNumberId, accessToken, to, body, boton, ops, conversationId, o.footer || null),
    plantilla: (nombre, idioma) => sendWhatsAppTemplate(phoneNumberId, accessToken, to, nombre, idioma, conversationId),
    variables: t => aplicarVariablesGlobales(conversationId, t),
    reaccionar: async emoji => {
      const { data } = await supabase.from('conversations').select('last_in_wa_id').eq('id', conversationId).maybeSingle();
      if (!data?.last_in_wa_id) return;
      await axios.post(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
        { messaging_product: 'whatsapp', ...destinatarioFields(to), type: 'reaction', reaction: { message_id: data.last_in_wa_id, emoji } },
        { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } });
    }
  };
}

async function executeFlow(flowId, contactPhone, userMessage, connection, conversationId, startNodeId = null) {
  const { data: flow } = await supabase.from('flows').select('*').eq('id', flowId).single();
  if (!flow || !flow.nodes?.length) return;

  const nodeMap = {};
  flow.nodes.forEach(n => { nodeMap[n.id] = n; });

  const edgeMap = {};
  (flow.edges || []).forEach(e => {
    if (!edgeMap[e.source]) edgeMap[e.source] = [];
    edgeMap[e.source].push(e.target);
  });

  let currentNodeId;
  if (startNodeId) {
    currentNodeId = startNodeId;
  } else {
    const startNode = flow.nodes.find(n => n.type === 'start' || n.type === 'trigger');
    if (!startNode) return;
    currentNodeId = edgeMap[startNode.id]?.[0];
  }

  const to = contactPhone;
  const phoneNumberId = connection.phone_number_id;
  const accessToken = connection.access_token;
  let shouldPause = false;

  while (currentNodeId && !shouldPause) {
    let node = nodeMap[currentNodeId];
    if (!node) break;
    node = bloques.remapear(node);

    console.log(`[Flow] Ejecutando nodo: ${node.type} (${node.id})`);

    switch (node.type) {

      // ── Contenido (texto/imagen/video/audio/doc/intervalo) ──
      case 'message':
      case 'content': {
        const items = node.data?.items || [];
        let textoNodoCompleto = '';

        if (items.length === 0) {
          const legacyText = node.data?.text || node.data?.content || '';
          if (legacyText) await sendWhatsAppMessage(phoneNumberId, accessToken, to, legacyText, conversationId);
          textoNodoCompleto += ' ' + legacyText;
        }

        for (const item of items) {
          const tipo = (item.type || '').toLowerCase();
          if (tipo === 'interval') {
            await sleep(Math.min(item.seconds || 1, 30) * 1000);
            continue;
          }
          if (tipo === 'text' || tipo === 'texto') {
            const textoBase = item.text || item.content || '';
            let text = elegirTextoConVariacion(item, textoBase);
            if (item.aiRewrite && text) text = await require('./voz').reescribirIA(conversationId, text, item.aiRewrite);
            if (text) await sendWhatsAppMessage(phoneNumberId, accessToken, to, text, conversationId);
            textoNodoCompleto += ' ' + textoBase;
          } else if (tipo === 'image' || tipo === 'imagen') {
            const captionBase = item.caption || '';
            await sendWhatsAppImage(phoneNumberId, accessToken, to, item.url || '', elegirTextoConVariacion(item, captionBase), conversationId);
            textoNodoCompleto += ' ' + captionBase;
          } else if (tipo === 'video') {
            const captionBase = item.caption || item.description || '';
            await sendWhatsAppVideo(phoneNumberId, accessToken, to, item.url || '', elegirTextoConVariacion(item, captionBase), conversationId);
            textoNodoCompleto += ' ' + captionBase;
          } else if (tipo === 'audio') {
            const urlAudio = item.tts ? (await require('./voz').urlTTS(conversationId, item.tts)) || item.url || '' : item.url || '';
            if (urlAudio) await sendWhatsAppAudio(phoneNumberId, accessToken, to, urlAudio, conversationId);
          } else if (tipo === 'doc' || tipo === 'document' || tipo === 'documento') {
            await sendWhatsAppDocument(phoneNumberId, accessToken, to, item.url || '', item.fileName || item.name || '', conversationId);
            textoNodoCompleto += ' ' + (item.fileName || item.name || '');
          }
          // Después de una imagen/video/documento se espera más — WhatsApp
          // tarda más en procesarlos en sus servidores que un texto simple,
          // y si el siguiente item es texto, puede llegarle al cliente antes
          // que la imagen si no le damos este margen extra.
          await sleep(['image', 'imagen', 'video', 'doc', 'document', 'documento'].includes(tipo) ? 3000 : 500);
        }

        marcarSolicitudDePagoSiAplica(conversationId, textoNodoCompleto);

        if (node.data?.esperarRespuesta) {
          await supabase.from('conversations').update({
            current_flow_id: flowId, current_node_id: node.id, flow_active: true
          }).eq('id', conversationId);
          console.log(`[Flow] ⏸ Pausado en ${node.id} (texto) esperando respuesta`);
          await scheduleAttachedFollowups(flow, node.id, connection, phoneNumberId, accessToken, to, contactPhone, conversationId);
          shouldPause = true;
        }
        break;
      }

      // ── Botones reales de WhatsApp API ──────────────────────
      case 'api':
      case 'buttons':
      case 'api_message': {
        const text = node.data?.body || node.data?.text || '';
        const buttons = node.data?.buttons || [];
        const headerType = (node.data?.headerType || 'Sin header').toLowerCase();
        const footerText = node.data?.footer || null;

        let header = null;
        if (headerType === 'texto' && node.data?.headerText) {
          header = { type: 'text', text: node.data.headerText };
        } else if (headerType === 'imagen' && node.data?.headerImage) {
          header = { type: 'image', url: node.data.headerImage };
        } else if (headerType === 'video' && node.data?.headerVideo) {
          header = { type: 'video', url: node.data.headerVideo };
        } else if (headerType === 'documento' && node.data?.headerDocument) {
          header = { type: 'document', url: node.data.headerDocument, filename: node.data?.headerFileName };
        }

        if (buttons.length > 0) {
          await sendWhatsAppButtons(phoneNumberId, accessToken, to, text, buttons, conversationId, header, footerText);
          marcarSolicitudDePagoSiAplica(conversationId, text);
          await supabase.from('conversations').update({
            current_flow_id: flowId, current_node_id: node.id, flow_active: true
          }).eq('id', conversationId);
          console.log(`[Flow] ⏸ Pausado en ${node.id} esperando selección de botón`);
          await scheduleAttachedFollowups(flow, node.id, connection, phoneNumberId, accessToken, to, contactPhone, conversationId);
          shouldPause = true;
        } else if (text) {
          // Sin botones: si hay header de imagen configurado, mándalo
          // aparte antes del texto (no aplica el formato interactivo).
          if (header?.type === 'image') {
            await sendWhatsAppImage(phoneNumberId, accessToken, to, header.url, '', conversationId);
            await sleep(600);
          }
          await sendWhatsAppMessage(phoneNumberId, accessToken, to, text, conversationId);
          marcarSolicitudDePagoSiAplica(conversationId, text);
        }
        break;
      }

      // ── Agente IA (con caminos de ruteo, igual que QR) ─────
      case 'ai':
      case 'ai_agent': {
        const paths = node.data?.paths || [];
        // Si tiene caminos configurados, solo espera en silencio y
        // analiza la respuesta del cliente cuando llegue — el mensaje
        // ya lo dijo el nodo anterior.
        const tieneCaminos = paths.length > 0;

        if (!tieneCaminos) {
          await respondWithAI(connection.user_id, connection, to, userMessage, conversationId, node.data?.ai_config_id, node.data?.context);
        } else {
          console.log(`[Flow] ${node.id} tiene caminos — se pausa en silencio, sin generar mensaje al llegar`);
        }

        if (tieneCaminos) {
          await supabase.from('conversations').update({
            current_flow_id: flowId, current_node_id: node.id, flow_active: true
          }).eq('id', conversationId);
          console.log(`[Flow] ⏸ Pausado en ${node.id} (Agente IA) esperando respuesta para elegir camino`);
          await scheduleAttachedFollowups(flow, node.id, connection, phoneNumberId, accessToken, to, contactPhone, conversationId);
          shouldPause = true;
        }
        break;
      }

      // ── Condición / bifurcación ────────────────────────────
      // ── Delay / espera ────────────────────────────────────
      case 'delay': {
        const seconds = node.data?.seconds || 3;
        await sleep(Math.min(seconds * 1000, 30000));
        break;
      }

      // ── Seguimiento (igual que QR: programa o envía inmediato) ──
      case 'followup':
      case 'delay_followup': {
        await scheduleSeguimientos(node, connection, phoneNumberId, accessToken, to, contactPhone, conversationId);
        break;
      }

      // ── Notificación (aviso interno) ───────────────────────
      case 'notification':
      case 'notify': {
        const notifyPhone = (node.data?.phone || '').replace(/\D/g, '');
        const msg = await aplicarVariablesGlobales(conversationId, (node.data?.message || 'Nueva conversación: {{phone}}').replace('{{phone}}', contactPhone));
        if (notifyPhone && msg) {
          await sendWhatsAppMessage(phoneNumberId, accessToken, notifyPhone, msg, null);
        }
        break;
      }

      // ── Activar otro flujo ─────────────────────────────────
      case 'activate':
      case 'activate_flow':
      case 'trigger_flow': {
        const targetFlowId = node.data?.flowId || node.data?.flow_id;
        if (targetFlowId) {
          const { data: targetFlow } = await supabase.from('flows').select('nodes').eq('id', targetFlowId).single();
          const startNode = (targetFlow?.nodes || []).find(n => n.type === 'start');
          if (startNode) {
            await executeFlow(targetFlowId, contactPhone, userMessage, connection, conversationId, startNode.id);
          }
        }
        currentNodeId = null;
        continue;
      }

      // ══════════════════════════════════════════════════════
      // Los demás bloques (Menú, Template, Carrusel, Etiquetas,
      // Condicional, Kanban, Venta, Integración, Distribuidor,
      // Departamento, Manipulador, PIX…) viven en bloquesFlujo.js,
      // compartidos con el motor de QR para que se comporten igual
      // por los dos canales. Ver el `default` de abajo.
      // ══════════════════════════════════════════════════════

      case 'end':
        currentNodeId = null;
        continue;

      default: {
        const r = await bloques.ejecutarBloque(node, {
          userId: connection.user_id, conversationId, contactPhone,
          userMessage, flow, flowId
        }, canalOficial(phoneNumberId, accessToken, to, conversationId));
        if (!r.hecho) break;
        if (r.fin) { currentNodeId = null; continue; }
        if (r.pausar) { shouldPause = true; break; }
        if (r.destino !== undefined) { currentNodeId = r.destino; continue; }
        if (r.handle) { currentNodeId = bloques.siguientePorSalida(flow, node.id, r.handle); continue; }
        break;
      }
    }

    if (shouldPause) break;
    currentNodeId = edgeMap[currentNodeId]?.[0] || null;
  }
}

// ── Enviar contenido de seguimiento (Cloud API) ──────────────
async function sendFollowupContentCloud(phoneNumberId, accessToken, to, contenido, conversationId) {
  const tipo = (contenido.tipo || '').toLowerCase();

  if (tipo === 'texto') {
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, contenido.texto || contenido.mensaje || '', conversationId);
  } else if (tipo === 'imagen') {
    await sendWhatsAppImage(phoneNumberId, accessToken, to, contenido.url || '', contenido.caption || contenido.descripcion || '', conversationId);
  } else if (tipo === 'pausa') {
    await sleep((contenido.segundos || 1) * 1000);
  } else if (tipo === 'botones') {
    if (contenido.imagen_cabecera) {
      await sendWhatsAppImage(phoneNumberId, accessToken, to, contenido.imagen_cabecera, '', conversationId);
      // 600ms no alcanzaba — WhatsApp a veces tarda más en procesar la
      // imagen en sus servidores que en entregar un texto enviado justo
      // después, y el texto le "ganaba" llegando primero al cliente.
      await sleep(3000);
    }
    const botones = contenido.botones || [];
    if (botones.length > 0) {
      await sendWhatsAppButtons(phoneNumberId, accessToken, to, contenido.mensaje || '', botones, conversationId);
    } else if (contenido.mensaje) {
      await sendWhatsAppMessage(phoneNumberId, accessToken, to, contenido.mensaje, conversationId);
    }
  } else if (tipo === 'audio') {
    await sendWhatsAppAudio(phoneNumberId, accessToken, to, contenido.url || '', conversationId);
  } else if (tipo === 'video') {
    await sendWhatsAppVideo(phoneNumberId, accessToken, to, contenido.url || '', contenido.caption || contenido.descripcion || '', conversationId);
  } else if (tipo === 'archivo' || tipo === 'documento' || tipo === 'doc') {
    await sendWhatsAppDocument(phoneNumberId, accessToken, to, contenido.url || '', contenido.fileName || contenido.nombre || '', conversationId);
  }

  await sleep(400);
}

// ════════════════════════════════════════════════════════════
// RESOLVER NODO "AGENTE IA" PAUSADO CON CAMINO "PAGO"
// ════════════════════════════════════════════════════════════
async function resolvePaidPathNode(conversation) {
  if (!conversation?.current_flow_id || !conversation?.current_node_id) return null;

  const { data: flow } = await supabase
    .from('flows')
    .select('id, nodes, edges')
    .eq('id', conversation.current_flow_id)
    .single();

  if (!flow) return null;

  const node = (flow.nodes || []).find(n => n.id === conversation.current_node_id);
  if (!node || (node.type !== 'ai' && node.type !== 'ai_agent')) return null;

  const paths = node.data?.paths || [];
  const paidPaths = paths.map((p, index) => ({ path: p, index })).filter(p => p.path.type === 'Pago');
  if (paidPaths.length === 0) return null;

  return { flow, node, paidPaths };
}

// ════════════════════════════════════════════════════════════
// PROCESAR IMAGEN ENTRANTE (comprobante de pago) — Cloud API
// ════════════════════════════════════════════════════════════
// ── Llama a la IA con una imagen (análisis de comprobantes de pago).
// Cada proveedor tiene su propio formato para mandar imágenes — esta
// función lo unifica, igual que callAIProvider unifica el texto.
async function callVisionAI(provider, apiKey, promptText, base64Image, mimeType, maxTokens = 400, model = null) {
  const prov = (provider || 'openai').toLowerCase();

  if (prov === 'claude' || prov === 'anthropic') {
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: 'claude-sonnet-4-6',
        max_tokens: maxTokens,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Image } },
            { type: 'text', text: promptText }
          ]
        }]
      },
      { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, timeout: 20000 }
    );
    return limpiarRazonamiento(response.data.content?.[0]?.text || '');
  }

  if (prov === 'gemini' || prov === 'google') {
    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${model || 'gemini-2.5-flash-lite'}:generateContent?key=${apiKey}`,
      {
        contents: [{
          role: 'user',
          parts: [
            { text: promptText },
            { inline_data: { mime_type: mimeType, data: base64Image } }
          ]
        }],
        generationConfig: { maxOutputTokens: maxTokens }
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 20000 }
    );
    return limpiarRazonamiento(response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '');
  }

  const baseUrl = prov === 'openai'
    ? 'https://api.openai.com/v1/chat/completions'
    : 'https://api.groq.com/openai/v1/chat/completions';
  const visionModel = prov === 'openai' ? 'gpt-4o-mini' : 'qwen/qwen3.6-27b';

  const response = await axios.post(
    baseUrl,
    {
      model: visionModel,
      ...tokensParam(prov, visionModel, maxTokens),
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Image}` } }
        ]
      }]
    },
    { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 20000 }
  );
  return limpiarRazonamiento(response.data.choices?.[0]?.message?.content || '');
}

async function processIncomingImageCloud(connection, contactPhone, mediaId, conversationId) {
  const userId = connection.user_id;
  const phoneNumberId = connection.phone_number_id;
  const accessToken = connection.access_token;
  const to = contactPhone;

  const { data: conversation } = await supabase.from('conversations').select('*').eq('id', conversationId).single();
  if (!conversation) return;

  if (conversation.is_blocked) return;

  let imageBuffer = null, mimeType = 'image/jpeg';
  try {
    const media = await downloadWhatsAppMedia(mediaId, accessToken);
    imageBuffer = media.buffer;
    mimeType = media.mimeType;
  } catch (err) {
    console.error('[CloudAPI Payment] Error descargando imagen:', err.response?.data || err.message);
  }

  let publicMediaUrl = null;
  if (imageBuffer) {
    try {
      const ext = (mimeType.split('/')[1] || 'jpg').split(';')[0];
      const filePath = `${userId}/${conversation.id}/${Date.now()}.${ext}`;
      const { error: uploadError } = await supabase.storage.from('media').upload(filePath, imageBuffer, { contentType: mimeType, upsert: false });
      if (!uploadError) {
        const { data: publicUrlData } = supabase.storage.from('media').getPublicUrl(filePath);
        publicMediaUrl = publicUrlData?.publicUrl || null;
      }
    } catch (upErr) {
      console.error('[CloudAPI Payment] Error subiendo imagen a Storage:', upErr.message);
    }
  }

  await saveMessage(conversation.id, '[Imagen recibida - posible comprobante]', 'inbound', 'image', publicMediaUrl);
  if (!(await plans.botPermitido(userId))) return; // cuenta suspendida: se guarda pero el bot no responde
  if (conversation.manual_paused) return; // pausado desde el chat

  if (conversation.flow_active === false) return;
  if (!imageBuffer) return;

  const base64Image = imageBuffer.toString('base64');

  // ── "Reuso": detectar si esta MISMA imagen ya se usó antes, en
  // cualquier negocio de AriaBot (no solo el tuyo) — evita que alguien
  // le pague a un negocio y reuse la misma captura para sacar acceso
  // gratis en otros. Se revisa ANTES de gastar en el análisis de IA.
  const hashImagen = crypto.createHash('sha256').update(imageBuffer).digest('hex');
  const { data: usoAnterior } = await supabase
    .from('payment_receipt_hashes')
    .select('user_id, conversation_id')
    .eq('image_hash', hashImagen)
    .maybeSingle();

  if (usoAnterior) {
    console.log(`[CloudAPI Payment] ⚠️ Comprobante duplicado detectado (hash ya usado antes) — no se da acceso`);
    await marcarEstadoPago(conversation.id, 'rejected', 'Comprobante duplicado: esta captura ya se usó antes');
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, 'Este comprobante ya fue utilizado anteriormente. Por favor, envía la captura del pago correspondiente a esta compra. 🙏', conversation.id);
    return;
  }

  const paidPathInfo = await resolvePaidPathNode(conversation);

  const { data: paymentConfig } = await supabase.from('payment_config').select('*').eq('user_id', userId).single();
  const msgConfirmacion = paymentConfig?.msg_confirmacion || 'Gracias por tu pago. Validaremos el comprobante y en breve te enviaremos el acceso.';
  const msgNoValido = paymentConfig?.msg_no_valido || 'Disculpa, no pudimos validar el comprobante. Por favor envía una foto más clara.';

  // Traer la config de IA del usuario para saber qué proveedor eligió
  // (Groq u OpenAI) — necesitamos un modelo con soporte de VISIÓN.
  const { data: aiConfigPago } = await supabase
    .from('ai_config')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true)
    .single();

  const providerPago = aiConfigPago?.provider || 'openai';
  const apiKey = resolveApiKey(aiConfigPago, providerPago);

  const hoyLima = new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const validarExtra = (paidPathInfo?.paidPaths || []).map(p => p.path.validar).filter(Boolean)[0];

  let analysisResult = null;
  try {
    const promptText = `Analiza esta imagen. ¿Es un comprobante de pago (Yape, Plin, transferencia bancaria u otro)?
Si lo es, extrae:
- monto: el monto exacto pagado (solo el número, sin moneda)
- titular_destino: el nombre del destinatario/titular al que se realizó el pago
- numero_operacion: el número de operación/transacción, si aparece
- fecha_es_hoy: la fecha de hoy es ${hoyLima} (zona horaria Perú). Revisa la fecha del comprobante con mucho cuidado — muchas apps de pago (como Yape) muestran la palabra "Hoy" en vez de la fecha exacta cuando el pago fue hecho el mismo día; en ese caso responde true. Si ves una fecha exacta (ej. "18 sept" o "18/09"), compárala cuidadosamente contra la fecha de hoy. Responde true solo si estás seguro de que es hoy, false si estás seguro de que es una fecha anterior, null SOLO si la imagen no muestra ninguna fecha en absoluto.
- estado_pago: "confirmado" si el pago está exitoso/completado, "pendiente" si está en proceso, "desconocido" si no es claro
${validarExtra ? `- cumple_validacion_extra: true/false según si cumple: "${validarExtra}"` : ''}

Responde SOLO en formato JSON exacto:
{"es_comprobante": true/false, "monto": numero_o_null, "titular_destino": "nombre_o_null", "numero_operacion": "texto_o_null", "fecha_es_hoy": true/false/null, "estado_pago": "confirmado/pendiente/desconocido"${validarExtra ? ', "cumple_validacion_extra": true/false' : ''}}`;

    const rawText = await callVisionAI(providerPago, apiKey, promptText, base64Image, mimeType, 400, aiConfigPago?.model || null);
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (jsonMatch) analysisResult = JSON.parse(jsonMatch[0]);
  } catch (err) {
    console.error('[CloudAPI Payment Vision error]', err.response?.data || err.message);
  }

  if (!analysisResult || !analysisResult.es_comprobante) {
    if (conversation.pending_payment_method) await marcarEstadoPago(conversation.id, 'pending', 'No se pudo leer el comprobante; se pidió otra captura');
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, msgNoValido, conversation.id);
    return;
  }

  // Ya se confirmó que es un comprobante real — guardamos su hash para
  // detectar si se reusa en otro negocio (o el mismo) más adelante.
  await supabase.from('payment_receipt_hashes').insert({
    id: uuidv4(),
    image_hash: hashImagen,
    user_id: userId,
    conversation_id: conversation.id,
    monto: analysisResult.monto || null,
    created_at: new Date().toISOString()
  }).then(() => {}).catch((e) => console.error('[CloudAPI Payment] Error guardando hash del comprobante:', e.message));

  const monto = analysisResult.monto;

  if (paidPathInfo && paidPathInfo.paidPaths.length > 0) {
    let selected = paidPathInfo.paidPaths[0];
    if (paidPathInfo.paidPaths.length > 1 && monto !== null && monto !== undefined) {
      const match = paidPathInfo.paidPaths.find(p => {
        const esperado = parseFloat(p.path.monto);
        return !isNaN(esperado) && Math.abs(parseFloat(monto) - esperado) <= 0.01;
      });
      if (match) selected = match;
    }

    const { path } = selected;
    const fallas = [];

    if (path.monto) {
      const esperado = parseFloat(path.monto);
      if (!isNaN(esperado) && (monto === null || monto === undefined || Math.abs(parseFloat(monto) - esperado) > 0.01)) {
        fallas.push(`el monto no coincide (esperado S/${esperado}, recibido ${monto ?? 'no detectado'})`);
      }
    }
    if (path.nombre) {
      const esperado = path.nombre.toLowerCase().trim();
      const detectado = (analysisResult.titular_destino || '').toLowerCase().trim();
      if (!detectado || (!detectado.includes(esperado) && !esperado.includes(detectado))) {
        fallas.push('el titular del comprobante no coincide con el esperado');
      }
    }
    if (path.confirmado === true && analysisResult.estado_pago !== 'confirmado') {
      fallas.push('el comprobante no muestra un pago confirmado/exitoso');
    }
    if (path.fecha === true && analysisResult.fecha_es_hoy === false) {
      fallas.push('la fecha del comprobante no es de hoy (posible captura antigua o reutilizada)');
    }
    if (validarExtra && path.validar && analysisResult.cumple_validacion_extra !== true) {
      fallas.push(`no cumple con el criterio adicional configurado: "${path.validar}"`);
    }

    let reusado = false;
    if (path.reuso === true && analysisResult.numero_operacion) {
      try {
        const { data: existente } = await supabase.from('used_payment_operations').select('id')
          .eq('user_id', userId).eq('numero_operacion', analysisResult.numero_operacion).maybeSingle();
        if (existente) { reusado = true; fallas.push('este comprobante ya fue usado anteriormente (número de operación repetido)'); }
      } catch (err) {
        console.log('[CloudAPI Payment] Tabla used_payment_operations no disponible:', err.message);
      }
    }

    if (fallas.length > 0) {
      console.log(`[CloudAPI Payment] Validación falló: ${fallas.join(' | ')}`);
      // Aunque no se pudo confirmar la venta sola, guardamos lo que la
      // IA sí logró leer de la captura (monto, número de operación) —
      // así el panel de "Registrar venta manual" en Chat en Vivo se
      // pre-llena solo, y el agente no tiene que volver a leer la
      // captura y escribir todo a mano.
      await supabase.from('conversations').update({
        suggested_sale_amount: monto || null,
        suggested_operation_code: analysisResult.numero_operacion || null
      }).eq('id', conversation.id);
      await marcarEstadoPago(conversation.id, reusado ? 'rejected' : 'review', fallas.join('; ').slice(0, 500));
      if (paidPathInfo.node?.data?.respondIfNoMatch !== false) {
        const contexto = `El cliente envió un comprobante de pago, pero la validación falló por: ${fallas.join('; ')}. Explícale amablemente por qué no se pudo validar y qué debe hacer.`;
        await respondWithAI(userId, connection, to, contexto, conversation.id, paidPathInfo.node?.data?.ai_config_id, paidPathInfo.node?.data?.context);
      }
      return;
    }

    await sendWhatsAppMessage(phoneNumberId, accessToken, to, msgConfirmacion, conversation.id);

    if (path.reuso === true && analysisResult.numero_operacion && !reusado) {
      try {
        await supabase.from('used_payment_operations').insert({ user_id: userId, numero_operacion: analysisResult.numero_operacion, conversation_id: conversation.id });
      } catch (err) {
        console.log('[CloudAPI Payment] No se pudo registrar número de operación:', err.message);
      }
    }

    const matchedHandle = `path-${selected.index}`;
    let matchedEdge = (paidPathInfo.flow.edges || []).find(e => e.source === paidPathInfo.node.id && e.sourceHandle === matchedHandle);

    if (!matchedEdge && (paidPathInfo.node.data?.paths || []).length === 1) {
      const edgesFromNode = (paidPathInfo.flow.edges || []).filter(e => e.source === paidPathInfo.node.id);
      if (edgesFromNode.length === 1) {
        console.log(`[CloudAPI Payment] Usando respaldo: nodo con un solo camino, edge sin sourceHandle etiquetado`);
        matchedEdge = edgesFromNode[0];
      }
    }

    await supabase.from('conversations').update({
      is_sale: true, sale_amount: monto, sale_at: new Date().toISOString(),
      current_node_id: null, current_flow_id: null,
      sale_method: conversation.pending_payment_method || null,
      operation_code: analysisResult.numero_operacion || null,
      sale_closed_by: 'ia',
      payment_status: 'approved', payment_reason: null, payment_status_at: new Date().toISOString()
    }).eq('id', conversation.id);

    sendPurchaseEventToMeta(userId, conversation, monto).catch(() => {});
    try { require('../routes/push').avisarVenta(userId, conversation.id); } catch (_) {}

    try { await cancelFollowups(conversation.id); } catch (e) { console.error('[CloudAPI Payment] Error cancelando seguimientos:', e.message); }

    if (matchedEdge) {
      await executeFlow(paidPathInfo.flow.id, contactPhone, '', connection, conversation.id, matchedEdge.target);
    }
    return;
  }

  // ── Camino legado (sin flujo pausado) ──
  if (monto === null || monto === undefined) {
    await sendWhatsAppMessage(phoneNumberId, accessToken, to, msgConfirmacion, conversation.id);
    return;
  }

  const titularEsperadoLegado = (paymentConfig?.titular || '').toLowerCase().trim();
  if (titularEsperadoLegado) {
    const titularDetectado = (analysisResult.titular_destino || '').toLowerCase().trim();
    if (titularDetectado && !titularDetectado.includes(titularEsperadoLegado) && !titularEsperadoLegado.includes(titularDetectado)) {
      await marcarEstadoPago(conversation.id, 'rejected', 'El comprobante está dirigido a otro titular');
      await sendWhatsAppMessage(phoneNumberId, accessToken, to, 'Disculpa, el comprobante no está dirigido a nuestra cuenta. Por favor verifica el destinatario e intenta de nuevo.', conversation.id);
      return;
    }
  }

  await sendWhatsAppMessage(phoneNumberId, accessToken, to, msgConfirmacion, conversation.id);

  const { data: rules } = await supabase.from('payment_rules').select('*').eq('user_id', userId).eq('is_active', true);
  const matchedRule = await findMatchingPaymentRule(rules, monto, conversation.id);
  if (!matchedRule) return;

  await sendWhatsAppMessage(phoneNumberId, accessToken, to, matchedRule.access_message, conversation.id);
  await supabase.from('conversations').update({
    is_sale: true, sale_amount: monto, sale_at: new Date().toISOString(), flow_active: false,
    sale_method: conversation.pending_payment_method || null,
    operation_code: analysisResult.numero_operacion || null,
    sale_closed_by: 'ia',
    payment_status: 'approved', payment_reason: null, payment_status_at: new Date().toISOString()
  }).eq('id', conversation.id);
  sendPurchaseEventToMeta(userId, conversation, monto).catch(() => {});
  try { require('../routes/push').avisarVenta(userId, conversation.id); } catch (_) {}
  try { await cancelFollowups(conversation.id); } catch (e) { console.error('[CloudAPI Payment] Error cancelando seguimientos:', e.message); }
}

async function findMatchingPaymentRule(rules, monto, conversationId) {
  const candidates = (rules || []).filter(r => Math.abs(Number(r.amount) - Number(monto)) < 0.5);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const { data: history } = await supabase.from('messages').select('content').eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(20);
  const recentText = (history || []).map(m => m.content || '').join(' ').toLowerCase();

  for (const rule of candidates) {
    if (rule.context_keyword && recentText.includes(rule.context_keyword.toLowerCase())) return rule;
  }
  return candidates[0];
}

// ════════════════════════════════════════════════════════════
// RESOLVER CAMINO DE TEXTO DE UN NODO "AGENTE IA"
// ════════════════════════════════════════════════════════════
async function resolveAIPath(flow, pausedNode, paths, userResponse, connection, contactPhone, conversationId) {
  const pausedNodeId = pausedNode.id;
  const normalizedResponse = userResponse.toLowerCase().replace(/[^a-z0-9áéíóúñ ]/g, '').trim();

  // Un camino tipo "Pago" solo puede cumplirse con una imagen de
  // comprobante, nunca con texto — se excluye de este matching.
  const textPaths = paths
    .map((p, originalIndex) => ({ ...p, originalIndex }))
    .filter(p => p.type !== 'Pago');

  let matched = textPaths.find(p => {
    const label = (p.label || '').toLowerCase().replace(/[^a-z0-9áéíóúñ ]/g, '').trim();
    return label && (normalizedResponse.includes(label) || label.includes(normalizedResponse));
  });

  if (!matched && textPaths.length > 0) {
    const idx = await classifyResponseWithAI(userResponse, textPaths, pausedNode.data?.ai_config_id);
    if (idx !== -1) matched = textPaths[idx];
  }

  if (!matched) {
    if (pausedNode.data?.respondIfNoMatch !== false) {
      await respondWithAI(connection.user_id, connection, contactPhone, userResponse, conversationId, pausedNode.data?.ai_config_id, pausedNode.data?.context);
    }
    return true;
  }

  const matchedIndex = matched.originalIndex;
  const matchedHandle = `path-${matchedIndex}`;
  let matchedEdge = (flow.edges || []).find(e => e.source === pausedNodeId && e.sourceHandle === matchedHandle);

  if (!matchedEdge && textPaths.length === 1) {
    const edgesFromNode = (flow.edges || []).filter(e => e.source === pausedNodeId);
    if (edgesFromNode.length === 1) {
      console.log(`[Flow] Usando respaldo: nodo con un solo camino, edge sin sourceHandle etiquetado`);
      matchedEdge = edgesFromNode[0];
    }
  }

  if (!matchedEdge) {
    console.log(`[Flow] ⚠️ Camino "${matchedHandle}" (${matched.label}) no tiene edge conectado en el editor — revisa esa conexión en el flujo. Respondiendo con IA para no dejar al cliente sin respuesta.`);
    await respondWithAI(connection.user_id, connection, contactPhone, userResponse, conversationId, pausedNode.data?.ai_config_id, pausedNode.data?.context);
    return true;
  }

  await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null }).eq('id', conversationId);
  try { await cancelFollowups(conversationId); } catch (e) { console.error('[Flow] Error cancelando seguimientos:', e.message); }
  await executeFlow(flow.id, contactPhone, userResponse, connection, conversationId, matchedEdge.target);
  return true;
}

// ════════════════════════════════════════════════════════════
// CONTINUAR FLUJO PAUSADO (botón / texto libre / camino IA)
// ════════════════════════════════════════════════════════════
async function continueFlowFromButton(flowId, pausedNodeId, userResponse, connection, contactPhone, conversationId) {
  const { data: flow } = await supabase.from('flows').select('id, nodes, edges').eq('id', flowId).single();
  if (!flow) return false;

  const nodeMap = {};
  flow.nodes.forEach(n => { nodeMap[n.id] = n; });
  const pausedNode = nodeMap[pausedNodeId];
  if (!pausedNode) return false;

  // Intervalo en curso, buffer, guardar respuesta, reacción y cita
  const pre = await bloques.alReanudar(pausedNode, { userId: connection.user_id, conversationId, contactPhone, userMessage: userResponse },
    canalOficial(connection.phone_number_id, connection.access_token, contactPhone, conversationId));
  if (pre.ignorar) return true;
  userResponse = pre.texto;

  if (pausedNode.type === 'ai' || pausedNode.type === 'ai_agent') {
    const paths = pausedNode.data?.paths || [];
    if (paths.length > 0) {
      return await resolveAIPath(flow, pausedNode, paths, userResponse, connection, contactPhone, conversationId);
    }
  }

  // Menú, Template, Carrusel y Esperar respuesta eligen su salida
  // según lo que escribió el cliente.
  const salida = bloques.salidaAlReanudar(pausedNode, userResponse);
  if (salida) {
    const destino = bloques.siguientePorSalida(flow, pausedNodeId, salida);
    if (!destino) {
      console.log(`[Flow] La salida "${salida}" de ${pausedNode.type} no está conectada en el editor`);
      return false;
    }
    await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null }).eq('id', conversationId);
    try { await cancelFollowups(conversationId); } catch (e) { console.error('[Flow] Error cancelando seguimientos:', e.message); }
    await executeFlow(flowId, contactPhone, userResponse, connection, conversationId, destino);
    return true;
  }
  if (pausedNode.type === 'menu') {
    console.log('[Flow] El cliente respondió algo que no es una opción del menú');
    return false;
  }

  if (pausedNode.type !== 'buttons' && pausedNode.type !== 'api_message' && pausedNode.type !== 'api') {
    const nextEdges = (flow.edges || []).filter(e => e.source === pausedNodeId);
    const nextEdge = nextEdges.find(e => !e.sourceHandle || e.sourceHandle === 'default') || nextEdges[0];
    if (!nextEdge) return false;

    await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null }).eq('id', conversationId);
    try { await cancelFollowups(conversationId); } catch (e) { console.error('[Flow] Error cancelando seguimientos:', e.message); }
    await executeFlow(flowId, contactPhone, userResponse, connection, conversationId, nextEdge.target);
    return true;
  }

  const buttons = pausedNode.data?.buttons || [];
  const normalizedResponse = userResponse.toLowerCase().trim();

  let matchedIndex = -1;
  const numMatch = normalizedResponse.match(/^(\d+)/);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10) - 1;
    if (num >= 0 && num < buttons.length) matchedIndex = num;
  }
  if (matchedIndex === -1) {
    matchedIndex = buttons.findIndex(b => {
      const label = String(b).toLowerCase().replace(/[^a-z0-9áéíóúñ ]/g, '').trim();
      const resp = normalizedResponse.replace(/[^a-z0-9áéíóúñ ]/g, '').trim();
      return label && (resp.includes(label) || label.includes(resp));
    });
  }

  if (matchedIndex === -1) return false;

  const matchedHandle = `btn_${matchedIndex}`;
  let matchedEdge = (flow.edges || []).find(e => e.source === pausedNodeId && e.sourceHandle === matchedHandle);

  // Los nodos "Mensajes API" (type 'api') no tienen una conexión por
  // cada botón — tienen UNA sola salida llamada "api-out" que va
  // siempre al mismo siguiente nodo (normalmente un Agente IA).
  if (!matchedEdge && pausedNode.type === 'api') {
    const apiOutEdge = (flow.edges || []).find(e => e.source === pausedNodeId && e.sourceHandle === 'api-out');
    if (apiOutEdge) {
      const nextNode = nodeMap[apiOutEdge.target];

      // Si ese siguiente nodo es un Agente IA con "caminos" (paths) que
      // tienen el MISMO nombre que el botón que el cliente presionó
      // (ej. botón "Yape" → camino "Yape"), saltamos DIRECTO a ese
      // camino sin pasarlo por la IA — es 100% seguro y determinístico,
      // porque ya sabemos con certeza qué botón presionó el cliente.
      // Esto evita que la IA "adivine" mal o responda sin contexto.
      if (nextNode && (nextNode.type === 'ai' || nextNode.type === 'ai_agent')) {
        const paths = nextNode.data?.paths || [];
        const clickedLabel = String(buttons[matchedIndex] || '').toLowerCase().replace(/[^a-z0-9áéíóúñ]/g, '').trim();
        const pathIndex = paths.findIndex(p => String(p.label || '').toLowerCase().replace(/[^a-z0-9áéíóúñ]/g, '').trim() === clickedLabel);

        if (pathIndex !== -1) {
          const directEdge = (flow.edges || []).find(e => e.source === nextNode.id && e.sourceHandle === `path-${pathIndex}`);
          if (directEdge) {
            console.log(`[Flow] Salto directo: botón "${buttons[matchedIndex]}" → camino "${paths[pathIndex].label}" (sin pasar por la IA)`);
            await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null, pending_payment_method: paths[pathIndex].label || null }).eq('id', conversationId);
            await marcarEstadoPago(conversationId, 'pending', 'Esperando comprobante (' + (paths[pathIndex].label || 'método de pago') + ')');
            try { await cancelFollowups(conversationId); } catch (e) { console.error('[Flow] Error cancelando seguimientos:', e.message); }
            await executeFlow(flowId, contactPhone, userResponse, connection, conversationId, directEdge.target);
            return true;
          }
        }
      }
      matchedEdge = apiOutEdge;
    }
  }

  if (!matchedEdge && buttons.length === 1) {
    const edgesFromNode = (flow.edges || []).filter(e => e.source === pausedNodeId);
    if (edgesFromNode.length === 1) {
      console.log(`[Flow] Usando respaldo: nodo con un solo botón, edge sin sourceHandle etiquetado`);
      matchedEdge = edgesFromNode[0];
    }
  }
  if (!matchedEdge) {
    console.log(`[Flow] ⚠️ Botón "${buttons[matchedIndex]}" no tiene edge conectado en el editor — revisa esa conexión en el flujo. Respondiendo con IA para no dejar al cliente sin respuesta.`);
    await respondWithAI(connection.user_id, connection, contactPhone, userResponse, conversationId, pausedNode.data?.ai_config_id, pausedNode.data?.context);
    return true;
  }

  await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null }).eq('id', conversationId);
  try { await cancelFollowups(conversationId); } catch (e) { console.error('[Flow] Error cancelando seguimientos:', e.message); }
  await executeFlow(flowId, contactPhone, userResponse, connection, conversationId, matchedEdge.target);
  return true;
}

// ════════════════════════════════════════════════════════════
// REVISAR SI OTRO TRIGGER APLICA ("Activar otros flujos")
// ════════════════════════════════════════════════════════════
async function checkOtherFlowTrigger(userId, connectionId, contactPhone, userMessage) {
  const normalizedMsg = (userMessage || '').toLowerCase().trim();
  if (!normalizedMsg) return null;

  const { data: triggers } = await supabase.from('triggers').select('*').eq('user_id', userId).eq('connection_id', connectionId).eq('is_active', true);

  return await disparadores.buscarDisparador(triggers, userMessage, contactPhone);
}

// ── Cancelar seguimientos pendientes ──────────────────────────
async function cancelFollowups(conversationId) {
  try {
    await supabase.from('scheduled_followups').update({ status: 'cancelled' }).eq('conversation_id', conversationId).eq('status', 'pending');
  } catch (err) {
    console.error('[FlowEngine] Error cancelando seguimientos:', err.message);
  }
}

// ── Guardar mensaje en DB ──────────────────────────────────────
async function saveMessage(conversationId, content, direction, msgType = 'text', mediaUrl = null) {
  if (!conversationId || !content) return;
  if (direction === 'inbound' && content.includes('#')) require('./seguimiento').alEntrarMensaje(conversationId, content).catch(() => {});
  await supabase.from('messages').insert({
    conversation_id: conversationId,
    content,
    direction,
    msg_type: msgType,
    media_url: mediaUrl,
    created_at: new Date().toISOString()
  });

  const updateData = {
    last_message: content.slice(0, 100),
    last_message_at: new Date().toISOString(),
    last_message_direction: direction,
    ...(direction === 'outbound' ? { bot_ever_responded: true } : {}),
    ...(direction === 'inbound' ? { unread_count: 1 } : {})
  };

  // "ever_replied" es permanente — una vez que el cliente respondió de
  // verdad (después de que el bot ya le había escrito antes), se queda
  // en true para siempre, aunque un seguimiento posterior no se conteste.
  if (direction === 'inbound') {
    const { data: convActual } = await supabase
      .from('conversations')
      .select('bot_ever_responded')
      .eq('id', conversationId)
      .single();
    if (convActual?.bot_ever_responded) {
      updateData.ever_replied = true;
    }
  }

  await supabase.from('conversations').update(updateData).eq('id', conversationId);
}

// ════════════════════════════════════════════════════════════
// TRADUCIR UN FLUJO COMPLETO (Inglés / Portugués / Español)
// ════════════════════════════════════════════════════════════
const NOMBRES_IDIOMA = { en: 'inglés', pt: 'portugués', es: 'español' };

async function translateFlow(userId, flowId, targetLanguage) {
  if (!NOMBRES_IDIOMA[targetLanguage]) throw Object.assign(new Error('Idioma no soportado. Usa en, pt o es.'), { status: 400 });

  const { data: flow, error: flowError } = await supabase
    .from('flows').select('*').eq('id', flowId).eq('user_id', userId).single();
  if (flowError || !flow) throw Object.assign(new Error('Flujo no encontrado.'), { status: 404 });

  // 1. Recolectar todos los textos traducibles del flujo, cada uno
  // con una "ruta" única para poder ponerlos de vuelta en su lugar
  // después de traducirlos.
  const textos = {};
  (flow.nodes || []).forEach((node, ni) => {
    if (node.type === 'content' && Array.isArray(node.data?.items)) {
      node.data.items.forEach((item, ii) => {
        if (item.type === 'text' && item.text) textos[`n${ni}.item${ii}`] = item.text;
      });
    }
    if (node.type === 'api') {
      if (node.data?.body) textos[`n${ni}.body`] = node.data.body;
      (node.data?.buttons || []).forEach((b, bi) => { textos[`n${ni}.btn${bi}`] = b; });
    }
    if ((node.type === 'ai' || node.type === 'ai_agent') && node.data?.context) {
      textos[`n${ni}.context`] = node.data.context;
      (node.data?.paths || []).forEach((p, pi) => { if (p.label) textos[`n${ni}.path${pi}`] = p.label; });
    }
    if (node.type === 'followup' && node.data?.contenido) {
      (node.data.contenido.items || []).forEach((item, ii) => {
        if (item.type === 'text' && item.text) textos[`n${ni}.followup${ii}`] = item.text;
      });
    }
  });

  if (Object.keys(textos).length === 0) throw Object.assign(new Error('Este flujo no tiene ningún texto para traducir.'), { status: 400 });

  // 2. Traducir todo junto, en una sola llamada a la IA.
  const { data: aiConfigGuardada } = await supabase.from('ai_config').select('*').eq('user_id', userId).eq('is_active', true).single();
  const aiConfig = aiConfigGuardada || configIAPorDefecto();
  if (!aiConfig) throw Object.assign(new Error('No tienes ninguna IA configurada (ChatGPT/Claude) para poder traducir.'), { status: 400 });

  const provider = aiConfig.provider || 'openai';
  const apiKey = resolveApiKey(aiConfig, provider);
  const model = aiConfig.model || null;

  const prompt = `Traduce cada valor de este objeto JSON al ${NOMBRES_IDIOMA[targetLanguage]}. Reglas:
- Mantén las mismas claves (keys) exactas, solo traduce los valores (values).
- Mantén EXACTAMENTE igual, sin traducir: números de teléfono, montos de dinero, nombres propios de personas o negocios, y emojis.
- Conserva el tono y formato original (mayúsculas, saltos de línea, emojis en el mismo lugar).
- Responde ÚNICAMENTE con el JSON traducido, sin explicaciones, sin markdown, sin \`\`\`.

${JSON.stringify(textos, null, 2)}`;

  const respuesta = await callAIProvider(provider, apiKey, model, 'Eres un traductor profesional preciso.', [{ role: 'user', content: prompt }], 4000);

  let traducciones;
  try {
    traducciones = JSON.parse(respuesta.replace(/```json\n?|```/g, '').trim());
  } catch (e) {
    throw Object.assign(new Error('La IA no devolvió una traducción válida. Inténtalo de nuevo.'), { status: 502 });
  }

  // 3. Reconstruir el flujo con los textos ya traducidos.
  const nodosTraducidos = (flow.nodes || []).map((node, ni) => {
    const nuevo = JSON.parse(JSON.stringify(node));
    if (node.type === 'content' && Array.isArray(node.data?.items)) {
      nuevo.data.items = node.data.items.map((item, ii) =>
        item.type === 'text' ? { ...item, text: traducciones[`n${ni}.item${ii}`] || item.text } : item
      );
    }
    if (node.type === 'api') {
      if (node.data?.body) nuevo.data.body = traducciones[`n${ni}.body`] || node.data.body;
      if (Array.isArray(node.data?.buttons)) {
        nuevo.data.buttons = node.data.buttons.map((b, bi) => traducciones[`n${ni}.btn${bi}`] || b);
      }
    }
    if ((node.type === 'ai' || node.type === 'ai_agent') && node.data?.context) {
      nuevo.data.context = traducciones[`n${ni}.context`] || node.data.context;
      if (Array.isArray(node.data?.paths)) {
        nuevo.data.paths = node.data.paths.map((p, pi) => p.label ? { ...p, label: traducciones[`n${ni}.path${pi}`] || p.label } : p);
      }
    }
    if (node.type === 'followup' && node.data?.contenido?.items) {
      nuevo.data.contenido = {
        ...node.data.contenido,
        items: node.data.contenido.items.map((item, ii) =>
          item.type === 'text' ? { ...item, text: traducciones[`n${ni}.followup${ii}`] || item.text } : item
        )
      };
    }
    return nuevo;
  });

  // 4. Guardar como un flujo NUEVO (no se toca el original).
  const sufijo = { en: '(English)', pt: '(Português)', es: '(Español)' }[targetLanguage];
  const { data: nuevoFlow, error: saveError } = await supabase
    .from('flows')
    .insert({
      user_id: userId,
      name: `${flow.name} ${sufijo}`,
      nodes: nodosTraducidos,
      edges: flow.edges,
      is_active: false
    })
    .select().single();
  if (saveError) throw saveError;

  return nuevoFlow;
}

module.exports = {
  configIAPorDefecto, usaClavePlataforma, callAIProvider, resolveApiKey, iaPlataformaPermitida,
  aplicarVariablesGlobales,
  executeFlow,
  saveMessage,
  sendWhatsAppMessage,
  sendWhatsAppImage,
  sendWhatsAppVideo,
  sendWhatsAppAudio,
  sendWhatsAppDocument,
  cancelFollowups,
  isCountryBlocked,
  checkOtherFlowTrigger,
  continueFlowFromButton,
  processIncomingImageCloud,
  processIncomingMediaCloud,
  respondWithAI,
  showTypingCloud,
  sendFollowupContentCloud,
  sendPurchaseEventToMeta,
  translateFlow
};
