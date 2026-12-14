const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const supabase = require('../models/supabase');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const crypto = require('crypto');
const plans = require('../services/plans');
const flujosEstandar = require('./flujosEstandar');
const bloques = require('./bloquesFlujo');
const followupGuard = require('../services/followupGuard');
const path = require('path');
const fs = require('fs');
const { cancelFollowups, sendFollowupContentCloud, sendPurchaseEventToMeta, aplicarVariablesGlobales } = require('../services/flowEngine');

const activeSessions = {};
const connectingLocks = {};

// ════════════════════════════════════════════════════════════
// COLA DE PROCESAMIENTO POR CONTACTO
// Evita que dos mensajes del mismo cliente (llegados casi al mismo
// tiempo) se procesen en paralelo, lo cual puede mezclar mensajes
// de un flujo en ejecución con una respuesta de IA de otro mensaje,
// haciendo que parezca que "el bot mandó algo de la nada".
// Cada contacto tiene su propia fila; contactos distintos sí se
// siguen procesando en paralelo entre sí (no hay cuello de botella).
// ════════════════════════════════════════════════════════════
const contactProcessingQueues = {};

function enqueueForContact(queueKey, taskFn) {
  const previous = contactProcessingQueues[queueKey] || Promise.resolve();
  const next = previous
    .catch(() => {}) // un error previo no debe trabar la cola para siempre
    .then(() => taskFn());
  contactProcessingQueues[queueKey] = next;
  return next;
}

// ════════════════════════════════════════════════════════════
// NUEVO: verifica si esta conversación ya activó algún flujo
// alguna vez (dijo una palabra activadora en el pasado).
// Solo si esto es TRUE se permite usar la IA de dudas como
// fallback. Si es FALSE, el bot debe quedarse en silencio.
// ════════════════════════════════════════════════════════════
async function hasActivatedFlowBaileys(conversationId) {
  const { count } = await supabase
    .from('trigger_executions')
    .select('*', { count: 'exact', head: true })
    .eq('conversation_id', conversationId);

  return (count || 0) > 0;
}

function getSessionPath(connectionId) {
  const dir = path.join('/tmp', 'baileys_sessions', connectionId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, Math.min(ms, 30000)));
}

// ── Guardar mensaje ──────────────────────────────────────────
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

function marcarSolicitudDePagoSiAplica(conversationId, textoCompleto) {
  if (!pareceSolicitudDePago(textoCompleto)) return;
  // No pisa la fecha si ya se había marcado antes (queremos el primer
  // momento en que se le pidió el pago, no el último).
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

// ── Anti-Baneo: si el item tiene variaciones generadas por IA
// guardadas (item.antiBaneo === true y item.variaciones: [...]),
// elige una al azar en vez de mandar siempre el texto original —
// así no se manda el mismo mensaje idéntico a todo el mundo, uno de
// los patrones que WhatsApp usa para detectar bots.
function elegirTextoConVariacion(item, textoOriginal) {
  if (!item?.antiBaneo || !Array.isArray(item.variaciones) || item.variaciones.length === 0) {
    return textoOriginal;
  }
  const opciones = [textoOriginal, ...item.variaciones];
  return opciones[Math.floor(Math.random() * opciones.length)];
}

async function saveMsg(conversationId, content, direction, msgType = 'text', mediaUrl = null) {
  if (!conversationId || !content) return;
  if (direction === 'inbound' && String(content).includes('#')) require('./seguimiento').alEntrarMensaje(conversationId, content).catch(() => {});
  try {
    const { data: filaGuardada } = await supabase.from('messages').insert({
      conversation_id: conversationId,
      content,
      direction,
      msg_type: msgType,
      media_url: mediaUrl,
      created_at: new Date().toISOString()
    }).select('id').single();
    var idGuardado = filaGuardada && filaGuardada.id;
    // Guardamos también quién mandó el último mensaje (cliente o
    // negocio/bot) — esto es lo que usa el filtro "Respondieron" /
    // "Sin Respuesta" del Chat en Vivo.
    const updateData = {
      last_message: content.slice(0, 100),
      last_message_at: new Date().toISOString(),
      last_message_direction: direction
    };
    if (direction === 'outbound') updateData.bot_ever_responded = true;

    // "ever_replied" es distinto de "last_message_direction" — una vez
    // que el cliente respondió de VERDAD (después de que el bot ya le
    // había escrito antes), esto se queda en true PARA SIEMPRE, aunque
    // más adelante se le mande un seguimiento y no conteste. Así
    // "Respondieron" no se le "resetea" a un cliente que ya demostró
    // interés real, solo porque el bot le volvió a escribir.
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
    return idGuardado;
  } catch (e) {
    console.error('[Baileys] Error guardando mensaje:', e.message);
  }
}

// ── Foto de perfil real del cliente (solo disponible por QR — la API
// oficial de Meta no permite acceder a la foto de perfil por política
// de privacidad). Se intenta traer una sola vez por conversación y se
// guarda en Supabase; si el cliente no tiene foto o la tiene privada,
// sock.profilePictureUrl devuelve null y simplemente no se guarda nada
// (el frontend debe mostrar su ícono por defecto en ese caso). No es
// bloqueante — se dispara en paralelo, sin detener el procesamiento
// del mensaje si tarda o falla.
//
// IMPORTANTE: el link que devuelve sock.profilePictureUrl() es un
// dominio de WhatsApp (pps.whatsapp.net) que RECHAZA con 403 cualquier
// carga directa desde un navegador — solo responde a clientes con la
// sesión autenticada de WhatsApp, como esta librería. Por eso hay que
// descargar la imagen acá (con acceso real) y volver a subirla a
// nuestro propio Storage, para que el navegador cargue una URL
// nuestra sin bloqueos.
function updateProfilePicIfMissing(sock, jid, conversationId, currentUrl) {
  if (currentUrl) return; // ya la tenemos, no hace falta pedirla de nuevo
  sock.profilePictureUrl(jid, 'image')
    .then(async (whatsappUrl) => {
      if (!whatsappUrl) return;
      try {
        const response = await axios.get(whatsappUrl, { responseType: 'arraybuffer', timeout: 15000 });
        const buffer = Buffer.from(response.data);
        const fileName = `profile-pics/${conversationId}-${Date.now()}.jpg`;

        const { error: uploadError } = await supabase.storage
          .from('media')
          .upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });
        if (uploadError) throw uploadError;

        const { data: urlData } = supabase.storage.from('media').getPublicUrl(fileName);

        await supabase.from('conversations').update({ profile_pic_url: urlData.publicUrl }).eq('id', conversationId);
      } catch (e) {
        // Si falla la descarga/subida, no es crítico — simplemente no
        // queda foto guardada esta vez, se puede volver a intentar en
        // el próximo mensaje de este contacto.
      }
    })
    .catch(() => {
      // Sin foto de perfil, o el cliente tiene la privacidad restringida
      // a "Nadie" — no es un error real, simplemente no hay nada que guardar.
    });
}

// ── Enviar texto ─────────────────────────────────────────────
// ── Mostrar "escribiendo..." antes de enviar (efecto natural) ──
async function showTyping(sock, jid, textLength = 0) {
  try {
    await sock.sendPresenceUpdate('composing', jid);
    const delay = Math.min(300 + textLength * 8, 1800);
    await sleep(delay);
  } catch (e) {
    // No es crítico si falla — se ignora, el mensaje se manda igual.
  }
}

// ── Mostrar "grabando audio..." antes de enviar una nota de voz
// (solo QR — WhatsApp Cloud API no tiene este estado, solo "escribiendo") ──
async function showRecording(sock, jid) {
  try {
    await sock.sendPresenceUpdate('recording', jid);
    await sleep(1200);
  } catch (e) {
    // No es crítico si falla.
  }
}

// ── Enviar texto SIN guardar en DB (para cuando quien llama ya
// se encarga de guardar el mensaje, ej. el envío manual) ──────
async function sendRawTextBaileys(sock, jid, text) {
  if (!text || !text.trim()) return;
  await showTyping(sock, jid, text.length);
  await sock.sendMessage(jid, { text });
}

/** "Enviar como respuesta al mensaje del lead" por QR. */
async function citaPendienteQR(conversationId, jid) {
  if (!conversationId) return null;
  try {
    const { data } = await supabase.from('conversations').select('flow_vars, last_in_wa_id').eq('id', conversationId).maybeSingle();
    const n = Number(data?.flow_vars?.__citar) || 0;
    if (n <= 0 || !data.last_in_wa_id) return null;
    await supabase.from('conversations').update({ flow_vars: { ...data.flow_vars, __citar: n - 1 } }).eq('id', conversationId);
    const { data: m } = await supabase.from('messages').select('content').eq('conversation_id', conversationId).eq('direction', 'inbound').order('created_at', { ascending: false }).limit(1);
    return { key: { remoteJid: jid, id: data.last_in_wa_id, fromMe: false }, message: { conversation: (m && m[0] && m[0].content) || '' } };
  } catch { return null; }
}

async function sendText(sock, jid, text, conversationId) {
  if (!text || !text.trim()) return;
  try {
    await showTyping(sock, jid, text.length);
    const cita = await citaPendienteQR(conversationId, jid);
    await sock.sendMessage(jid, { text }, cita ? { quoted: cita } : undefined);
    await saveMsg(conversationId, text, 'outbound', 'text');
    console.log(`[Baileys] ✓ Texto: ${text.slice(0, 60)}`);
  } catch (e) {
    console.error('[Baileys] Error enviando texto:', e.message);
  }
}

// ── Lo que bloquesFlujo.js necesita para hablar por QR ───────
// Por QR no hay listas ni botones nativos de WhatsApp, así que las
// opciones se mandan numeradas y el cliente responde con el número.
function canalQR(sock, jid, conversationId) {
  const vars = t => aplicarVariablesGlobales(conversationId, t);
  return {
    nombre: 'qr',
    texto: async t => sendText(sock, jid, await vars(t), conversationId),
    imagen: async (u, c) => sendImage(sock, jid, u, await vars(c || ''), conversationId),
    video: async (u, c) => sendVideoMsg(sock, jid, u, await vars(c || ''), conversationId),
    audio: u => sendAudioMsg(sock, jid, u, conversationId),
    documento: (u, n) => sendDocumentMsg(sock, jid, u, n || '', conversationId),
    botones: async (body, btns, o = {}) => {
      if (o.header && o.header.type === 'image' && o.header.url) {
        await sendImage(sock, jid, o.header.url, '', conversationId);
        await sleep(800);
      }
      const texto = (await vars(body || '')) + '\n\n' + btns.map((b, i) => `${i + 1}. ${b}`).join('\n') + (o.footer ? '\n\n' + o.footer : '');
      await sendText(sock, jid, texto, conversationId);
    },
    lista: null,
    plantilla: null,
    variables: vars,
    reaccionar: async emoji => {
      const { data } = await supabase.from('conversations').select('last_in_wa_id').eq('id', conversationId).maybeSingle();
      if (!data?.last_in_wa_id) return;
      await sock.sendMessage(jid, { react: { text: emoji, key: { remoteJid: jid, id: data.last_in_wa_id, fromMe: false } } });
    }
  };
}

// ── Enviar imagen ────────────────────────────────────────────
async function sendImage(sock, jid, url, caption, conversationId) {
  if (!url || url.startsWith('data:')) return;
  try {
    await showTyping(sock, jid, 200);
    await sock.sendMessage(jid, { image: { url }, caption: caption || '' });
    await saveMsg(conversationId, caption || '[Imagen]', 'outbound', 'image', url);
    console.log(`[Baileys] ✓ Imagen enviada`);
  } catch (e) {
    console.error('[Baileys] Error enviando imagen:', e.message);
    if (caption) await sendText(sock, jid, caption, conversationId);
  }
}

// ── Enviar video ─────────────────────────────────────────────
async function sendVideoMsg(sock, jid, url, caption, conversationId) {
  if (!url || url.startsWith('data:')) return;
  try {
    await showTyping(sock, jid, 200);
    await sock.sendMessage(jid, { video: { url }, caption: caption || '' });
    await saveMsg(conversationId, caption || '[Video]', 'outbound', 'video', url);
    console.log(`[Baileys] ✓ Video enviado`);
  } catch (e) {
    console.error('[Baileys] Error enviando video:', e.message);
  }
}

