const express = require('express');
const router = express.Router();
const supabase = require('../models/supabase');
const {
  executeFlow, saveMessage, isCountryBlocked,
  checkOtherFlowTrigger, continueFlowFromButton, processIncomingImageCloud, processIncomingMediaCloud, respondWithAI, cancelFollowups, showTypingCloud
} = require('../services/flowEngine');
const { estaBloqueado: estaEnListaNegra } = require('./globalBlacklist');
const { manejarAlertaDeMeta } = require('../services/connectionStatus');
const { v4: uuidv4 } = require('uuid');
const plans = require('../services/plans');
const disparadores = require('../services/triggerMatch');
const flujosEstandar = require('../services/flujosEstandar');

// Crea (o actualiza el nombre de) el contacto en el CRM cada vez que
// alguien nuevo escribe — así "Contactos" se llena sola, sin que el
// usuario tenga que agregar a nadie a mano.
async function upsertContact(userId, phone, name) {
  try {
    await supabase.from('contacts').upsert(
      { user_id: userId, phone, name: name || phone, origin: 'WhatsApp' },
      { onConflict: 'user_id,phone', ignoreDuplicates: false }
    );
  } catch (e) {
    console.error('[Contactos] No se pudo crear/actualizar el contacto:', e.message);
  }
}

// ════════════════════════════════════════════════════════════
// COLA DE PROCESAMIENTO POR CONTACTO
// Cada mensaje entrante de Meta llega como una petición HTTP
// separada, sin ningún orden garantizado entre sí — sin esta cola,
// dos mensajes casi simultáneos del mismo cliente podrían procesarse
// en paralelo y mezclar sus respuestas. Se declara UNA sola vez a
// nivel de módulo (no dentro del handler, o se reiniciaría vacía en
// cada petición y no serviría de nada).
// ════════════════════════════════════════════════════════════
const contactProcessingQueues = {};

function enqueueForContact(queueKey, taskFn) {
  const previous = contactProcessingQueues[queueKey] || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => taskFn());
  contactProcessingQueues[queueKey] = next;
  return next;
}

// ── GET /webhook/whatsapp — verificación de Meta ─────────────
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.META_WEBHOOK_VERIFY_TOKEN) {
    console.log('[Webhook] Verificado por Meta ✓');
    return res.status(200).send(challenge);
  }
  console.warn('[Webhook] Verificación fallida');
  res.status(403).send('Forbidden');
});

// ════════════════════════════════════════════════════════════
// "Verificar gratuidad antes de bloquear"
// Meta informa en el estado de cada mensaje si lo cobra (pricing.billable). Si una respuesta libre
// (categoría "service", que debería ser gratis) llega marcada como cobrable y la conexión tiene
// activada la opción, el bot se detiene en esa conversación para no seguir generando cobros.
// Las plantillas y difusiones (marketing/utility) se cobran por diseño y NO se bloquean.
// ════════════════════════════════════════════════════════════
async function manejarEstadoMensaje(phoneNumberId, st) {
  const p = st?.pricing;
  if (!p || p.billable !== true || String(p.category || '') !== 'service') return;
  const { data: con } = await supabase.from('connections').select('id, verify_free_before_blocking').eq('phone_number_id', phoneNumberId).maybeSingle();
  if (!con || con.verify_free_before_blocking === false) return;
  const destino = st.recipient_id || st.recipient_user_id;
  if (!destino) return;
  const { data: conv } = await supabase.from('conversations').select('id, flow_active').eq('connection_id', con.id).eq('contact_phone', destino).maybeSingle();
  if (!conv) return;
  await supabase.from('conversations').update({ flow_active: false, paid_blocked_at: new Date().toISOString() }).eq('id', conv.id);
  await cancelFollowups(conv.id);
  console.log(`[Webhook] 💲 Meta marcó como cobrable una respuesta de servicio — bot detenido en ${conv.id}`);
}

