// Herramientas MCP para crear y editar flujos completos desde Claude (u otro cliente MCP).
// El cliente describe los bloques con nombres simples; aquí se convierten al
// formato que ejecuta el motor de flujos y que abre el editor del panel.
const { v4: uuidv4 } = require('uuid');
const supabase = require('../models/supabase');

const TIPOS = {
  inicio: 'start', mensaje: 'content', menu: 'menu', esperar_respuesta: 'wait', etiquetas: 'tag',
  condicional: 'condition', intervalo: 'delay', controlador_chat: 'chat_status', kanban: 'kanban',
  venta: 'sale', integracion_http: 'http', distribuidor: 'split', notificacion: 'notification',
  conexion_flujo: 'activate', bloque_ia: 'ai', pago: 'payment', pix: 'pix', carrusel: 'carousel',
  departamento: 'department', manipulador: 'field_op', llamar: 'call', kie: 'kie', template: 'template'
};

const GUIA = `CÓMO DESCRIBIR UN FLUJO
- bloques: lista de { id (texto corto y único, ej. "b1"), tipo, titulo?, ...campos del tipo }.
- conexiones: lista de { desde: id, hacia: id, salida? }. "salida" es la salida del bloque de origen (si el bloque tiene varias).
- El bloque "inicio" se agrega solo si no lo pones; conéctalo al primer bloque (desde: "inicio").
- Variables en textos: {full_name}, {first_name}, {phone_number}, {ai.response}, {gateway.payment_code}, {comprovante.valor}, campos personalizados {mi_campo}.

TIPOS Y CAMPOS
- mensaje: items: [{type:"text", text, typing?(seg)}, {type:"image", url, caption?}, {type:"video", url, caption?}, {type:"audio", url, ptt?:true} o {type:"audio", tts:{text, voice?, model?:"v2"}} (voz ElevenLabs), {type:"doc", url, fileName}, {type:"interval", seconds}]. Una sola salida.
- menu: mode:"list"|"buttons", body, button (texto del botón de la lista), footer?, options:[{id, title, description?}], timeout_seconds?, field? (campo donde guardar la elección). Salidas: "o"+id de cada opción, y "timeout".
- esperar_respuesta: message? (se envía antes de esperar), field? (guarda la respuesta), timeout_seconds (0 = sin límite), forever?, buffer?, bufferSeconds?, react?, emoji?. Salidas: "main" (respondió) y "timeout".
- etiquetas: add:[nombres], remove:[nombres].
- condicional: mode:"all"|"any", conditions:[{kind:"message", op:"has"|"eq"|"starts"|"nhas"|"any", val}], {kind:"tag", tag, rule?:"neq"} (tiene / no tiene la etiqueta), {kind:"hour", hour, rule:"after"|"before"}, {kind:"dow", day (0=domingo)}, {kind:"f:<campo>", op, val}. Salidas: "true" y "false".
- intervalo: seconds (espera). Para días/horarios: kind:"date"|"hours", date, schedule.
- controlador_chat: status:"espera"|"atencion"|"resueltos".
- venta: amount (número o variable), currency ("PEN","USD"... o variable), client?, product_name?, utmify? (id de integración UTMify).
- integracion_http: url, method:"GET"|"POST"|"PUT", headers?{}, body?{}, map?[{field, path}]. Salidas: "success" y "failure".
- distribuidor: weights:{"oA":1,"oB":1}, roundRobin?:true. Salidas: las claves de weights ("oA","oB").
- notificacion: phone (con código de país), message.
- conexion_flujo: flowId (id de otro flujo).
- bloque_ia: block:"ia", provider:"gpt"|"gemini"|"nubify", model?, prompt (comportamiento), message? (por defecto {last_user_message}), save_field?:"ai.response", auto_send?:true, context?:true. Salidas: "success" y "failure".
- pago: gateway:"xpag", currency:"BRL"|"MXN"..., value, noAmount?, name?, phone?. Salidas: "charge_created", "payment_approved", "payment_expired", "error".
- pix: key_type, key, name, amount, text.
- carrusel: intro, cards:[{text, image, buttons:[{id, type:"reply"|"url", title, url?}]}]. Salidas: "b"+id de cada botón de respuesta.
- departamento: departmentId. manipulador: field, op:"set_value"|"add"|"subtract", value.
- llamar: ring_seconds (1-15), audio_url?. kie: kind:"audio"|"image"|"music"|"video", prompt.
- template: template_name, language. Salidas: "main" y "timeout".

ACTIVADOR (qué mensaje del cliente inicia el flujo)
- activador: { tipo:"contiene"|"exacto"|"empieza"|"cualquiera", frases:[...] }. Sin activador, el flujo solo se inicia desde otro flujo.`;