// ── Enviar audio ─────────────────────────────────────────────
async function sendAudioMsg(sock, jid, url, conversationId, asVoiceNote = false) {
  if (!url || url.startsWith('data:')) return;
  try {
    await showRecording(sock, jid);
    const esOgg = /\.ogg(\?|$)/i.test(url);
    await sock.sendMessage(jid, { audio: { url }, mimetype: esOgg ? 'audio/ogg; codecs=opus' : 'audio/mp4', ptt: !!asVoiceNote || esOgg });
    await saveMsg(conversationId, '[Audio]', 'outbound', 'audio', url);
    console.log(`[Baileys] ✓ Audio enviado`);
  } catch (e) {
    console.error('[Baileys] Error enviando audio:', e.message);
  }
}

// ── Enviar documento (PDF y otros archivos) ────────────────────
async function sendDocumentMsg(sock, jid, url, fileName, conversationId) {
  if (!url || url.startsWith('data:')) return;
  try {
    const nombre = fileName || url.split('/').pop().split('?')[0] || 'documento.pdf';
    const ext = (nombre.split('.').pop() || 'pdf').toLowerCase();
    const mimeMap = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      zip: 'application/zip'
    };
    const mimetype = mimeMap[ext] || 'application/octet-stream';
    await showTyping(sock, jid, 200);
    await sock.sendMessage(jid, { document: { url }, mimetype, fileName: nombre });
    await saveMsg(conversationId, `[Documento: ${nombre}]`, 'outbound', 'document', url);
    console.log(`[Baileys] ✓ Documento enviado: ${nombre}`);
  } catch (e) {
    console.error('[Baileys] Error enviando documento:', e.message);
  }
}

// ════════════════════════════════════════════════════════════
// RESPONDER CON IA
// ════════════════════════════════════════════════════════════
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
  // Si quedó una etiqueta <think> abierta sin cerrar (la respuesta se
  // cortó a mitad del razonamiento, sin llegar a la respuesta real),
  // se quita todo desde ahí — mejor vacío que mandar pensamiento crudo.
  if (/<think>/i.test(limpio)) {
    limpio = limpio.replace(/<think>[\s\S]*$/gi, '').trim();
  }
  return limpio;
}

// ════════════════════════════════════════════════════════════
// CALLAR A CUALQUIER PROVEEDOR DE IA (Groq, OpenAI, o Claude)
// Cada usuario puede elegir cuál usar en "Integraciones" — esta
// función unifica el formato de llamada, ya que Claude usa una
// estructura de API distinta a Groq/OpenAI (que son casi idénticas
// entre sí, compatibles con el formato "OpenAI chat completions").
// ════════════════════════════════════════════════════════════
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

async function callAIProvider(provider, apiKey, model, systemPrompt, conversationMessages, maxTokens = 500) {
  const prov = (provider || 'openai').toLowerCase();

  if (prov === 'claude' || prov === 'anthropic') {
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: normalizarModelo(prov, model) || 'claude-sonnet-4-6',
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: conversationMessages // solo role: 'user'/'assistant', sin 'system'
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
    // Gemini usa un formato de request bien distinto a OpenAI/Groq:
    // "contents" en vez de "messages", roles 'user'/'model' en vez de
    // 'user'/'assistant', y el system prompt va aparte en
    // "systemInstruction", no como un mensaje más.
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

  // Groq y OpenAI comparten el mismo formato ("OpenAI-compatible")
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
    {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      timeout: 15000
    }
  );
  return limpiarRazonamiento(response.data.choices?.[0]?.message?.content || '');
}

async function respondWithAIBaileys(userId, sock, jid, userMessage, conversationId, aiConfigIdOverride = null, nodePrompt = null) {
  console.log(`[Baileys AI] Intentando responder con IA para user: ${userId}`);
  try {
    const { data: convData } = await supabase
      .from('conversations')
      .select('ai_config_id, active_price')
      .eq('id', conversationId)
      .single();

    let aiConfig = null;

    // Prioridad: 1) config del nodo actual, 2) config guardada en la
    // conversación, 3) config marcada como activa por defecto del usuario.
    const preferredConfigId = aiConfigIdOverride || convData?.ai_config_id;

    if (preferredConfigId) {
      const { data: c } = await supabase
        .from('ai_config')
        .select('*')
        .eq('id', preferredConfigId)
        .single();
      if (c) aiConfig = c;
    }

    if (!aiConfig) {
      const { data: c } = await supabase
        .from('ai_config')
        .select('*')
        .eq('user_id', userId)
        .eq('is_active', true)
        .single();
      if (c) aiConfig = c;
    }

    // El "Prompt" escrito dentro del propio nodo Agente IA manda siempre
    // sobre el system_prompt genérico de ai_config, si está presente.
    if (!aiConfig && !nodePrompt) {
      console.log('[Baileys AI] No hay configuración de IA ni prompt de nodo para este usuario');
      return;
    }

    console.log(`[Baileys AI] Usando ${nodePrompt ? 'prompt del nodo' : `config: ${aiConfig?.name || aiConfig?.id}`}`);

    let systemPrompt = nodePrompt || aiConfig?.system_prompt ||
      'Eres un asistente de ventas amable y profesional. Responde en español de forma concisa.';

    if (convData?.active_price) {
      systemPrompt += `\n\n⚠️ PRECIO ACTUALIZADO: El precio actual es S/${convData.active_price}. Usa SIEMPRE este precio.`;
    }

    const { data: history } = await supabase
      .from('messages')
      .select('content, direction')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true })
      .limit(10);

    // El "system" se manda por separado (Claude lo requiere así, y
    // Groq/OpenAI también lo aceptan dentro del mismo array).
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
    const aiResponse = await callAIProvider(provider, apiKey, model, systemPrompt, conversationMessages, 1500);
    console.log(`[Baileys AI] Respuesta: ${aiResponse.slice(0, 80)}`);

    if (!aiResponse || !aiResponse.trim()) {
      // Se quedó sin nada útil después de limpiar el razonamiento —
      // mejor decir algo genérico que quedarse en silencio total,
      // que para el cliente se ve como que el bot lo ignoró.
      console.warn('[Baileys AI] La respuesta quedó vacía después de limpiar el razonamiento — usando mensaje de respaldo');
      await sendText(sock, jid, 'Dame un momento para revisar eso 🙏', conversationId);
      return;
    }

    await sendText(sock, jid, aiResponse, conversationId);

  } catch (err) {
    console.error('[Baileys AI] Error:', err.response?.data || err.message);
  }
}

// ════════════════════════════════════════════════════════════
// MOTOR DE FLUJO PARA BAILEYS
// ════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════
// PROGRAMAR/ENVIAR LOS SEGUIMIENTOS DE UN NODO "Seguimiento"
// (reutilizable: se usa tanto si el nodo va en secuencia normal,
// como si está "adjunto" a un nodo que se pausa — ver más abajo)
// ════════════════════════════════════════════════════════════
async function scheduleSeguimientos(followupNode, sock, jid, contactPhone, conversationId) {
  const seguimientos = followupNode.data?.seguimientos || [];

  // Revisar cuáles etapas de ESTE nodo ya se mandaron antes en esta
  // conversación — si el cliente vuelve a pasar por el mismo punto de
  // pausa (ej. responde algo y el flujo lo trae de vuelta aquí), no
  // hay que reiniciar desde la primera etapa, solo continuar con la
  // siguiente que todavía no se le mandó.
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
      console.log(`[Baileys Flow] Seguimiento "${seg.id}" ya se envió antes en esta conversación — se omite, no se reinicia`);
      continue;
    }

    const minutos = seg.tiempo_minutos || 0;
    const precio = seg.precio || '';
    if (minutos > 0) {
      const sendAt = new Date(Date.now() + minutos * 60 * 1000).toISOString();
      const connIdForSock = Object.keys(activeSessions).find(cid => activeSessions[cid] === sock) || null;
      const { error: insertError } = await supabase.from('scheduled_followups').insert({
        id: uuidv4(),
        conversation_id: conversationId,
        connection_id: connIdForSock,
        contact_phone: contactPhone,
        seg_data: seg,
        vars: { jid },
        status: 'pending',
        send_at: sendAt,
        created_at: new Date().toISOString()
      });
      if (insertError) {
        console.error(`[Baileys Flow] ❌ ERROR guardando seguimiento en la base de datos:`, insertError.message);
      } else {
        console.log(`[Baileys Flow] Seguimiento programado para ${minutos} min (conexión: ${connIdForSock})`);
      }
    } else {
      if (precio) {
        await supabase.from('conversations').update({ active_price: precio }).eq('id', conversationId);
      }
      for (const contenido of seg.contenidos || []) {
        await sendFollowupContent(sock, jid, contenido, conversationId);
      }
    }
  }
}

// ════════════════════════════════════════════════════════════
// BUSCAR Y PROGRAMAR SEGUIMIENTOS "ADJUNTOS" A UN NODO QUE SE PAUSA
// En el editor, el botón "+ Seguimiento" adjunta un nodo Seguimiento
// a un nodo (ej. Agente IA, Botones) mediante un edge especial:
// source = nodo Seguimiento, sourceHandle = 'seguimiento-out',
// target = el nodo al que está adjunto. Esto NO es un paso
// secuencial del flujo — es "si este nodo se queda esperando y el
// cliente no responde, dispara este recordatorio".
// ════════════════════════════════════════════════════════════
async function scheduleAttachedFollowups(flow, nodeId, sock, jid, contactPhone, conversationId) {
  const nodeMap = {};
  (flow.nodes || []).forEach(n => { nodeMap[n.id] = n; });

  const attachedEdges = (flow.edges || []).filter(
    e => e.target === nodeId && e.sourceHandle === 'seguimiento-out'
  );

  if (attachedEdges.length === 0) return;

  // Antes de programar nuevos, cancela cualquier seguimiento pendiente
  // de esta conversación — evita que se acumulen copias duplicadas si
  // el cliente vuelve a pasar por el mismo punto de pausa (ej. si
  // responde algo que lo hace re-elegir el mismo camino otra vez).
  try {
    await cancelFollowups(conversationId);
  } catch (e) {
    console.error('[Baileys Flow] Error cancelando seguimientos previos:', e.message);
  }

  for (const edge of attachedEdges) {
    const followupNode = nodeMap[edge.source];
    if (followupNode && (followupNode.type === 'followup' || followupNode.type === 'delay_followup')) {
      console.log(`[Baileys Flow] Seguimiento adjunto encontrado (${followupNode.id}) para nodo pausado ${nodeId}`);
      await scheduleSeguimientos(followupNode, sock, jid, contactPhone, conversationId);
    }
  }
}