// Visto (doble check azul): WhatsApp avisa cuando el cliente leyó; todo lo
// enviado hasta ese momento queda como leído en Chat en vivo.
async function recordarUltimoMensaje(phoneNumberId, contactPhone, waId) {
  const { data: cons } = await supabase.from('connections').select('id').eq('phone_number_id', phoneNumberId);
  const ids = (cons || []).map(c => c.id);
  if (!ids.length) return;
  await supabase.from('conversations').update({ last_in_wa_id: waId }).in('connection_id', ids).eq('contact_phone', contactPhone);
}

async function marcarLeido(phoneNumberId, st) {
  const destino = st.recipient_id || st.recipient_user_id;
  if (!destino) return;
  const { data: con } = await supabase.from('connections').select('id').eq('phone_number_id', phoneNumberId).maybeSingle();
  if (!con) return;
  const cuando = st.timestamp ? new Date(Number(st.timestamp) * 1000).toISOString() : new Date().toISOString();
  await supabase.from('conversations').update({ contact_read_at: cuando }).eq('connection_id', con.id).eq('contact_phone', destino).or(`contact_read_at.is.null,contact_read_at.lt.${cuando}`);
}

// ── POST /webhook/whatsapp — mensajes entrantes ──────────────
router.post('/whatsapp', async (req, res) => {
  // Responder 200 inmediatamente a Meta (requiere <5s)
  res.status(200).send('EVENT_RECEIVED');

  try {
    const body = JSON.parse(req.body.toString());
    if (body.object !== 'whatsapp_business_account') return;

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        // Avisos de Meta sobre la cuenta/número (bloqueo, restricción, calidad):
        // se atienden al instante para marcar el número en rojo en AriaBot.
        if (change.field === 'account_update' || change.field === 'phone_number_quality_update') {
          manejarAlertaDeMeta(entry.id, change).catch(e => console.error('[Webhook] Error atendiendo aviso de Meta:', e.message));
          continue;
        }
        if (change.field !== 'messages') continue;

        const value = change.value;
        const phoneNumberId = value.metadata?.phone_number_id;
        if (!phoneNumberId) continue;

        // Estados de los mensajes enviados (incluyen si Meta los cobra)
        for (const st of value.statuses || []) {
          manejarEstadoMensaje(phoneNumberId, st).catch(e => console.error('[Webhook] Error en estado de mensaje:', e.message));
          if (st.status === 'read') marcarLeido(phoneNumberId, st).catch(e => console.error('[Webhook] Error guardando visto:', e.message));
        }

        for (const msg of value.messages || []) {
          // Desde el 31 de marzo de 2026, si el cliente activó "nombres
          // de usuario" en WhatsApp (para ocultar su número), Meta ya
          // no manda "from" — manda "from_user_id" con un identificador
          // especial (BSUID, ej. "PE.1733311707727685") en su lugar.
          // Igual sirve para identificar la conversación y responder,
          // solo que no es un número de teléfono real.
          const contactPhone = msg.from || msg.from_user_id;
          const queueKey = `${phoneNumberId}:${contactPhone}`;

          if (!contactPhone) {
            console.error('[Webhook] ⚠️ contactPhone vino vacío — mensaje completo:', JSON.stringify(msg));
            continue;
          }

          // Se recuerda el último mensaje del cliente (para reaccionar o citarlo desde el flujo)
          if (msg.id) await recordarUltimoMensaje(phoneNumberId, contactPhone, msg.id).catch(() => {});

          if (msg.type === 'image') {
            enqueueForContact(queueKey, () => processIncomingImageMessage(phoneNumberId, contactPhone, msg)).catch(err => {
              console.error('[Webhook] Error procesando imagen:', err.message);
            });
            continue;
          }

          if (['sticker', 'audio', 'document', 'video'].includes(msg.type)) {
            enqueueForContact(queueKey, () => processIncomingMediaMessage(phoneNumberId, contactPhone, msg, msg.type)).catch(err => {
              console.error(`[Webhook] Error procesando ${msg.type}:`, err.message);
            });
            continue;
          }

          if (msg.type !== 'text' && msg.type !== 'interactive') continue;

          const userMessage = msg.type === 'text'
            ? msg.text?.body || ''
            : msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '';

          if (!userMessage || !userMessage.trim()) continue;

          console.log(`[Webhook] Mensaje de ${contactPhone}: "${userMessage}"`);

          // Meta manda el nombre real del perfil de WhatsApp en un
          // arreglo aparte ("contacts"), no dentro del mensaje mismo.
          const contactInfo = (value.contacts || []).find(c => c.wa_id === contactPhone) || value.contacts?.[0];
          const profileName = contactInfo?.profile?.name || null;

          // Si el mensaje viene de un clic en un anuncio "Enviar mensaje"
          // (Click to WhatsApp), Meta manda este dato en el primer mensaje.
          const referral = msg.referral
            ? {
                ad_id: msg.referral.source_id || null,
                ctwa_clid: msg.referral.ctwa_clid || null,
                source_url: msg.referral.source_url || null,
                headline: msg.referral.headline || null,
                image_url: msg.referral.image_url || msg.referral.thumbnail_url || null
              }
            : null;

          enqueueForContact(queueKey, () => processIncomingMessage(phoneNumberId, contactPhone, userMessage, msg.id, referral, profileName)).catch(err => {
            console.error('[Webhook] Error procesando mensaje:', err.stack || err.message);
          });
        }
      }
    }
  } catch (err) {
    console.error('[Webhook] Error parseando body:', err.message);
  }
});