const NOMBRES = { inicio: 'Inicio', mensaje: 'Mensaje', menu: 'Menú', esperar_respuesta: 'Esperar respuesta', etiquetas: 'Etiquetas', condicional: 'Condicional', intervalo: 'Intervalo inteligente', controlador_chat: 'Controlador de chat', kanban: 'Kanban', venta: 'Venta aprobada', integracion_http: 'Integración', distribuidor: 'Distribuidor', notificacion: 'Notificación', conexion_flujo: 'Conexión de flujo', bloque_ia: 'Bloque de IA', pago: 'Pago', pix: 'Botón PIX', carrusel: 'Carrusel', departamento: 'Departamento', manipulador: 'Manipulador', llamar: 'Llamar', kie: 'Integración Kie.ai', template: 'Template WhatsApp' };
const corto = () => Math.random().toString(36).slice(2, 8);

/** Bloques simples → nodos del motor, con posiciones en columnas según la profundidad. */
function construir(bloques = [], conexiones = []) {
  const pre = corto();
  const lista = Array.isArray(bloques) ? [...bloques] : [];
  if (!lista.some(b => (b.tipo || b.type) === 'inicio' || (b.tipo || b.type) === 'start')) lista.unshift({ id: 'inicio', tipo: 'inicio' });
  const ids = {};
  for (const b of lista) ids[String(b.id)] = `${pre}_${String(b.id).replace(/[^\w-]/g, '')}`;
  const errores = [];
  const nodos = lista.map(b => {
    const tipoSimple = String(b.tipo || b.type || '').toLowerCase();
    const tipo = TIPOS[tipoSimple] || (Object.values(TIPOS).includes(tipoSimple) ? tipoSimple : null);
    if (!tipo) { errores.push(`Tipo desconocido "${b.tipo}" en el bloque ${b.id}`); return null; }
    const { id, tipo: _t, type: _ty, titulo, ...datos } = b;
    if (tipo === 'ai' && tipoSimple === 'bloque_ia') datos.block = 'ia';
    if (tipo === 'ai' && datos.block === 'ia') datos.ui = { prov: datos.provider || 'gpt', model: datos.model || '', prompt: datos.prompt || '', msg: datos.message || '', save: datos.save_field || 'ai.response', auto: datos.auto_send === true, ctx: datos.context === true, ...(datos.ui || {}) };
    return { id: ids[String(id)], type: tipo, position: { x: 0, y: 0 }, data: { label: titulo || b.label || NOMBRES[tipoSimple] || tipoSimple, ...datos } };
  }).filter(Boolean);
  const aristas = (Array.isArray(conexiones) ? conexiones : []).map(c => {
    const s = ids[String(c.desde ?? c.source)], t = ids[String(c.hacia ?? c.target)];
    if (!s || !t) { errores.push(`Conexión inválida ${c.desde} → ${c.hacia}`); return null; }
    const salida = c.salida ?? c.sourceHandle;
    return { id: `xy-edge__${s}-${t}-${corto()}`, type: 'deletable', source: s, target: t, animated: true, ...(salida ? { sourceHandle: String(salida) } : {}) };
  }).filter(Boolean);
  // Posiciones: profundidad desde el inicio (BFS) en columnas de 380px
  const inicio = nodos.find(n => n.type === 'start');
  const nivel = {}; if (inicio) { nivel[inicio.id] = 0; const cola = [inicio.id]; while (cola.length) { const a = cola.shift(); for (const e of aristas.filter(x => x.source === a)) if (nivel[e.target] == null) { nivel[e.target] = nivel[a] + 1; cola.push(e.target); } } }
  const porNivel = {};
  for (const n of nodos) { const l = nivel[n.id] ?? (Math.max(0, ...Object.values(nivel)) + 1); porNivel[l] = (porNivel[l] || 0) + 1; n.position = { x: 80 + l * 380, y: 80 + (porNivel[l] - 1) * 260 }; }
  return { nodos, aristas, errores };
}

const MATCH = { contiene: 'contains', exacto: 'exact', empieza: 'starts_with', cualquiera: 'any' };
async function guardarActivador(userId, flowId, act) {
  if (!act) return null;
  const tipo = MATCH[act.tipo] || 'contains';
  const frases = (act.frases || []).map(f => String(f).trim()).filter(Boolean);
  if (tipo !== 'any' && !frases.length) return 'El activador necesita al menos una frase.';
  const { data: cons } = await supabase.from('connections').select('id').eq('user_id', userId);
  const conexiones = (cons || []).map(c => c.id);
  if (!conexiones.length) return 'No hay números de WhatsApp conectados: el activador no se guardó.';
  await supabase.from('triggers').delete().eq('flow_id', flowId).eq('user_id', userId);
  const filas = conexiones.map(connection_id => ({ id: uuidv4(), user_id: userId, name: act.nombre || 'Inicio', keyword: tipo === 'any' ? '*' : frases[0].toLowerCase(), phrases: tipo === 'any' ? null : frases, match_type: tipo, case_sensitive: false, cooldown_seconds: 0, flow_id: flowId, connection_id, is_repeatable: true, is_active: true }));
  const { error } = await supabase.from('triggers').insert(filas);
  return error ? 'No se pudo guardar el activador: ' + error.message : null;
}

const texto = o => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }] });