async function executeFlowBaileys(flowId, sock, jid, contactPhone, userMessage, conversationId, startNodeId = null) {
  const { data: flow } = await supabase.from('flows').select('*').eq('id', flowId).single();
  if (!flow?.nodes?.length) {
    console.log('[Baileys Flow] Flujo no encontrado o sin nodos');
    return;
  }

  const nodeMap = {};
  flow.nodes.forEach(n => { nodeMap[n.id] = n; });

  const edgeMap = {};
  (flow.edges || []).forEach(e => {
    if (!edgeMap[e.source]) edgeMap[e.source] = [];
    edgeMap[e.source].push({ target: e.target, handle: e.sourceHandle || 'default' });
  });

  let currentNodeId = startNodeId;
  if (!currentNodeId) {
    const startNode = flow.nodes.find(n => n.type === 'start' || n.type === 'trigger');
    if (!startNode) return;
    const firstEdge = edgeMap[startNode.id]?.[0];
    currentNodeId = firstEdge?.target;
  }

  while (currentNodeId) {
    const node = nodeMap[currentNodeId];
    if (!node) {
      console.log(`[Baileys Flow] Nodo ${currentNodeId} no encontrado, terminando`);
      break;
    }

    console.log(`[Baileys Flow] → Nodo: ${node.type} (${node.id})`);

    let shouldPause = false;

    switch (node.type) {

      case 'message':
      case 'content': {
        const items = node.data?.items || [];
        let textoNodoCompleto = '';
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const tipo = (item.type || '').toLowerCase();

          if (tipo === 'interval') {
            const seconds = Math.min(item.seconds || 1, 30);
            console.log(`[Baileys Flow] Intervalo: ${seconds}s`);
            await sleep(seconds * 1000);
            continue;
          }

          if (tipo === 'text' || tipo === 'texto') {
            const textoBase = item.text || item.content || '';
            let text = elegirTextoConVariacion(item, textoBase);
            if (item.aiRewrite && text) text = await require('./voz').reescribirIA(conversationId, text, item.aiRewrite);
            if (text) await sendText(sock, jid, text, conversationId);
            textoNodoCompleto += ' ' + textoBase;
          } else if (tipo === 'image' || tipo === 'imagen') {
            const captionBase = item.caption || '';
            await sendImage(sock, jid, item.url || '', elegirTextoConVariacion(item, captionBase), conversationId);
            textoNodoCompleto += ' ' + captionBase;
          } else if (tipo === 'video') {
            const captionBase = item.caption || item.description || '';
            await sendVideoMsg(sock, jid, item.url || '', elegirTextoConVariacion(item, captionBase), conversationId);
            textoNodoCompleto += ' ' + captionBase;
          } else if (tipo === 'audio') {
            const urlAudio = item.tts ? (await require('./voz').urlTTS(conversationId, item.tts)) || item.url || '' : item.url || '';
            if (urlAudio) await sendAudioMsg(sock, jid, urlAudio, conversationId, !!item.asVoiceNote);
          } else if (tipo === 'doc' || tipo === 'document' || tipo === 'documento') {
            await sendDocumentMsg(sock, jid, item.url || '', item.fileName || item.name || '', conversationId);
            textoNodoCompleto += ' ' + (item.fileName || item.name || '');
          }

          await sleep(600);
        }

        marcarSolicitudDePagoSiAplica(conversationId, textoNodoCompleto);

        if (node.data?.esperarRespuesta) {
          await supabase.from('conversations').update({
            current_flow_id: flowId,
            current_node_id: node.id,
            flow_active: true
          }).eq('id', conversationId);
          console.log(`[Baileys Flow] ⏸ Pausado en ${node.id} (texto) esperando respuesta`);
          await scheduleAttachedFollowups(flow, node.id, sock, jid, contactPhone, conversationId);
          shouldPause = true;
        }
        break;
      }

      case 'api':
      case 'buttons':
      case 'api_message': {
        const text = node.data?.body || node.data?.text || '';
        const buttons = node.data?.buttons || [];
        const headerImage = node.data?.headerType === 'Imagen' ? (node.data?.headerImage || '') : '';

        if (headerImage) {
          await sendImage(sock, jid, headerImage, '', conversationId);
          await sleep(800);
        }

        let fullText = text;
        if (buttons.length > 0) {
          fullText += '\n\n' + buttons.map((b, i) => `${i + 1}. ${b}`).join('\n');
        }
        if (fullText) await sendText(sock, jid, fullText, conversationId);
        marcarSolicitudDePagoSiAplica(conversationId, fullText);

        if (buttons.length > 0) {
          await supabase.from('conversations').update({
            current_flow_id: flowId,
            current_node_id: node.id,
            flow_active: true
          }).eq('id', conversationId);

          console.log(`[Baileys Flow] ⏸ Pausado en ${node.id} esperando selección de botón`);
          await scheduleAttachedFollowups(flow, node.id, sock, jid, contactPhone, conversationId);
          shouldPause = true;
        }
        break;
      }

      case 'ai':
      case 'ai_agent': {
        const paths = node.data?.paths || [];
        // Si el nodo tiene caminos configurados (Texto o Pago), su
        // único trabajo es esperar en silencio y analizar la respuesta
        // del cliente cuando llegue — el mensaje/pregunta ya lo dijo el
        // nodo anterior (Contenido, API, etc). No debe generar nada al
        // llegar, sin importar el tipo de camino.
        const tieneCaminos = paths.length > 0;

        if (!tieneCaminos) {
          const { data: conv } = await supabase
            .from('conversations')
            .select('user_id')
            .eq('id', conversationId)
            .single();
          if (conv?.user_id) {
            await respondWithAIBaileys(conv.user_id, sock, jid, userMessage, conversationId, node.data?.ai_config_id, node.data?.context);
          }
        } else {
          console.log(`[Baileys Flow] ${node.id} tiene caminos — se pausa en silencio, sin generar mensaje al llegar`);
        }

        // Si tiene caminos de ruteo configurados, se pausa aquí y
        // espera la respuesta del cliente para decidir el camino.
        if (tieneCaminos) {
          await supabase.from('conversations').update({
            current_flow_id: flowId,
            current_node_id: node.id,
            flow_active: true
          }).eq('id', conversationId);
          console.log(`[Baileys Flow] ⏸ Pausado en ${node.id} (Agente IA) esperando respuesta para elegir camino`);
          await scheduleAttachedFollowups(flow, node.id, sock, jid, contactPhone, conversationId);
          shouldPause = true;
        }
        break;
      }

      case 'delay': {
        const seconds = Math.min(node.data?.seconds || 3, 30);
        console.log(`[Baileys Flow] Delay: ${seconds}s`);
        await sleep(seconds * 1000);
        break;
      }

      case 'followup':
      case 'delay_followup': {
        await scheduleSeguimientos(node, sock, jid, contactPhone, conversationId);
        break;
      }

      case 'notification':
      case 'notify': {
        const notifyPhone = (node.data?.phone || '').replace(/\D/g, '');
        const msg = await aplicarVariablesGlobales(conversationId, (node.data?.message || '').replace('{{phone}}', contactPhone));
        if (notifyPhone && msg) {
          try {
            await sock.sendMessage(`${notifyPhone}@s.whatsapp.net`, { text: msg });
            console.log(`[Baileys Flow] ✓ Notificación enviada a ${notifyPhone}`);
          } catch (e) {
            console.error(`[Baileys Flow] ❌ Error enviando notificación a ${notifyPhone}:`, e.message);
          }
        } else {
          console.log(`[Baileys Flow] Nodo de notificación sin número o mensaje configurado — se omite`);
        }
        break;
      }

      // ── Activar otro flujo (ej. order bump al final de una venta) ──
      case 'activate':
      case 'activate_flow':
      case 'trigger_flow': {
        const targetFlowId = node.data?.flowId || node.data?.flow_id;
        if (targetFlowId) {
          const { data: targetFlow } = await supabase.from('flows').select('nodes').eq('id', targetFlowId).single();
          const startNode = (targetFlow?.nodes || []).find(n => n.type === 'start');
          if (startNode) {
            console.log(`[Baileys Flow] ▶ Activando flujo "${targetFlowId}" desde nodo ${node.id}`);
            await executeFlowBaileys(targetFlowId, sock, jid, contactPhone, userMessage, conversationId, startNode.id);
          } else {
            console.log(`[Baileys Flow] ⚠️ El flujo "${targetFlowId}" no tiene nodo de Inicio — no se pudo activar`);
          }
        } else {
          console.log(`[Baileys Flow] ⚠️ Nodo "Activar Flujo" sin ningún flujo seleccionado — revisa su configuración`);
        }
        currentNodeId = null;
        continue;
      }

      case 'end':
        console.log('[Baileys Flow] Fin del flujo');
        currentNodeId = null;
        continue;

      // Todos los demás bloques (Menú, Etiquetas, Condicional, Esperar,
      // Controlador de chat, Kanban, Venta, Integración, Distribuidor,
      // Departamento, Manipulador, PIX, Carrusel…) los ejecuta el módulo
      // compartido, el mismo que usa la API oficial.
      default: {
        const { data: convUsuario } = await supabase.from('conversations').select('user_id').eq('id', conversationId).maybeSingle();
        const r = await bloques.ejecutarBloque(node, {
          userId: convUsuario?.user_id, conversationId, contactPhone,
          userMessage, flow, flowId
        }, canalQR(sock, jid, conversationId));
        if (!r.hecho) break;
        if (r.fin) { currentNodeId = null; continue; }
        if (r.pausar) {
          await scheduleAttachedFollowups(flow, node.id, sock, jid, contactPhone, conversationId);
          shouldPause = true;
          break;
        }
        if (r.destino !== undefined) { currentNodeId = r.destino; continue; }
        if (r.handle) { currentNodeId = bloques.siguientePorSalida(flow, node.id, r.handle); continue; }
        break;
      }
    }

    if (shouldPause) break;

    const nextEdges = edgeMap[currentNodeId] || [];
    const defaultEdge = nextEdges.find(e => e.handle === 'default' || !e.handle) || nextEdges[0];
    currentNodeId = defaultEdge?.target || null;
  }
}

// ════════════════════════════════════════════════════════════
// RESOLVER CAMINO DE UN NODO "AGENTE IA" (con paths configurados)
// Primero intenta match directo de texto (rápido, sin costo de IA).
// Si no hay match claro, usa IA para clasificar la respuesta.
// ════════════════════════════════════════════════════════════
async function resolveAIPathBaileys(flow, pausedNode, paths, userResponse, sock, jid, contactPhone, conversationId, flowId) {
  const pausedNodeId = pausedNode.id;
  const normalizedResponse = userResponse.toLowerCase().replace(/[^a-z0-9áéíóúñ ]/g, '').trim();

  // Un camino tipo "Pago" SOLO puede cumplirse con una imagen de
  // comprobante (ver processIncomingImageBaileys) — nunca con texto.
  // Si se incluyera aquí, un mensaje ambiguo podría "colarse" como si
  // el cliente ya hubiera pagado, sin validar nada.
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
    console.log(`[Baileys Flow] "${userResponse}" no coincide con ningún camino de texto de ${pausedNodeId}`);
    if (pausedNode.data?.respondIfNoMatch !== false) {
      const { data: conv } = await supabase.from('conversations').select('user_id').eq('id', conversationId).single();
      if (conv?.user_id) {
        await respondWithAIBaileys(conv.user_id, sock, jid, userResponse, conversationId, pausedNode.data?.ai_config_id, pausedNode.data?.context);
      }
    }
    // Se mantiene pausado en el mismo nodo para que el cliente pueda reintentar
    return true;
  }

  const matchedIndex = matched.originalIndex;
  const matchedHandle = `path-${matchedIndex}`;
  let matchedEdge = (flow.edges || []).find(e => e.source === pausedNodeId && e.sourceHandle === matchedHandle);

  // Respaldo: si el nodo tiene un solo camino y el editor no le puso
  // el sourceHandle esperado (bug conocido: nodos de un solo camino
  // guardan el edge con sourceHandle en null), usa el único edge que
  // sale del nodo — no hay ambigüedad posible con un solo camino.
  if (!matchedEdge && textPaths.length === 1) {
    const edgesFromNode = (flow.edges || []).filter(e => e.source === pausedNodeId);
    if (edgesFromNode.length === 1) {
      console.log(`[Baileys Flow] Usando respaldo: nodo con un solo camino, edge sin sourceHandle etiquetado`);
      matchedEdge = edgesFromNode[0];
    }
  }

  if (!matchedEdge) {
    console.log(`[Baileys Flow] ⚠️ Camino "${matchedHandle}" (${paths[matchedIndex]?.label}) no tiene edge conectado en el editor — revisa esa conexión en el flujo. Respondiendo con IA para no dejar al cliente sin respuesta.`);
    const { data: conv } = await supabase.from('conversations').select('user_id').eq('id', conversationId).single();
    if (conv?.user_id) {
      await respondWithAIBaileys(conv.user_id, sock, jid, userResponse, conversationId, pausedNode.data?.ai_config_id, pausedNode.data?.context);
    }
    return true;
  }

  await supabase.from('conversations').update({
    current_node_id: null,
    current_flow_id: null
  }).eq('id', conversationId);

  try { await cancelFollowups(conversationId); } catch (e) { console.error('[Baileys Flow] Error cancelando seguimientos:', e.message); }

  console.log(`[Baileys Flow] ▶ Camino elegido: "${paths[matchedIndex].label}" → ${matchedEdge.target}`);
  await executeFlowBaileys(flowId, sock, jid, contactPhone, userResponse, conversationId, matchedEdge.target);
  return true;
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
    console.error('[Baileys Flow] Error clasificando camino con IA:', err.message);
    return -1;
  }
}