// ════════════════════════════════════════════════════════════
// Procesar imagen entrante (posible comprobante de pago)
// ════════════════════════════════════════════════════════════
async function processIncomingImageMessage(phoneNumberId, contactPhone, msg) {
  const { data: connection } = await supabase
    .from('connections')
    .select('*')
    .eq('phone_number_id', phoneNumberId)
    .eq('is_active', true)
    .single();

  if (!connection) return;
  const userId = connection.user_id;

  if (await isCountryBlocked(userId, contactPhone)) {
    console.log(`[Webhook] 🚫 País bloqueado — ignorando imagen de ${contactPhone}`);
    return;
  }

  let { data: conversation } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connection.id)
    .single();

  if (!conversation) {
    const { data: newConv } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(), user_id: userId, connection_id: connection.id,
        contact_phone: contactPhone, contact_name: contactPhone,
        status: 'active', unread_count: 1, flow_active: false,
        last_message: '[Imagen]', last_message_at: new Date().toISOString()
      })
      .select().single();
    conversation = newConv;
    upsertContact(userId, contactPhone, contactPhone);
  }
  const mediaId = msg.image?.id;
  if (!mediaId) return;

  await processIncomingImageCloud(connection, contactPhone, mediaId, conversation.id);
}

// Sticker, audio, documento (PDF, etc) y video entrantes — antes se
// descartaban por completo sin guardar nada. Ahora se guardan en la
// conversación (con su archivo) para que el agente los vea, igual
// que ya pasaba con las imágenes.
const ETIQUETAS_MEDIA = { sticker: '[Sticker]', audio: '[Audio]', document: '[Documento]', video: '[Video]' };
async function processIncomingMediaMessage(phoneNumberId, contactPhone, msg, tipo) {
  const { data: connection } = await supabase
    .from('connections')
    .select('*')
    .eq('phone_number_id', phoneNumberId)
    .eq('is_active', true)
    .single();

  if (!connection) return;
  const userId = connection.user_id;

  if (await isCountryBlocked(userId, contactPhone)) {
    console.log(`[Webhook] 🚫 País bloqueado — ignorando ${tipo} de ${contactPhone}`);
    return;
  }

  let { data: conversation } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connection.id)
    .single();

  if (!conversation) {
    const { data: newConv } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(), user_id: userId, connection_id: connection.id,
        contact_phone: contactPhone, contact_name: contactPhone,
        status: 'active', unread_count: 1, flow_active: false,
        last_message: ETIQUETAS_MEDIA[tipo] || `[${tipo}]`, last_message_at: new Date().toISOString()
      })
      .select().single();
    conversation = newConv;
    upsertContact(userId, contactPhone, contactPhone);
  }

  const mediaId = msg[tipo]?.id;
  if (!mediaId) return;
  // WhatsApp solo manda el nombre original del archivo en documentos
  // (ej. "Comprobante.pdf") — en audio/video/sticker no existe ese dato.
  const nombreOriginal = msg[tipo]?.filename || null;

  await processIncomingMediaCloud(connection, contactPhone, mediaId, conversation.id, tipo, nombreOriginal);
}