function registrar(server, userId, z) {
  server.registerTool('guia_de_bloques', {
    title: 'Guía para armar flujos',
    description: 'Explica los tipos de bloque, sus campos y sus salidas. Léela antes de usar crear_flujo o editar_flujo.',
    inputSchema: {}
  }, async () => texto(GUIA));

  server.registerTool('listar_flujos', {
    title: 'Listar flujos', description: 'Devuelve los flujos de la cuenta con su id, nombre, si están activos y cuántos bloques tienen.',
    inputSchema: { limite: z.number().min(1).max(100).default(50) }
  }, async ({ limite }) => {
    const { data } = await supabase.from('flows').select('id, name, is_active, nodes, updated_at').eq('user_id', userId).order('updated_at', { ascending: false }).limit(limite);
    return texto((data || []).map(f => ({ id: f.id, nombre: f.name, activo: f.is_active, bloques: (f.nodes || []).length, actualizado: f.updated_at })));
  });

  server.registerTool('ver_flujo', {
    title: 'Ver un flujo', description: 'Devuelve los bloques y conexiones de un flujo (formato del motor).',
    inputSchema: { flujo_id: z.string() }
  }, async ({ flujo_id }) => {
    const { data: f } = await supabase.from('flows').select('id, name, is_active, nodes, edges').eq('id', flujo_id).eq('user_id', userId).maybeSingle();
    if (!f) return texto('No encontré ese flujo.');
    const { data: tr } = await supabase.from('triggers').select('name, phrases, match_type').eq('flow_id', flujo_id).limit(1);
    return texto({ id: f.id, nombre: f.name, activo: f.is_active, activador: tr?.[0] || null,
      bloques: (f.nodes || []).map(n => ({ id: n.id, tipo: n.type, datos: n.data })),
      conexiones: (f.edges || []).map(e => ({ desde: e.source, hacia: e.target, salida: e.sourceHandle || null })) });
  });

  const esquemaFlujo = {
    bloques: z.array(z.record(z.string(), z.any())).describe('Lista de bloques: { id, tipo, titulo?, ...campos }. Ver guia_de_bloques.'),
    conexiones: z.array(z.object({ desde: z.string(), hacia: z.string(), salida: z.string().optional() })).default([]),
    activador: z.object({ tipo: z.enum(['contiene', 'exacto', 'empieza', 'cualquiera']).default('contiene'), frases: z.array(z.string()).default([]), nombre: z.string().optional() }).optional()
  };

  server.registerTool('crear_flujo', {
    title: 'Crear un flujo completo',
    description: 'Crea un flujo entero de WhatsApp (bloques, conexiones y activador). Nace pausado salvo que pidas activo=true. Usa guia_de_bloques para los campos.',
    inputSchema: { nombre: z.string().min(1), descripcion: z.string().optional(), activo: z.boolean().default(false), ...esquemaFlujo }
  }, async ({ nombre, descripcion, activo, bloques, conexiones, activador }) => {
    const { nodos, aristas, errores } = construir(bloques, conexiones);
    if (errores.length) return texto({ ok: false, errores });
    const id = uuidv4();
    const { error } = await supabase.from('flows').insert({ id, user_id: userId, name: nombre.slice(0, 120), description: descripcion || null, nodes: nodos, edges: aristas, is_active: activo === true });
    if (error) return texto({ ok: false, error: error.message });
    const aviso = await guardarActivador(userId, id, activador);
    console.log(`[MCP] Flujo creado: ${nombre} (${nodos.length} bloques)`);
    return texto({ ok: true, flujo_id: id, bloques: nodos.length, conexiones: aristas.length, activo: activo === true, ...(aviso ? { aviso } : {}), nota: 'Ábrelo en Flujos del panel para verlo y ajustarlo.' });
  });

  server.registerTool('editar_flujo', {
    title: 'Editar un flujo',
    description: 'Cambia el nombre, lo activa o pausa, reemplaza todos sus bloques y conexiones, o cambia su activador. Solo se cambia lo que envíes.',
    inputSchema: { flujo_id: z.string(), nombre: z.string().optional(), activo: z.boolean().optional(),
      bloques: esquemaFlujo.bloques.optional(), conexiones: esquemaFlujo.conexiones.optional(), activador: esquemaFlujo.activador }
  }, async ({ flujo_id, nombre, activo, bloques, conexiones, activador }) => {
    const { data: f } = await supabase.from('flows').select('id').eq('id', flujo_id).eq('user_id', userId).maybeSingle();
    if (!f) return texto('No encontré ese flujo.');
    const cambios = { updated_at: new Date().toISOString() };
    if (nombre) cambios.name = nombre.slice(0, 120);
    if (activo !== undefined) cambios.is_active = activo;
    if (bloques) { const r = construir(bloques, conexiones || []); if (r.errores.length) return texto({ ok: false, errores: r.errores }); cambios.nodes = r.nodos; cambios.edges = r.aristas; }
    const { error } = await supabase.from('flows').update(cambios).eq('id', flujo_id).eq('user_id', userId);
    if (error) return texto({ ok: false, error: error.message });
    const aviso = activador ? await guardarActivador(userId, flujo_id, activador) : null;
    return texto({ ok: true, ...(aviso ? { aviso } : {}) });
  });
}

module.exports = { registrar, construir, GUIA };