// ════════════════════════════════════════════════════════════
// REVISAR SI OTRO TRIGGER APLICA (para nodos con "Activar otros flujos")
// Se usa cuando un flujo está pausado esperando respuesta, pero el
// nodo tiene el toggle "triggerOtherFlows" activado — en ese caso,
// antes de tratar el mensaje como respuesta al nodo, se revisa si
// coincide con la palabra activadora de OTRO flujo.
// ════════════════════════════════════════════════════════════
async function checkOtherFlowTrigger(userId, connectionId, contactPhone, userMessage) {
  const normalizedMsg = (userMessage || '').toLowerCase().trim();
  if (!normalizedMsg) return null;

  const { data: triggers } = await supabase
    .from('triggers')
    .select('*')
    .eq('user_id', userId)
    .eq('connection_id', connectionId)
    .eq('is_active', true);

  const matched = (triggers || []).find(t => {
    const kw = (t.keyword || '').toLowerCase().trim();
    return kw && (normalizedMsg === kw || normalizedMsg.includes(kw));
  });

  if (!matched) return null;

  if (!matched.is_repeatable) {
    const { count } = await supabase
      .from('trigger_executions')
      .select('*', { count: 'exact', head: true })
      .eq('trigger_id', matched.id)
      .eq('contact_phone', contactPhone);
    if (count > 0) return null; // ya se ejecutó y no es repetible
  }

  return matched;
}

// ════════════════════════════════════════════════════════════
// CONTINUAR FLUJO DESDE RESPUESTA DE BOTÓN
// ════════════════════════════════════════════════════════════
async function continueFlowFromButtonBaileys(flowId, pausedNodeId, userResponse, sock, jid, contactPhone, conversationId) {
  const { data: flow } = await supabase.from('flows').select('*').eq('id', flowId).single();
  if (!flow) return false;

  const nodeMap = {};
  flow.nodes.forEach(n => { nodeMap[n.id] = n; });

  const pausedNode = nodeMap[pausedNodeId];
  if (!pausedNode) return false;

  // Intervalo en curso, buffer, guardar respuesta, reacción y cita
  const pre = await bloques.alReanudar(pausedNode, { userId: flow.user_id, conversationId, contactPhone, userMessage: userResponse }, canalQR(sock, jid, conversationId));
  if (pre.ignorar) return true;
  userResponse = pre.texto;

  // ── Nodo Agente IA con "caminos de ruteo" configurados ────────
  // La IA (o un match simple de texto) decide cuál camino sigue
  // según la respuesta del cliente. Funciona igual en QR y API,
  // porque no depende de botones nativos — solo interpreta texto.
  if (pausedNode.type === 'ai' || pausedNode.type === 'ai_agent') {
    const paths = pausedNode.data?.paths || [];
    if (paths.length > 0) {
      const handled = await resolveAIPathBaileys(
        flow, pausedNode, paths, userResponse,
        sock, jid, contactPhone, conversationId, flowId
      );
      return handled;
    }
  }

  // Menú, Template, Carrusel y Esperar respuesta eligen su salida según
  // lo que escribió el cliente (misma regla que en la API oficial).
  const salida = bloques.salidaAlReanudar(pausedNode, userResponse);
  if (salida) {
    const destino = bloques.siguientePorSalida(flow, pausedNodeId, salida);
    if (!destino) {
      console.log(`[Baileys Flow] La salida "${salida}" de ${pausedNode.type} no está conectada en el editor`);
      return false;
    }
    await supabase.from('conversations').update({ current_node_id: null, current_flow_id: null }).eq('id', conversationId);
    try { await cancelFollowups(conversationId); } catch (e) { console.error('[Baileys Flow] Error cancelando seguimientos:', e.message); }
    console.log(`[Baileys Flow] ▶ Continuando por "${salida}" → ${destino}`);
    await executeFlowBaileys(flowId, sock, jid, contactPhone, userResponse, conversationId, destino);
    return true;
  }
  if (pausedNode.type === 'menu') {
    console.log('[Baileys Flow] El cliente respondió algo que no es una opción del menú');
    return false;
  }

  // Si el nodo pausado es de texto normal (no botones API), simplemente
  // avanza al siguiente nodo, pasando la respuesta del cliente como
  // userMessage para que el siguiente nodo (ej. Agente IA) la use.
  if (pausedNode.type !== 'buttons' && pausedNode.type !== 'api_message' && pausedNode.type !== 'api') {
    const nextEdges = (flow.edges || []).filter(e => e.source === pausedNodeId);
    const nextEdge = nextEdges.find(e => !e.sourceHandle || e.sourceHandle === 'default') || nextEdges[0];
    if (!nextEdge) return false;

    await supabase.from('conversations').update({
      current_node_id: null,
      current_flow_id: null
    }).eq('id', conversationId);

    try { await cancelFollowups(conversationId); } catch (e) { console.error('[Baileys Flow] Error cancelando seguimientos:', e.message); }

    console.log(`[Baileys Flow] ▶ Continuando (texto) → ${nextEdge.target}`);
    await executeFlowBaileys(flowId, sock, jid, contactPhone, userResponse, conversationId, nextEdge.target);
    return true;
  }

  const buttons = pausedNode.data?.buttons || [];
  if (!buttons.length) return false;

  const response = userResponse.toLowerCase().trim();
  let matchedHandle = null;

  const numMatch = response.match(/^(\d+)/);
  if (numMatch) {
    const idx = parseInt(numMatch[1]) - 1;
    if (idx >= 0 && idx < buttons.length) {
      matchedHandle = `output-btn-${idx}`;
      console.log(`[Baileys Flow] Botón por número: ${idx + 1} → ${matchedHandle}`);
    }
  }

  if (!matchedHandle) {
    for (let i = 0; i < buttons.length; i++) {
      const btnText = buttons[i].toLowerCase().replace(/[^a-z0-9áéíóúñ ]/g, '').trim();
      const respText = response.replace(/[^a-z0-9áéíóúñ ]/g, '').trim();
      if (respText.includes(btnText) || btnText.includes(respText)) {
        matchedHandle = `output-btn-${i}`;
        console.log(`[Baileys Flow] Botón por texto: "${buttons[i]}" → ${matchedHandle}`);
        break;
      }
    }
  }

  if (!matchedHandle) {
    console.log(`[Baileys Flow] "${userResponse}" no coincide con ningún botón → IA responderá`);
    return false;
  }

  let matchedEdge = (flow.edges || []).find(e =>
    e.source === pausedNodeId && e.sourceHandle === matchedHandle
  );

  if (!matchedEdge && buttons.length === 1) {
    const edgesFromNode = (flow.edges || []).filter(e => e.source === pausedNodeId);
    if (edgesFromNode.length === 1) {
      console.log(`[Baileys Flow] Usando respaldo: nodo con un solo botón, edge sin sourceHandle etiquetado`);
      matchedEdge = edgesFromNode[0];
    }
  }

  if (!matchedEdge) {
    console.log(`[Baileys Flow] No hay edge para ${matchedHandle}`);
    return false;
  }

  await supabase.from('conversations').update({
    current_node_id: null,
    current_flow_id: null
  }).eq('id', conversationId);

  try { await cancelFollowups(conversationId); } catch (e) { console.error('[Baileys Flow] Error cancelando seguimientos:', e.message); }

  console.log(`[Baileys Flow] ▶ Continuando: ${matchedHandle} → ${matchedEdge.target}`);
  await executeFlowBaileys(flowId, sock, jid, contactPhone, userResponse, conversationId, matchedEdge.target);
  return true;
}

// ── Enviar contenido de seguimiento ─────────────────────────
async function sendFollowupContent(sock, jid, contenido, conversationId) {
  const tipo = (contenido.tipo || '').toLowerCase();

  if (tipo === 'texto') {
    await sendText(sock, jid, contenido.texto || contenido.mensaje || '', conversationId);
  } else if (tipo === 'imagen') {
    await sendImage(sock, jid, contenido.url || '', contenido.caption || contenido.descripcion || '', conversationId);
  } else if (tipo === 'pausa') {
    await sleep((contenido.segundos || 1) * 1000);
  } else if (tipo === 'botones') {
    if (contenido.imagen_cabecera) {
      await sendImage(sock, jid, contenido.imagen_cabecera, '', conversationId);
      await sleep(800);
    }
    const botones = contenido.botones || [];
    let fullText = contenido.mensaje || '';
    if (botones.length > 0) {
      fullText += '\n\n' + botones.map((b, i) => `${i + 1}. ${b}`).join('\n');
    }
    if (fullText) await sendText(sock, jid, fullText, conversationId);
  } else if (tipo === 'audio') {
    await sendAudioMsg(sock, jid, contenido.url || '', conversationId, !!contenido.asVoiceNote || !!contenido.notaVoz);
  } else if (tipo === 'video') {
    await sendVideoMsg(sock, jid, contenido.url || '', contenido.caption || contenido.descripcion || '', conversationId);
  } else if (tipo === 'archivo' || tipo === 'documento' || tipo === 'doc') {
    await sendDocumentMsg(sock, jid, contenido.url || '', contenido.fileName || contenido.nombre || '', conversationId);
  }

  await sleep(500);
}

// ════════════════════════════════════════════════════════════
// MOTOR DE SEGUIMIENTOS PROGRAMADOS
// Revisa cada minuto la tabla scheduled_followups y envía los
// que ya cumplieron su hora. Esta es la pieza que antes faltaba:
// los seguimientos se guardaban pero nunca se disparaban.
// ════════════════════════════════════════════════════════════
async function processScheduledFollowups() {
  try {
    const nowIso = new Date().toISOString();

    const { data: due, error } = await supabase
      .from('scheduled_followups')
      .select('*')
      .eq('status', 'pending')
      .lte('send_at', nowIso)
      .limit(50);

    if (error) {
      console.error('[Followups] Error consultando scheduled_followups:', error.message);
      return;
    }

    if (!due || due.length === 0) return;

    console.log(`[Followups] ${due.length} seguimiento(s) pendiente(s) de enviar`);

    for (const item of due) {
      if (item.connection_id) {
        const { data: dueno } = await supabase.from('connections').select('user_id').eq('id', item.connection_id).maybeSingle();
        if (dueno && !(await plans.botPermitido(dueno.user_id))) {
          await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
          continue;
        }
      }
      // Prevención de baneo: regulación automática de seguimientos
      const guarda = await followupGuard.permitir(item);
      if (!guarda.ok) {
        await supabase.from('scheduled_followups').update({ status: 'cancelled' }).eq('id', item.id);
        console.log(`[Followups] ⛔ Seguimiento ${item.id} omitido — ${guarda.reason}`);
        continue;
      }
      const sock = item.connection_id ? activeSessions[item.connection_id] : null;

      if (!sock) {
        // Sin sesión de QR activa — puede ser que la conexión sea
        // WhatsApp API (Cloud API), que no usa activeSessions. Revisar.
        let esCloudAPI = false;
        if (item.connection_id) {
          const { data: conn } = await supabase
            .from('connections')
            .select('phone_number_id, access_token')
            .eq('id', item.connection_id)
            .single();
          esCloudAPI = !!(conn?.phone_number_id && conn?.access_token);

          if (esCloudAPI) {
            try {
              const seg = item.seg_data || {};
              if (seg.precio) {
                await supabase.from('conversations').update({ active_price: seg.precio }).eq('id', item.conversation_id);
              }
              for (const contenido of seg.contenidos || []) {
                await sendFollowupContentCloud(conn.phone_number_id, conn.access_token, item.contact_phone, contenido, item.conversation_id);
              }
              await supabase.from('scheduled_followups').update({ status: 'sent' }).eq('id', item.id);
              console.log(`[Followups] ✅ Seguimiento ${item.id} enviado a ${item.contact_phone} (Cloud API)`);
            } catch (sendErr) {
              console.error(`[Followups] Error enviando seguimiento ${item.id} (Cloud API):`, sendErr.message);
              await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
            }
            continue;
          }
        }

        // No es Cloud API y tampoco hay sesión QR activa ahora mismo.
        // Si lleva más de 24h vencido, se marca como expirado para no
        // acumularlo indefinidamente; si no, se reintenta en el próximo ciclo.
        const horasVencido = (Date.now() - new Date(item.send_at).getTime()) / 3600000;
        if (horasVencido > 24) {
          await supabase.from('scheduled_followups')
            .update({ status: 'expired' })
            .eq('id', item.id);
          console.log(`[Followups] Seguimiento ${item.id} expirado (sin conexión activa por más de 24h)`);
        } else {
          console.log(`[Followups] Seguimiento ${item.id} pendiente — conexión ${item.connection_id} no activa aún`);
        }
        continue;
      }

      try {
        const jid = item.vars?.jid || `${item.contact_phone}@s.whatsapp.net`;
        const seg = item.seg_data || {};

        if (seg.precio) {
          await supabase.from('conversations').update({ active_price: seg.precio }).eq('id', item.conversation_id);
        }

        for (const contenido of seg.contenidos || []) {
          await sendFollowupContent(sock, jid, contenido, item.conversation_id);
        }

        await supabase.from('scheduled_followups')
          .update({ status: 'sent' })
          .eq('id', item.id);

        console.log(`[Followups] ✅ Seguimiento ${item.id} enviado a ${item.contact_phone}`);
      } catch (sendErr) {
        console.error(`[Followups] Error enviando seguimiento ${item.id}:`, sendErr.message);
        await supabase.from('scheduled_followups')
          .update({ status: 'failed' })
          .eq('id', item.id);
      }
    }
  } catch (err) {
    console.error('[Followups] Error general en processScheduledFollowups:', err.message);
  }
}