// ════════════════════════════════════════════════════════════
// Lógica principal: recibe msg → busca trigger → ejecuta flujo
// ════════════════════════════════════════════════════════════
async function processIncomingMessage(phoneNumberId, contactPhone, userMessage, messageId, referral = null, profileName = null) {
  // 1. Buscar la conexión por phone_number_id
  const { data: connection } = await supabase
    .from('connections')
    .select('*')
    .eq('phone_number_id', phoneNumberId)
    .eq('is_active', true)
    .single();

  if (!connection) {
    console.warn(`[Webhook] No se encontró conexión para phoneNumberId: ${phoneNumberId}`);
    return;
  }

  const userId = connection.user_id;

  // Mostrar "escribiendo..." de inmediato, apenas se confirma la
  // conexión — así el cliente ve la reacción del bot al instante,
  // mientras se procesa el resto en segundo plano.
  showTypingCloud(phoneNumberId, connection.access_token, messageId).catch(() => {});

  // 1.5 Bloqueo por país — ni se guarda ni activa flujos
  if (await isCountryBlocked(userId, contactPhone)) {
    console.log(`[Webhook] 🚫 País bloqueado — ignorando mensaje de ${contactPhone}`);
    return;
  }

  // 2. Obtener o crear conversación
  let { data: conversation } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_phone', contactPhone)
    .eq('connection_id', connection.id)
    .single();

  if (!conversation) {
    if (referral) {
      console.log(`[Webhook] 📢 Conversación iniciada desde anuncio: ad_id=${referral.ad_id}, ctwa_clid=${referral.ctwa_clid ? 'sí' : 'no'}`);
    }
    const { data: newConv, error: insertError } = await supabase
      .from('conversations')
      .insert({
        id: uuidv4(),
        user_id: userId,
        connection_id: connection.id,
        contact_phone: contactPhone,
        contact_name: profileName || contactPhone,
        status: 'active',
        unread_count: 1,
        flow_active: false,
        ad_id: referral?.ad_id || null,
        ctwa_clid: referral?.ctwa_clid || null,
        ad_source_url: referral?.source_url || null,
        ad_headline: referral?.headline || null,
        ad_image_url: referral?.image_url || null,
        last_message: userMessage.slice(0, 100),
        last_message_at: new Date().toISOString()
      })
      .select()
      .single();

    if (insertError) {
      console.error('[Webhook] Error creando la conversación:', insertError.message);
      return;
    }
    conversation = newConv;
    upsertContact(userId, contactPhone, profileName || contactPhone);
    // Tope diario de clientes nuevos automatizados (plan de US$19 y prueba gratuita)
    if (await plans.pasoTopeDiario(userId, newConv.id)) conversation = { ...newConv, daily_limit_blocked: true };
  }

  // 3. Guardar mensaje entrante
  await saveMessage(conversation.id, userMessage, 'inbound');

  // Chat bloqueado manualmente: el mensaje queda guardado, pero el bot no responde.
  if (conversation.is_blocked) {
    console.log(`[Webhook] 🚫 Chat bloqueado — sin respuesta del bot (${conversation.id})`);
    return;
  }
  // Pausado a mano desde el chat: el mensaje queda guardado, pero el bot no responde.
  if (conversation.manual_paused) { console.log(`[Webhook] ⏸ Chat pausado — sin respuesta del bot (${conversation.id})`); return; }
  // Cuenta suspendida (prueba terminada o plan vencido): el mensaje queda guardado, pero el bot no responde.
  if (!(await plans.botPermitido(userId))) {
    console.log(`[Webhook] ⏸ Cuenta suspendida — mensaje guardado sin respuesta del bot (user ${userId})`);
    return;
  }
  // Cliente nuevo que pasó el tope diario de hoy: se guarda y se atiende a mano.
  if (conversation.daily_limit_blocked && plans.esDeHoyLima(conversation.created_at)) {
    console.log(`[Webhook] ⏸ Tope diario del plan alcanzado — sin bot para ${contactPhone}`);
    return;
  }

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
    .eq('connection_id', connection.id)
    .eq('is_active', true);

  let earlyMatch = (allActiveTriggersEarly || []).find(t =>
    !disparadores.esComodin(t) && disparadores.coincide(t, userMessage)
  );

  // Lista Negra Global — si este usuario activó la protección y el
  // número está reportado por fraude (por cualquier cuenta de
  // AriaBot), no se le dispara ningún flujo automático.
  if (earlyMatch) {
    try {
      if (await estaEnListaNegra(userId, contactPhone)) {
        console.log(`[Webhook] ${contactPhone} está en la Lista Negra Global — no se dispara el flujo.`);
        earlyMatch = null;
      }
    } catch (e) {
      console.error('[Webhook] Error revisando la Lista Negra Global:', e.message);
    }
  }

  if (earlyMatch) {
    // Si NO es repetible, hay que revisar si ya se ejecutó antes para
    // este contacto — de ser así, NO es un evento de "activar el flujo",
    // es solo texto que coincide de casualidad, así que lo dejamos caer
    // al flujo normal de abajo (que sí respeta el apagado de IA y la pausa).
    const alreadyExecuted = !(await disparadores.puedeDispararse(earlyMatch, contactPhone));

    if (!alreadyExecuted) {
      console.log(`[Webhook] Trigger "${earlyMatch.keyword}" coincide — reactiva el flujo, sin importar IA apagada o pausa activa`);

      await supabase.from('conversations').update({
        current_flow_id: null,
        current_node_id: null,
        tag: earlyMatch.tag || null,
        flow_active: true
      }).eq('id', conversation.id);

      try { await cancelFollowups(conversation.id); } catch (e) { console.error('[Webhook] Error cancelando seguimientos:', e.message); }

      await supabase.from('trigger_executions').insert({
        id: uuidv4(),
        trigger_id: earlyMatch.id,
        contact_phone: contactPhone,
        conversation_id: conversation.id,
        executed_at: new Date().toISOString()
      });

      await executeFlow(earlyMatch.flow_id, contactPhone, userMessage, connection, conversation.id);
      return;
    }
  }

  // Recién aquí se aplica el apagado manual de IA — un disparador válido
  // ya habría reactivado el flujo y salido arriba, así que si llegamos
  // hasta acá con flow_active en false, es momento de quedarse en silencio.
  if (conversation.flow_active === false) {
    // El botón "IA" está apagado para esta conversación — el negocio
    // responde manualmente, el bot se queda en silencio (igual que en QR).
    console.log(`[Webhook] IA desactivada para ${conversation.id} — bot no responde`);
    return;
  }

  // 3.5 ¿Hay un flujo pausado esperando respuesta en esta conversación?
  if (conversation.current_flow_id && conversation.current_node_id) {
    console.log(`[Webhook] Flujo pausado detectado en nodo: ${conversation.current_node_id}`);

    const { data: pausedFlowData } = await supabase
      .from('flows')
      .select('nodes')
      .eq('id', conversation.current_flow_id)
      .single();
    const pausedNode = (pausedFlowData?.nodes || []).find(n => n.id === conversation.current_node_id);

    if (pausedNode?.data?.triggerOtherFlows === true) {
      const otherTrigger = await checkOtherFlowTrigger(userId, connection.id, contactPhone, userMessage);
      if (otherTrigger) {
        console.log(`[Webhook] "Activar otros flujos" activo — trigger "${otherTrigger.keyword}" coincide`);
        await supabase.from('conversations').update({ current_flow_id: null, current_node_id: null }).eq('id', conversation.id);
        try { await cancelFollowups(conversation.id); } catch (e) { console.error('[Webhook] Error cancelando seguimientos:', e.message); }

        const { data: newFlow } = await supabase.from('flows').select('nodes').eq('id', otherTrigger.flow_id).single();
        const startNode = (newFlow?.nodes || []).find(n => n.type === 'start');
        if (startNode) {
          await supabase.from('conversations').update({ tag: otherTrigger.tag || null, flow_active: true }).eq('id', conversation.id);
          await supabase.from('trigger_executions').insert({ trigger_id: otherTrigger.id, contact_phone: contactPhone });
          await executeFlow(otherTrigger.flow_id, contactPhone, userMessage, connection, conversation.id, startNode.id);
          return;
        }
      }
    }

    const handled = await continueFlowFromButton(
      conversation.current_flow_id,
      conversation.current_node_id,
      userMessage,
      connection, contactPhone,
      conversation.id
    );
    if (handled) return;

    console.log(`[Webhook] IA responde duda mientras flujo sigue pausado`);
    // Antes esto llamaba a la IA sin ningún contexto del nodo pausado
    // (sin el precio, sin los números de pago, nada) — por eso a veces
    // la IA inventaba placeholders como "[inserta el número aquí]" en
    // vez del número real. Ahora sí le pasamos el mismo contexto del
    // nodo que ya estaba esperando la respuesta del cliente.
    await respondWithAI(userId, connection, contactPhone, userMessage, conversation.id, pausedNode?.data?.ai_config_id, pausedNode?.data?.context);
    return;
  }

  // 4. El trigger ya se buscó arriba (earlyMatch), antes del apagado de
  // IA y de la pausa. Si llegamos hasta acá con un earlyMatch, es porque
  // era no-repetible y ya se había ejecutado antes → usamos IA fallback.
  if (earlyMatch) {
    console.log(`[Webhook] Trigger "${earlyMatch.keyword}" no repetible y ya ejecutado — usando IA fallback`);
    await respondWithAI(userId, connection, contactPhone, userMessage, conversation.id);
    return;
  }

  // 5. Flujos estándar (Configuración → Flujos estándar). Fuera del
  // horario de atención gana incluso al comodín: para eso se configura.
  const estandar = await flujosEstandar.resolver(userId, connection.id, conversation.id);
  if (estandar && estandar.motivo === 'fuera_de_horario') {
    console.log(`[Webhook] Fuera del horario de atención — flujo estándar ${estandar.flowId}`);
    await executeFlow(estandar.flowId, contactPhone, userMessage, connection, conversation.id);
    return;
  }

  // 6. Ningún trigger específico coincidió — buscar flujo default (catch-all)
  const { data: allTriggersForDefault } = await supabase
    .from('triggers')
    .select('*, flows(id, nodes, edges, is_active)')
    .eq('user_id', userId)
    .eq('connection_id', connection.id)
    .eq('is_active', true);

  const defaultTrigger = allTriggersForDefault?.length
    ? await disparadores.buscarComodin(allTriggersForDefault, contactPhone)
    : null;

  // Sin comodín, todavía puede tocar un flujo estándar.
  if (!defaultTrigger) {
    if (estandar) {
      console.log(`[Webhook] Flujo estándar (${estandar.motivo}) ${estandar.flowId}`);
      await executeFlow(estandar.flowId, contactPhone, userMessage, connection, conversation.id);
      return;
    }
    console.log(`[Webhook] Sin coincidencia para: "${normalizedMsgEarly}"`);
    return;
  }

  // 7. Ejecutar flujo default
  await executeFlow(
    defaultTrigger.flow_id,
    contactPhone,
    userMessage,
    connection,
    conversation.id
  );
}

module.exports = router;