// Revisa la tabla cada 60 segundos. Si el proceso se reinicia
// (ej. redeploy en Railway), simplemente retoma en el próximo ciclo
// — nada se pierde porque el estado vive en la base de datos.
setInterval(processScheduledFollowups, 60 * 1000);


async function findMatchingPaymentRule(rules, monto, conversationId) {
  const candidates = (rules || []).filter(r => Math.abs(Number(r.amount) - Number(monto)) < 0.5);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const { data: history } = await supabase
    .from('messages')
    .select('content')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(20);

  const recentText = (history || []).map(m => m.content || '').join(' ').toLowerCase();

  for (const rule of candidates) {
    const keywords = (rule.context_keyword || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (keywords.length && keywords.some(kw => recentText.includes(kw))) {
      console.log(`[Payment] Desempate por contexto: regla "${rule.context_keyword}" coincide con la conversación`);
      return rule;
    }
  }

  console.warn(`[Payment] Monto ${monto} coincide con ${candidates.length} reglas y ninguna coincide por contexto — usando la primera`);
  return candidates[0];
}

// ════════════════════════════════════════════════════════════
// BLOQUEO POR PAÍS
// Deduce el país del número de contacto por su prefijo telefónico
// y revisa si el usuario lo tiene bloqueado en `blocked_countries`.
// ════════════════════════════════════════════════════════════
const CALLING_CODE_TO_ISO = [
  // [prefijo, código ISO] — ordenado de más largo a más corto para
  // que el match de prefijo más específico gane primero.
  ['1809', 'DO'], ['1829', 'DO'], ['1849', 'DO'], // Rep. Dominicana (comparte +1 con USA/Canadá)
  ['54', 'AR'], ['55', 'BR'], ['56', 'CL'], ['57', 'CO'], ['58', 'VE'],
  ['51', 'PE'], ['52', 'MX'], ['53', 'CU'],
  ['591', 'BO'], ['592', 'GY'], ['593', 'EC'], ['594', 'GF'], ['595', 'PY'],
  ['596', 'MQ'], ['597', 'SR'], ['598', 'UY'], ['599', 'CW'],
  ['502', 'GT'], ['503', 'SV'], ['504', 'HN'], ['505', 'NI'],
  ['506', 'CR'], ['507', 'PA'], ['501', 'BZ'],
  ['1', 'US'], // fallback genérico para +1 (US/Canadá) si no matchea otro código +1XXX
];

function getCountryCodeFromPhone(phone) {
  const digits = (phone || '').replace(/\D/g, '');
  // Prueba primero los prefijos más largos (4, luego 3, luego 2, luego 1 dígito)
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
    console.error('[Baileys] Error revisando bloqueo por país:', err.message);
    return false; // ante la duda, no bloquear (evita tumbar el bot por un error de red)
  }
}

// ════════════════════════════════════════════════════════════
// RESOLVER NODO "AGENTE IA" PAUSADO CON CAMINO "PAGO"
// Si la conversación está esperando respuesta en un nodo con un
// camino de tipo Pago, devuelve ese camino para validar contra él
// en vez de la tabla global payment_config/payment_rules.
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
  const paidPaths = paths
    .map((p, index) => ({ path: p, index }))
    .filter(p => p.path.type === 'Pago');

  if (paidPaths.length === 0) return null;

  return { flow, node, paidPaths };
}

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

  // Groq y OpenAI comparten formato ("OpenAI-compatible")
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

// ════════════════════════════════════════════════════════════
// PROCESAR IMAGEN ENTRANTE (comprobante de pago)
// Equivalente a processIncomingImage() de webhook.js, adaptado
// para descargar el archivo con Baileys en vez de la Graph API.
// ════════════════════════════════════════════════════════════
// ── Audio, video, documento y sticker que manda el cliente (QR) ──
// Antes estos mensajes se perdían por completo: como no traen texto,
// el bot los descartaba y en Chat en Vivo no aparecía nada. Ahora se
// descargan, se suben a Storage y se guardan en la conversación para
// que se puedan ver, escuchar o abrir desde el panel. No activan el
// flujo ni responden nada: solo quedan registrados.
const MEDIA_ENTRANTE_QR = {
  audioMessage: { tipo: 'audio', etiqueta: '[Audio]' },
  videoMessage: { tipo: 'video', etiqueta: '[Video]' },
  documentMessage: { tipo: 'document', etiqueta: '[Documento]' },
  stickerMessage: { tipo: 'sticker', etiqueta: '[Sticker]' }
};

/** ¿Este mensaje es audio, video, documento o sticker? */
function tipoDeMediaQR(innerMessage) {
  for (const clave of Object.keys(MEDIA_ENTRANTE_QR)) {
    if (innerMessage && innerMessage[clave]) return { clave, ...MEDIA_ENTRANTE_QR[clave] };
  }
  return null;
}

/** Sube un archivo a Storage y devuelve su enlace público (o null). */
async function subirMediaAStorage(buffer, mimeType, userId, conversationId, tipo) {
  if (!buffer) return null;
  try {
    const ext = String(mimeType || '').split('/')[1]?.split(';')[0] || tipo || 'bin';
    const filePath = `${userId}/${conversationId}/${Date.now()}.${ext}`;
    const { error } = await supabase.storage.from('media').upload(filePath, buffer, { contentType: mimeType || 'application/octet-stream', upsert: false });
    if (error) { console.error('[Baileys Media] Error subiendo a Storage:', error.message); return null; }
    const { data } = supabase.storage.from('media').getPublicUrl(filePath);
    return data?.publicUrl || null;
  } catch (err) {
    console.error('[Baileys Media] Error subiendo a Storage:', err.message);
    return null;
  }
}

async function processIncomingMediaBaileys(connectionId, userId, contactPhone, rawMsg, info, contactName) {
  if (await isCountryBlocked(userId, contactPhone)) return;

  let { data: conversation } = await supabase
    .from('conversations')
    .select('id, is_blocked')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connectionId)
    .single();

  if (!conversation) {
    const { data: nueva } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(), user_id: userId, connection_id: connectionId,
        contact_phone: contactPhone, contact_name: contactName || contactPhone,
        status: 'active', unread_count: 1, flow_active: false,
        last_message: info.etiqueta, last_message_at: new Date().toISOString()
      })
      .select('id, is_blocked')
      .single();
    conversation = nueva;
  }
  if (!conversation || conversation.is_blocked) return;

  const contenido = rawMsg?.message?.documentMessage?.fileName
    ? `[Documento: ${rawMsg.message.documentMessage.fileName}]`
    : info.etiqueta;

  // Se guarda primero el mensaje (rápido) y la descarga va aparte: si el
  // archivo falla, al menos queda el registro de que el cliente lo mandó.
  const idMensaje = await saveMsg(conversation.id, contenido, 'inbound', info.tipo, null);

  try {
    const buffer = await downloadMediaMessage(rawMsg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
    const mime = rawMsg?.message?.[info.clave]?.mimetype || null;
    const url = await subirMediaAStorage(buffer, mime, userId, conversation.id, info.tipo);
    if (url && idMensaje) await supabase.from('messages').update({ media_url: url }).eq('id', idMensaje);
  } catch (err) {
    console.error(`[Baileys Media] No se pudo guardar el ${info.tipo}:`, err.message);
  }
}

async function processIncomingImageBaileys(connectionId, userId, sock, contactPhone, rawMsg, rawJid, contactName) {
  const jid = rawJid || `${contactPhone}@s.whatsapp.net`;

  if (await isCountryBlocked(userId, contactPhone)) {
    console.log(`[Baileys] 🚫 País bloqueado — ignorando imagen de ${contactPhone}`);
    return;
  }

  let { data: conversation } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connectionId)
    .single();

  if (!conversation) {
    const { data: newConv } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(),
        user_id: userId,
        connection_id: connectionId,
        contact_phone: contactPhone,
        contact_name: contactName || contactPhone,
        status: 'active',
        unread_count: 1,
        flow_active: false,
        last_message: '[Imagen]',
        last_message_at: new Date().toISOString()
      })
      .select()
      .single();
    conversation = newConv;
  }

  if (!conversation) return;

  if (conversation.is_blocked) {
    console.log(`[Baileys Payment] Conversación ${conversation.id} bloqueada — ignorando imagen`);
    return;
  }

  if (conversation.last_jid !== jid) {
    supabase.from('conversations').update({ last_jid: jid }).eq('id', conversation.id).then(() => {}).catch(() => {});
  }

  updateProfilePicIfMissing(sock, jid, conversation.id, conversation.profile_pic_url);

  // Descargar la imagen real usando Baileys
  let imageBuffer = null;
  try {
    imageBuffer = await downloadMediaMessage(
      rawMsg,
      'buffer',
      {},
      { logger: pino({ level: 'silent' }) }
    );
  } catch (err) {
    console.error('[Baileys Payment] Error descargando imagen:', err.message);
  }

  const mimeType = rawMsg.message?.imageMessage?.mimetype || 'image/jpeg';

  // Subir la imagen a Supabase Storage para poder mostrarla luego en la app
  let publicMediaUrl = null;
  if (imageBuffer) {
    try {
      const ext = (mimeType.split('/')[1] || 'jpg').split(';')[0];
      const filePath = `${userId}/${conversation.id}/${Date.now()}.${ext}`;
      const { error: uploadError } = await supabase.storage
        .from('media')
        .upload(filePath, imageBuffer, { contentType: mimeType, upsert: false });

      if (uploadError) {
        console.error('[Baileys Payment] Error subiendo imagen a Storage:', uploadError.message);
      } else {
        const { data: publicUrlData } = supabase.storage.from('media').getPublicUrl(filePath);
        publicMediaUrl = publicUrlData?.publicUrl || null;
      }
    } catch (upErr) {
      console.error('[Baileys Payment] Error subiendo imagen a Storage:', upErr.message);
    }
  }

  await saveMsg(conversation.id, '[Imagen recibida - posible comprobante]', 'inbound', 'image', publicMediaUrl);
  if (!(await plans.botPermitido(userId))) return; // cuenta suspendida: se guarda pero el bot no responde

  if (conversation.flow_active === false) {
    console.log(`[Baileys Payment] Flujo desactivado para ${conversation.id} — bot no responde más`);
    return;
  }

  if (!imageBuffer) {
    console.log('[Baileys Payment] No se pudo descargar la imagen, se omite el análisis de pago');
    return;
  }

  const base64Image = imageBuffer.toString('base64');

  // ── "Reuso": detectar si esta MISMA imagen ya se usó antes, en
  // cualquier negocio de AriaBot (no solo el tuyo) — evita que alguien
  // le pague a un negocio y reuse la misma captura para sacar acceso
  // gratis en otros. Se revisa ANTES de gastar en el análisis de IA,
  // así no se paga por analizar algo que de todos modos se va a
  // rechazar.
  const hashImagen = crypto.createHash('sha256').update(imageBuffer).digest('hex');
  const { data: usoAnterior } = await supabase
    .from('payment_receipt_hashes')
    .select('user_id, conversation_id')
    .eq('image_hash', hashImagen)
    .maybeSingle();

  if (usoAnterior) {
    console.log(`[Baileys Payment] ⚠️ Comprobante duplicado detectado (hash ya usado antes) — no se da acceso`);
    await sendText(sock, jid, 'Este comprobante ya fue utilizado anteriormente. Por favor, envía la captura del pago correspondiente a esta compra. 🙏', conversationId);
    return;
  }

  // ── Buscar si hay caminos "Pago" activos en el flujo pausado ──
  const paidPathInfo = await resolvePaidPathNode(conversation);

  const { data: paymentConfig } = await supabase
    .from('payment_config')
    .select('*')
    .eq('user_id', userId)
    .single();

  const msgConfirmacion = paymentConfig?.msg_confirmacion ||
    'Gracias por tu pago. Validaremos el comprobante y en breve te enviaremos el acceso.';
  const msgNoValido = paymentConfig?.msg_no_valido ||
    'Disculpa, no pudimos validar el comprobante. Por favor envía una foto más clara.';

  // Traer la config de IA del usuario para saber qué proveedor eligió
  const { data: aiConfigPago } = await supabase
    .from('ai_config')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true)
    .single();

  const providerPago = aiConfigPago?.provider || 'openai';
  const apiKey = resolveApiKey(aiConfigPago, providerPago);

  const hoyLima = new Intl.DateTimeFormat('es-PE', {
    timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());

  // Instrucción extra de "Validar" (texto libre) de cualquiera de los
  // caminos de pago del nodo, para que la IA la revise en la misma pasada.
  const validarExtra = (paidPathInfo?.paidPaths || [])
    .map(p => p.path.validar)
    .filter(Boolean)[0];

  let analysisResult = null;

  try {
    const promptText = `Analiza esta imagen. ¿Es un comprobante de pago (Yape, Plin, transferencia bancaria u otro)?
Si lo es, extrae:
- monto: el monto exacto pagado (solo el número, sin moneda)
- titular_destino: el nombre del destinatario/titular al que se realizó el pago (puede aparecer como "Destino", "Para", "Titular", "Nombre")
- numero_operacion: el número de operación/transacción del comprobante, si aparece
- fecha_es_hoy: true si la fecha del comprobante es hoy (${hoyLima}, zona horaria Perú), false si es una fecha anterior, null si no se ve fecha
- estado_pago: "confirmado" si el comprobante muestra un pago exitoso/completado, "pendiente" si muestra un estado pendiente/en proceso, "desconocido" si no es claro
${validarExtra ? `- cumple_validacion_extra: true/false según si la imagen cumple con este criterio adicional: "${validarExtra}"` : ''}

Responde SOLO en formato JSON exacto, sin texto adicional:
{"es_comprobante": true/false, "monto": numero_o_null, "titular_destino": "nombre_o_null", "numero_operacion": "texto_o_null", "fecha_es_hoy": true/false/null, "estado_pago": "confirmado/pendiente/desconocido"${validarExtra ? ', "cumple_validacion_extra": true/false' : ''}}`;

    const rawText = await callVisionAI(providerPago, apiKey, promptText, base64Image, mimeType, 400, aiConfigPago?.model || null);
    console.log('[Baileys Payment Vision] Respuesta IA:', rawText);

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      analysisResult = JSON.parse(jsonMatch[0]);
    }
  } catch (err) {
    console.error('[Baileys Payment Vision error]', err.response?.data || err.message);
  }

  if (!analysisResult || !analysisResult.es_comprobante) {
    console.log('[Baileys Payment] No es un comprobante válido');
    await sendText(sock, jid, msgNoValido, conversation.id);
    return;
  }

  // Ya se confirmó que es un comprobante real — guardamos su hash para
  // que, si alguien intenta reusar esta MISMA imagen en otro negocio
  // (o el mismo) más adelante, quede detectado automáticamente.
  await supabase.from('payment_receipt_hashes').insert({
    id: uuidv4(),
    image_hash: hashImagen,
    user_id: userId,
    conversation_id: conversation.id,
    monto: analysisResult.monto || null,
    created_at: new Date().toISOString()
  }).then(() => {}).catch((e) => console.error('[Baileys Payment] Error guardando hash del comprobante:', e.message));

  const monto = analysisResult.monto;
  console.log(`[Baileys Payment] Comprobante detectado, monto: ${monto}`);

  // ── Camino A: hay un flujo pausado con camino(s) "Pago" ──
  if (paidPathInfo && paidPathInfo.paidPaths.length > 0) {
    // Elegir el camino cuyo monto coincida (si hay varios, ej. $5 y $7).
    // Si solo hay uno, se usa ese directamente.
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

    // Solo se revisa cada criterio si el usuario lo activó en el nodo.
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

    if (path.confirmado === true) {
      if (analysisResult.estado_pago !== 'confirmado') {
        fallas.push('el comprobante no muestra un pago confirmado/exitoso');
      }
    }

    if (path.fecha === true) {
      if (analysisResult.fecha_es_hoy !== true) {
        fallas.push('la fecha del comprobante no es de hoy (posible captura antigua o reutilizada)');
      }
    }

    if (validarExtra && path.validar) {
      if (analysisResult.cumple_validacion_extra !== true) {
        fallas.push(`no cumple con el criterio adicional configurado: "${path.validar}"`);
      }
    }

    let reusado = false;
    if (path.reuso === true && analysisResult.numero_operacion) {
      try {
        const { data: existente } = await supabase
          .from('used_payment_operations')
          .select('id')
          .eq('user_id', userId)
          .eq('numero_operacion', analysisResult.numero_operacion)
          .maybeSingle();
        if (existente) {
          reusado = true;
          fallas.push('este comprobante ya fue usado anteriormente (número de operación repetido)');
        }
      } catch (err) {
        console.log('[Baileys Payment] Tabla used_payment_operations no disponible, se omite chequeo de reúso:', err.message);
      }
    }

    if (fallas.length > 0) {
      console.log(`[Baileys Payment] Validación falló: ${fallas.join(' | ')}`);
      if (paidPathInfo.node?.data?.respondIfNoMatch !== false) {
        const contextoFalla = `El cliente envió un comprobante de pago, pero la validación falló por: ${fallas.join('; ')}. Explícale amablemente por qué no se pudo validar y qué debe hacer.`;
        await respondWithAIBaileys(userId, sock, jid, contextoFalla, conversation.id, paidPathInfo.node?.data?.ai_config_id, paidPathInfo.node?.data?.context);
      } else {
        console.log('[Baileys Payment] respondIfNoMatch desactivado — no se envía respuesta, queda pausado');
      }
      return; // se queda pausado en el mismo nodo, puede reintentar
    }

    console.log(`[Baileys Payment] Pago validado vía flujo — continuando por el camino "Pago"`);
    await sendText(sock, jid, msgConfirmacion, conversation.id);

    if (path.reuso === true && analysisResult.numero_operacion && !reusado) {
      try {
        await supabase.from('used_payment_operations').insert({
          user_id: userId,
          numero_operacion: analysisResult.numero_operacion,
          conversation_id: conversation.id
        });
      } catch (err) {
        console.log('[Baileys Payment] No se pudo registrar número de operación (tabla puede no existir aún):', err.message);
      }
    }

    const matchedHandle = `path-${selected.index}`;
    let matchedEdge = (paidPathInfo.flow.edges || []).find(
      e => e.source === paidPathInfo.node.id && e.sourceHandle === matchedHandle
    );

    // Mismo respaldo: nodo con un solo camino total (no solo de pago),
    // edge guardado sin sourceHandle etiquetado.
    if (!matchedEdge && (paidPathInfo.node.data?.paths || []).length === 1) {
      const edgesFromNode = (paidPathInfo.flow.edges || []).filter(e => e.source === paidPathInfo.node.id);
      if (edgesFromNode.length === 1) {
        console.log(`[Baileys Payment] Usando respaldo: nodo con un solo camino, edge sin sourceHandle etiquetado`);
        matchedEdge = edgesFromNode[0];
      }
    }

    await supabase.from('conversations').update({
      is_sale: true,
      sale_amount: monto,
      sale_at: new Date().toISOString(),
      current_node_id: null,
      current_flow_id: null
    }).eq('id', conversation.id);

    sendPurchaseEventToMeta(userId, conversation, monto).catch(e => console.error('[Meta Conversions API] Error inesperado:', e.message));
    try { require('../routes/push').avisarVenta(userId, conversation.id); } catch (_) {}

    try {
      await cancelFollowups(conversation.id);
    } catch (e) {
      console.error('[Baileys Payment] Error cancelando seguimientos:', e.message);
    }

    if (matchedEdge) {
      await executeFlowBaileys(
        paidPathInfo.flow.id || conversation.current_flow_id,
        sock, jid, contactPhone, '', conversation.id, matchedEdge.target
      );
    } else {
      console.log(`[Baileys Payment] ⚠️ Camino "${matchedHandle}" no tiene edge conectado en el editor — revisa esa conexión en el flujo (el cliente ya recibió el mensaje de confirmación, pero no el contenido de acceso).`);
    }

    console.log(`[Baileys Payment] Conversación ${conversation.id} marcada como venta vía flujo.`);
    return;
  }

  // ── Camino B (legado): sin flujo pausado, usar payment_config/payment_rules global ──
  if (monto === null || monto === undefined) {
    await sendText(sock, jid, msgConfirmacion, conversation.id);
    return;
  }

  const titularEsperadoLegado = (paymentConfig?.titular || '').toLowerCase().trim();
  if (titularEsperadoLegado) {
    const titularDetectado = (analysisResult.titular_destino || '').toLowerCase().trim();
    if (titularDetectado && !titularDetectado.includes(titularEsperadoLegado) && !titularEsperadoLegado.includes(titularDetectado)) {
      console.log('[Baileys Payment] (legado) Titular no coincide — rechazando comprobante');
      await sendText(sock, jid,
        'Disculpa, el comprobante no está dirigido a nuestra cuenta. Por favor verifica el destinatario e intenta de nuevo.',
        conversation.id);
      return;
    }
  }

  await sendText(sock, jid, msgConfirmacion, conversation.id);

  const { data: rules } = await supabase
    .from('payment_rules')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true);

  const matchedRule = await findMatchingPaymentRule(rules, monto, conversation.id);

  if (!matchedRule) {
    console.log(`[Baileys Payment] No hay regla configurada para monto ${monto}`);
    return;
  }

  console.log(`[Baileys Payment] Regla encontrada para monto ${monto}, enviando acceso`);
  await sendText(sock, jid, matchedRule.access_message, conversation.id);

  await supabase.from('conversations').update({
    is_sale: true,
    sale_amount: monto,
    sale_at: new Date().toISOString(),
    flow_active: false
  }).eq('id', conversation.id);

  sendPurchaseEventToMeta(userId, conversation, monto).catch(e => console.error('[Meta Conversions API] Error inesperado:', e.message));
  try { require('../routes/push').avisarVenta(userId, conversation.id); } catch (_) {}

  try {
    await cancelFollowups(conversation.id);
  } catch (e) {
    console.error('[Baileys Payment] Error cancelando seguimientos:', e.message);
  }

  console.log(`[Baileys Payment] Conversación ${conversation.id} marcada como venta (sistema legado).`);
}

// ════════════════════════════════════════════════════════════
// PROCESAR MENSAJE ENTRANTE
// ════════════════════════════════════════════════════════════
async function processBaileysMessage(connectionId, userId, sock, contactPhone, userMessage, isImage, rawMsg, rawJid, contactName) {
  const jid = rawJid || `${contactPhone}@s.whatsapp.net`;

  // Ignorar mensajes vacíos/en blanco — no son texto real del cliente
  // (suelen ser eventos internos de WhatsApp mal interpretados, como
  // confirmaciones de lectura o ecos), y si se procesan como si fueran
  // una respuesta real, pueden disparar una respuesta de IA fuera de
  // lugar mientras el flujo normal sigue ejecutándose en paralelo.
  if (!isImage && (!userMessage || !userMessage.trim())) {
    console.log(`[Baileys] Mensaje vacío/en blanco de ${contactPhone} — ignorado`);
    return;
  }

  if (await isCountryBlocked(userId, contactPhone)) {
    console.log(`[Baileys] 🚫 País bloqueado — ignorando mensaje de ${contactPhone}`);
    return;
  }

  let { data: conversation } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connectionId)
    .single();

  if (!conversation) {
    const { data: newConv } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(),
        user_id: userId,
        connection_id: connectionId,
        contact_phone: contactPhone,
        contact_name: contactName || contactPhone,
        status: 'active',
        unread_count: 1,
        flow_active: false,
        last_message: isImage ? '[Imagen]' : userMessage.slice(0, 100),
        last_message_at: new Date().toISOString()
      })
      .select()
      .single();
    conversation = newConv;
  } else if (contactName && contactName !== contactPhone && conversation.contact_name === conversation.contact_phone) {
    // Actualizar nombre si antes solo tenía el número
    await supabase.from('conversations').update({ contact_name: contactName }).eq('id', conversation.id);
  }

  if (!conversation) return;
  if (conversation.is_blocked) return;

  // Anuncio "Enviar mensaje" (Click to WhatsApp): guarda de qué anuncio vino (para Meta CAPI Business)
  try {
    const ctx = rawMsg?.message?.extendedTextMessage?.contextInfo || rawMsg?.message?.conversation?.contextInfo || null;
    const ad = ctx?.externalAdReply;
    if (ad && !conversation.ctwa_clid && (ad.ctwaClid || ad.sourceId)) {
      const datosAd = {
        ctwa_clid: ad.ctwaClid || null, ad_id: ad.sourceId || null, ad_source_url: ad.sourceUrl || null,
        ad_headline: ad.title || null, ad_image_url: ad.thumbnailUrl || null
      };
      await supabase.from('conversations').update(datosAd).eq('id', conversation.id);
      conversation = { ...conversation, ...datosAd };
    }
  } catch (e) { console.error('[Baileys] No se pudo guardar el origen del anuncio:', e.message); }

  // Guarda el jid exacto (puede ser @s.whatsapp.net o @lid) para que
  // el envío manual desde "Chat en Vivo" y otras funciones puedan
  // usar el identificador correcto más adelante, en vez de reconstruirlo
  // a lo bruto desde el número de teléfono (lo cual falla con @lid).
  if (conversation.last_jid !== jid) {
    supabase.from('conversations').update({ last_jid: jid }).eq('id', conversation.id).then(() => {}).catch(() => {});
  }

  updateProfilePicIfMissing(sock, jid, conversation.id, conversation.profile_pic_url);

  await saveMsg(conversation.id, isImage ? '[Imagen recibida]' : userMessage, 'inbound', isImage ? 'image' : 'text');
  if (!(await plans.botPermitido(userId))) return; // cuenta suspendida: se guarda pero el bot no responde
  if (conversation.manual_paused) return; // pausado desde el chat: se guarda pero el bot no responde

  // Antes de aplicar el apagado de IA o revisar si hay un flujo pausado,
  // chequeamos si el mensaje coincide con CUALQUIER disparador activo
  // (repetible o nuevo/no-repetible-nunca-ejecutado) — un disparador
  // SIEMPRE tiene prioridad y reactiva el flujo, sin importar si la IA
  // estaba apagada o si había una pausa activa esperando respuesta.
  const normalizedMsgEarly = userMessage.toLowerCase().trim();
  const { data: allActiveTriggersEarly } = await supabase
    .from('triggers')
    .select('*')
    .eq('user_id', userId)
    .eq('connection_id', connectionId)
    .eq('is_active', true);

  const earlyMatch = (allActiveTriggersEarly || []).find(t => {
    const kw = (t.keyword || '').toLowerCase().trim();
    return kw && (normalizedMsgEarly === kw || normalizedMsgEarly.includes(kw));
  });

  if (earlyMatch) {
    // Si NO es repetible, hay que revisar si ya se ejecutó antes para
    // este contacto — de ser así, NO es un evento de "activar el flujo",
    // es solo texto que coincide de casualidad, así que lo dejamos caer
    // al flujo normal de abajo (que sí respeta el apagado de IA y la pausa).
    let alreadyExecuted = false;
    if (!earlyMatch.is_repeatable) {
      const { count } = await supabase
        .from('trigger_executions')
        .select('*', { count: 'exact', head: true })
        .eq('trigger_id', earlyMatch.id)
        .eq('contact_phone', contactPhone);
      alreadyExecuted = count > 0;
    }

    if (!alreadyExecuted) {
      console.log(`[Baileys] Trigger "${earlyMatch.keyword}" coincide — reactiva el flujo, sin importar IA apagada o pausa activa`);

      await supabase.from('conversations').update({
        current_flow_id: null,
        current_node_id: null,
        tag: earlyMatch.tag || null,
        flow_active: true
      }).eq('id', conversation.id);

      try { await cancelFollowups(conversation.id); } catch (e) { console.error('[Baileys] Error cancelando seguimientos:', e.message); }

      await supabase.from('trigger_executions').insert({
        id: uuidv4(),
        trigger_id: earlyMatch.id,
        contact_phone: contactPhone,
        conversation_id: conversation.id,
        executed_at: new Date().toISOString()
      });

      await executeFlowBaileys(earlyMatch.flow_id, sock, jid, contactPhone, userMessage, conversation.id);
      return;
    }
  }

  // Recién aquí se aplica el apagado manual de IA — un disparador válido
  // ya habría reactivado el flujo y salido arriba, así que si llegamos
  // hasta acá con flow_active en false, es momento de quedarse en silencio.
  if (conversation.flow_active === false) {
    // El flujo fue desactivado (ej. después de una venta, o manualmente
    // con el botón IA) — el bot se queda en silencio, igual que en
    // webhook.js (API oficial).
    console.log(`[Baileys] Flujo desactivado para ${conversation.id} — bot no responde más`);
    return;
  }

  if (conversation.current_flow_id && conversation.current_node_id) {
    console.log(`[Baileys] Flujo pausado detectado en nodo: ${conversation.current_node_id}`);

    // Si el nodo pausado tiene "Activar otros flujos" activado, revisar
    // primero si el mensaje coincide con la palabra activadora de OTRO
    // flujo antes de tratarlo como respuesta al nodo actual.
    const { data: pausedFlowData } = await supabase
      .from('flows')
      .select('nodes')
      .eq('id', conversation.current_flow_id)
      .single();
    const pausedNode = (pausedFlowData?.nodes || []).find(n => n.id === conversation.current_node_id);

    if (pausedNode?.data?.triggerOtherFlows === true) {
      const otherTrigger = await checkOtherFlowTrigger(userId, connectionId, contactPhone, userMessage);
      if (otherTrigger) {
        console.log(`[Baileys] "Activar otros flujos" activo — trigger "${otherTrigger.keyword}" coincide, abandonando flujo pausado`);
        await supabase.from('conversations').update({
          current_flow_id: null,
          current_node_id: null
        }).eq('id', conversation.id);

        try { await cancelFollowups(conversation.id); } catch (e) { console.error('[Baileys] Error cancelando seguimientos:', e.message); }

        const { data: newFlow } = await supabase
          .from('flows')
          .select('nodes')
          .eq('id', otherTrigger.flow_id)
          .single();
        const startNode = (newFlow?.nodes || []).find(n => n.type === 'start');
        if (startNode) {
          await supabase.from('conversations').update({ tag: otherTrigger.tag || null, flow_active: true }).eq('id', conversation.id);
          await supabase.from('trigger_executions').insert({
            trigger_id: otherTrigger.id, contact_phone: contactPhone
          });
          await executeFlowBaileys(otherTrigger.flow_id, sock, jid, contactPhone, userMessage, conversation.id, startNode.id);
          return;
        }
      }
    }

    const handled = await continueFlowFromButtonBaileys(
      conversation.current_flow_id,
      conversation.current_node_id,
      userMessage,
      sock, jid, contactPhone,
      conversation.id
    );
    if (handled) return;

    // Está en medio de un flujo pausado (ya activado antes),
    // así que aquí sí es válido usar la IA como fallback.
    console.log(`[Baileys] IA responde duda mientras flujo sigue pausado`);
    await respondWithAIBaileys(userId, sock, jid, userMessage, conversation.id);
    return;
  }

  // Caso 1: el mensaje coincide con un trigger no-repetible que YA se
  // había ejecutado antes para este contacto (detectado arriba en
  // earlyMatch) → no es un evento de reactivación, así que aquí sí
  // respetamos el estado normal y respondemos con IA como fallback.
  if (earlyMatch) {
    console.log(`[Baileys] Trigger "${earlyMatch.keyword}" no repetible y ya ejecutado — usando IA fallback`);
    await respondWithAIBaileys(userId, sock, jid, userMessage, conversation.id);
    return;
  }

  // Caso 2: NO coincide con ningún trigger. Antes de callarse, se mira
  // si hay un flujo estándar configurado para esta conexión
  // (Configuración → Flujos estándar).
  const estandar = await flujosEstandar.resolver(userId, connectionId, conversation.id);
  if (estandar) {
    console.log(`[Baileys] Flujo estándar (${estandar.motivo}) ${estandar.flowId}`);
    await supabase.from('conversations').update({ flow_active: true }).eq('id', conversation.id);
    await executeFlowBaileys(estandar.flowId, sock, jid, contactPhone, userMessage, conversation.id);
    return;
  }

  // Solo respondemos con IA si esta conversación YA activó un
  // flujo antes (dijo la palabra clave en algún mensaje previo).
  // Si nunca la dijo, el bot se queda en silencio — no responde nada.
  const yaActivo = await hasActivatedFlowBaileys(conversation.id);

  if (!yaActivo) {
    console.log(`[Baileys] "${normalizedMsgEarly}" no coincide con ningún trigger y la conversación nunca activó un flujo — el bot NO responde`);
    return;
  }

  console.log(`[Baileys] "${normalizedMsgEarly}" no coincide con trigger, pero el flujo ya fue activado antes — usando IA fallback`);
  await respondWithAIBaileys(userId, sock, jid, userMessage, conversation.id);
}

// ════════════════════════════════════════════════════════════
// SESIÓN QR
// ════════════════════════════════════════════════════════════
const llamadasVivas = {};
async function registrarLlamadaEntrante(userId, connectionId, llamadas) {
  for (const c of llamadas || []) {
    if (c.isGroup || !c.id) continue;
    const telefono = String(c.from || '').split('@')[0].split(':')[0];
    if (c.status === 'offer') {
      llamadasVivas[c.id] = { inicio: Date.now(), aceptada: null };
      const { data: conv } = await supabase.from('conversations').select('id,contact_name,contact_phone')
        .eq('user_id', userId).eq('connection_id', connectionId).ilike('contact_phone', '%' + telefono.slice(-9)).limit(1).maybeSingle();
      await supabase.from('calls').insert({
        user_id: userId, connection_id: connectionId, conversation_id: conv?.id || null,
        contact_name: conv?.contact_name || null, contact_phone: conv?.contact_phone || telefono,
        direction: 'in', status: 'ongoing', wa_call_id: c.id, started_at: new Date().toISOString(),
      });
    } else if (c.status === 'accept') {
      if (llamadasVivas[c.id]) llamadasVivas[c.id].aceptada = Date.now();
      await supabase.from('calls').update({ status: 'answered' }).eq('wa_call_id', c.id).eq('user_id', userId);
    } else if (['reject', 'timeout', 'terminate'].includes(c.status)) {
      const v = llamadasVivas[c.id]; delete llamadasVivas[c.id];
      const dur = v && v.aceptada ? Math.round((Date.now() - v.aceptada) / 1000) : 0;
      const estado = v && v.aceptada ? 'answered' : (c.status === 'reject' ? 'rejected' : 'missed');
      await supabase.from('calls').update({ status: estado, duration_s: dur, ended_at: new Date().toISOString() }).eq('wa_call_id', c.id).eq('user_id', userId);
    }
  }
}

async function startQRSession(connectionId, userId) {
  // Evita que dos llamadas casi simultáneas (ej. doble clic en
  // "Conectar", o un reintento automático que se cruza con uno manual)
  // terminen creando DOS sockets activos para la misma conexión — eso
  // causaría que cada mensaje entrante se procese dos veces.
  if (connectingLocks[connectionId]) {
    console.log(`[Baileys] Ya hay una conexión en curso para ${connectionId}, se omite esta llamada duplicada`);
    return;
  }
  connectingLocks[connectionId] = true;

  try {
    console.log(`[Baileys] Iniciando sesión: ${connectionId}`);

    if (activeSessions[connectionId]) {
      try {
        activeSessions[connectionId].ev.removeAllListeners();
        activeSessions[connectionId].end();
      } catch (e) {}
      delete activeSessions[connectionId];
    }

    const sessionPath = getSessionPath(connectionId);
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['AriaBot', 'Chrome', '1.0.0']
    });

    activeSessions[connectionId] = sock;

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrBase64 = await QRCode.toDataURL(qr);
          await supabase.from('connections').update({ qr_code: qrBase64, qr_status: 'pending' }).eq('id', connectionId);
          console.log(`[Baileys] QR generado: ${connectionId}`);
        } catch (e) { console.error('[Baileys] Error QR:', e.message); }
      }

      if (connection === 'open') {
        const phoneNumber = sock.user?.id?.split(':')[0] || '';
        console.log(`[Baileys] ✅ Conectado: ${phoneNumber}`);
        await supabase.from('connections').update({
          qr_status: 'connected',
          qr_code: null,
          phone_number: phoneNumber,
          is_active: true
        }).eq('id', connectionId);
        delete connectingLocks[connectionId];
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(`[Baileys] Desconectado: ${statusCode}`);

        await supabase.from('connections').update({
          qr_status: shouldReconnect ? 'reconnecting' : 'disconnected',
          is_active: false
        }).eq('id', connectionId);

        delete activeSessions[connectionId];
        delete connectingLocks[connectionId];

        // WhatsApp bloqueó el número (403) o cerró la sesión (401): aviso al celular.
        if (statusCode === 403 || statusCode === DisconnectReason.loggedOut) {
          (async () => {
            try {
              const { data: c } = await supabase.from('connections').select('id, user_id, name, phone_number').eq('id', connectionId).maybeSingle();
              if (!c) return;
              const bloqueo = statusCode === 403;
              await require('../routes/push').enviarAviso(c.user_id, 'qr:' + statusCode + ':' + c.id + ':' + new Date().toISOString().slice(0, 13), {
                title: bloqueo ? '🚫 WhatsApp bloqueado' : '⚠️ WhatsApp desconectado',
                body: (bloqueo ? 'WhatsApp bloqueó ' : 'Se cerró la sesión de ') + (c.name || 'tu número') + (c.phone_number ? ' (' + c.phone_number + ')' : '') + (bloqueo ? '. Revísalo en Conexiones.' : '. Puede que WhatsApp lo haya bloqueado; vuelve a vincularlo en Conexiones.'),
                icon: '/icon-192.png', badge: '/icon-192.png', tag: 'nubify-qr-' + c.id, data: { url: '/connections' }
              });
            } catch (e) { console.error('[Push] Aviso de desconexión:', e.message); }
          })();
        }

        if (shouldReconnect) {
          setTimeout(() => startQRSession(connectionId, userId), 5000);
        }
      }
    });

    sock.ev.on('creds.update', saveCreds);
    // Central de Llamadas: registrar llamadas entrantes de WhatsApp
    sock.ev.on('call', (llamadas) => { registrarLlamadaEntrante(userId, connectionId, llamadas).catch(e => console.error('[Llamadas]', e.message)); });

    // WhatsApp envuelve las fotos "ver una vez" (view once) y las
    // enviadas con mensajes temporales/efímeros activados en un
    // contenedor distinto al normal (imageMessage directo). Si no se
    // desenvuelve, el bot no detecta que es una imagen y el mensaje
    // se descarta en silencio — el cliente manda una foto (ej. un
    // comprobante de pago) y nunca se guarda ni aparece en el chat.
    function unwrapWhatsAppMessage(message) {
      if (!message) return message;
      const wrapper =
        message.ephemeralMessage?.message ||
        message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message ||
        message.viewOnceMessageV2Extension?.message;
      return wrapper ? unwrapWhatsAppMessage(wrapper) : message;
    }

    // Visto (doble check azul): cuando el cliente lee un mensaje nuestro
    sock.ev.on('messages.update', async (updates) => {
      try {
        for (const u of updates || []) {
          if (!u?.key?.fromMe || !(u.update?.status >= 4)) continue;
          const jid = u.key.remoteJid || '';
          if (!jid || jid.includes('@g.us')) continue;
          const num = jid.replace(/@.*/, '').replace(/[^0-9]/g, '');
          const cuando = new Date().toISOString();
          const filtro = num ? `contact_phone.eq.${num},last_jid.eq.${jid}` : `last_jid.eq.${jid}`;
          await supabase.from('conversations').update({ contact_read_at: cuando }).eq('connection_id', connectionId).or(filtro);
        }
      } catch (e) { console.error('[Baileys] Error guardando visto:', e.message); }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        if (!msg.message) continue;

        const rawJid = msg.key.remoteJid || '';
        if (rawJid.includes('@g.us')) continue;

        // Se recuerda el último mensaje del cliente (para reaccionar o citarlo desde el flujo)
        if (msg.key.id) {
          const numUlt = rawJid.replace(/@.*/, '').replace(/[^0-9]/g, '');
          try {
            await supabase.from('conversations').update({ last_in_wa_id: msg.key.id }).eq('connection_id', connectionId)
              .or(numUlt ? `contact_phone.eq.${numUlt},last_jid.eq.${rawJid}` : `last_jid.eq.${rawJid}`);
          } catch (_) { }
        }

        // ── FIX: limpiar @lid y caracteres no numéricos ──────
        let contactPhone = rawJid
          .replace('@s.whatsapp.net', '')
          .replace('@lid', '')
          .replace(/[^0-9]/g, '');

        // Si el JID tiene formato @lid, intentar obtener número real del participant
        if (rawJid.includes('@lid')) {
          const participant = msg.key.participant || '';
          const cleaned = participant
            .replace('@s.whatsapp.net', '')
            .replace('@lid', '')
            .replace(/[^0-9]/g, '');
          if (cleaned) contactPhone = cleaned;
        }

        if (!contactPhone) continue;

        // Nombre real del contacto (pushName de WhatsApp)
        const contactName = msg.pushName || contactPhone;

        // Desenvolver el mensaje real (por si viene como "ver una vez"
        // o efímero) antes de leer su contenido/tipo.
        const innerMessage = unwrapWhatsAppMessage(msg.message);
        const normalizedMsg = innerMessage === msg.message ? msg : { ...msg, message: innerMessage };

        const userMessage =
          innerMessage.conversation ||
          innerMessage.extendedTextMessage?.text ||
          innerMessage.imageMessage?.caption || '';

        const isImage = !!innerMessage.imageMessage;

        console.log(`[Baileys] 📨 Mensaje de ${contactPhone} (${contactName}): "${userMessage}"${isImage ? ' [Imagen]' : ''}`);

        const queueKey = `${connectionId}:${contactPhone}`;

        const infoMedia = isImage ? null : tipoDeMediaQR(innerMessage);

        try {
          if (infoMedia) {
            // Audio, video, documento o sticker: se guarda para que se
            // pueda ver en Chat en Vivo, sin activar el flujo.
            await enqueueForContact(queueKey, () =>
              processIncomingMediaBaileys(connectionId, userId, contactPhone, normalizedMsg, infoMedia, contactName)
            );
          } else if (isImage) {
            // Las imágenes se procesan como posible comprobante de
            // pago, sin importar el estado del trigger/flujo actual.
            await enqueueForContact(queueKey, () =>
              processIncomingImageBaileys(connectionId, userId, sock, contactPhone, normalizedMsg, rawJid, contactName)
            );
          } else {
            await enqueueForContact(queueKey, () =>
              processBaileysMessage(connectionId, userId, sock, contactPhone, userMessage, isImage, normalizedMsg, rawJid, contactName)
            );
          }
        } catch (err) {
          console.error('[Baileys] Error procesando mensaje:', err.message);
        }
      }
    });

    return { success: true };
  } catch (err) {
    console.error('[Baileys] Error iniciando sesión:', err.message);
    delete connectingLocks[connectionId];
    return { success: false, error: err.message };
  }
}

async function getQRCode(connectionId) {
  const { data } = await supabase.from('connections').select('qr_code, qr_status, phone_number').eq('id', connectionId).single();
  return data;
}

async function closeQRSession(connectionId) {
  if (activeSessions[connectionId]) {
    try {
      activeSessions[connectionId].ev.removeAllListeners();
      await activeSessions[connectionId].logout();
    } catch (e) {}
    delete activeSessions[connectionId];
  }
  delete connectingLocks[connectionId];
  await supabase.from('connections').update({ qr_status: 'disconnected', qr_code: null, is_active: false }).eq('id', connectionId);
}

async function restoreActiveSessions() {
  try {
    const { data: qrConnections } = await supabase
      .from('connections')
      .select('id, user_id')
      .eq('connection_type', 'qr')
      .eq('qr_status', 'connected');

    if (!qrConnections?.length) {
      console.log('[Baileys] No hay sesiones QR para restaurar');
      return;
    }
    console.log(`[Baileys] Restaurando ${qrConnections.length} sesiones...`);
    for (const conn of qrConnections) {
      await startQRSession(conn.id, conn.user_id);
    }
  } catch (err) {
    console.error('[Baileys] Error restaurando sesiones:', err.message);
  }
}

// ════════════════════════════════════════════════════════════
// ENVÍO MANUAL (usado por el panel "Chat en Vivo" cuando el
// negocio le responde a un cliente a mano, no vía flujo)
// ════════════════════════════════════════════════════════════
async function sendManualTextBaileys(connectionId, contactPhone, text, conversationId, rawJid = null) {
  const sock = activeSessions[connectionId];
  if (!sock) {
    return { success: false, error: 'No hay una sesión de WhatsApp QR activa para esta conexión' };
  }
  const jid = rawJid || `${contactPhone}@s.whatsapp.net`;
  try {
    await sendRawTextBaileys(sock, jid, text);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ── Envío manual de un archivo (imagen/video/audio/documento) ──
// mediaType: 'image' | 'video' | 'audio' | 'document'
async function sendManualMediaBaileys(connectionId, contactPhone, mediaType, url, extra = {}, rawJid = null) {
  const sock = activeSessions[connectionId];
  if (!sock) {
    return { success: false, error: 'No hay una sesión de WhatsApp QR activa para esta conexión' };
  }
  const jid = rawJid || `${contactPhone}@s.whatsapp.net`;
  try {
    if (mediaType === 'image') {
      await sendImage(sock, jid, url, extra.caption || '', null);
    } else if (mediaType === 'video') {
      await sendVideoMsg(sock, jid, url, extra.caption || '', null);
    } else if (mediaType === 'audio') {
      // Las notas de voz grabadas en Chat en vivo deben avisar si fallan
      const esOgg = /\.ogg(\?|$)/i.test(url);
      if (esOgg) await sock.sendMessage(jid, { audio: { url }, mimetype: 'audio/ogg; codecs=opus', ptt: true });
      else await sendAudioMsg(sock, jid, url, null, !!extra.asVoiceNote);
    } else if (mediaType === 'document') {
      await sendDocumentMsg(sock, jid, url, extra.fileName || '', null);
    } else if (mediaType === 'sticker') {
      await sock.sendMessage(jid, { sticker: { url } });
    } else {
      return { success: false, error: `Tipo de archivo no soportado: ${mediaType}` };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = { startQRSession, getQRCode, closeQRSession, restoreActiveSessions, sendManualTextBaileys, sendManualMediaBaileys, executeFlowBaileys, activeSessions };