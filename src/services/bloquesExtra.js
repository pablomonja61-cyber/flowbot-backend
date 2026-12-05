/* Lo que hace funcionar por dentro los bloques nuevos del editor:
 * variables del flujo, Integración HTTP con mapeo, Kie.ai, Bloque de IA,
 * Intervalo inteligente, Distribuidor y lo que pasa al responder en
 * "Esperar respuesta". Lo usan los dos motores a través de bloquesFlujo.js. */

const axios = require('axios');
const supabase = require('../models/supabase');

const dormir = ms => new Promise(r => setTimeout(r, ms));

/* ── Variables del flujo (por conversación) ─────────────────── */

async function leerVars(conversationId) {
  const { data } = await supabase.from('conversations').select('flow_vars').eq('id', conversationId).maybeSingle();
  return (data && data.flow_vars && typeof data.flow_vars === 'object') ? data.flow_vars : {};
}

/** Guarda una o varias variables: { 'ai.response': '…' } */
async function guardarVars(conversationId, cambios) {
  if (!conversationId || !cambios || !Object.keys(cambios).length) return;
  const antes = await leerVars(conversationId);
  const limpio = {};
  for (const [k, v] of Object.entries(cambios)) {
    if (!k) continue;
    limpio[String(k).trim()] = typeof v === 'string' ? v.slice(0, 20000) : v;
  }
  await supabase.from('conversations').update({ flow_vars: { ...antes, ...limpio } }).eq('id', conversationId);
}

/** Aplica variables a textos dentro de objetos (cuerpos y cabeceras JSON). */
async function resolverProfundo(valor, canal) {
  if (typeof valor === 'string') return canal.variables(valor);
  if (Array.isArray(valor)) return Promise.all(valor.map(v => resolverProfundo(v, canal)));
  if (valor && typeof valor === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(valor)) out[k] = await resolverProfundo(v, canal);
    return out;
  }
  return valor;
}

/** Lee "data.items[0].id" dentro de un objeto. */
function leerRuta(obj, ruta) {
  const partes = String(ruta || '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let v = obj;
  for (const p of partes) { if (v == null) return undefined; v = v[p]; }
  return v;
}

/** Guarda un campo personalizado del contacto (para "guardar respuesta en"). */
async function guardarCampoContacto(userId, telefono, nombre, valor) {
  const campo = String(nombre || '').trim();
  if (!campo) return;
  const solo = String(telefono || '').replace(/\D/g, '');
  const { data } = await supabase.from('contacts').select('id, custom_fields').eq('user_id', userId).in('phone', [telefono, '+' + solo, solo]).limit(1);
  const c = data && data[0];
  if (!c) return;
  const campos = Array.isArray(c.custom_fields) ? [...c.custom_fields] : [];
  const i = campos.findIndex(x => x && String(x.name).toLowerCase() === campo.toLowerCase());
  if (i >= 0) campos[i] = { ...campos[i], value: String(valor) }; else campos.push({ name: campo, value: String(valor) });
  await supabase.from('contacts').update({ custom_fields: campos }).eq('id', c.id);
}

/* ── Integración HTTP ───────────────────────────────────────── */

async function ejecutarHttp(d, ctx, canal, urlExternaPermitida) {
  const url = String(await canal.variables(String(d.url || ''))).trim();
  if (!urlExternaPermitida(url)) {
    console.warn('[Bloque] URL no permitida en Integración:', url);
    await guardarVars(ctx.conversationId, { 'http.status': 0, 'http.erro': 'URL no permitida' });
    return { hecho: true, handle: 'failure' };
  }
  try {
    const metodo = String(d.method || 'POST').toUpperCase();
    const cabeceras = { 'Content-Type': 'application/json', ...(await resolverProfundo(d.headers || {}, canal)) };
    const cuerpo = d.body === undefined
      ? { phone: ctx.contactPhone, message: ctx.userMessage, conversation_id: ctx.conversationId }
      : await resolverProfundo(d.body, canal);
    const r = await axios({
      method: metodo, url, headers: cabeceras,
      data: metodo === 'GET' ? undefined : cuerpo,
      params: metodo === 'GET' && cuerpo && typeof cuerpo === 'object' && Object.keys(cuerpo).length ? cuerpo : undefined,
      timeout: 15000, maxRedirects: 0, validateStatus: () => true, maxContentLength: 2 * 1024 * 1024
    });
    const vars = { 'http.status': r.status, 'http.response': typeof r.data === 'string' ? r.data.slice(0, 5000) : r.data };
    for (const m of (d.map || [])) {
      if (!m || !m.field || !m.path) continue;
      const v = leerRuta(r.data, m.path);
      if (v === undefined) continue;
      vars[m.field] = v;
      await guardarCampoContacto(ctx.userId, ctx.contactPhone, m.field, typeof v === 'object' ? JSON.stringify(v) : v).catch(() => {});
    }
    await guardarVars(ctx.conversationId, vars);
    console.log(`[Bloque] Integración ${metodo} ${url} → ${r.status} (${(d.map || []).length} campos)`);
    return { hecho: true, handle: r.status < 400 ? 'success' : 'failure' };
  } catch (e) {
    console.error('[Bloque] Falló la integración:', e.message);
    await guardarVars(ctx.conversationId, { 'http.status': 0, 'http.erro': e.message });
    return { hecho: true, handle: 'failure' };
  }
}

/** Para el botón "Probar petición" del editor (sin conversación). */
async function probarHttp({ method, url, headers, body }, urlExternaPermitida) {
  if (!urlExternaPermitida(url)) return { ok: false, status: 0, error: 'Esa dirección no está permitida (debe ser pública y empezar por https://).' };
  const metodo = String(method || 'GET').toUpperCase();
  let h = {}, b;
  try { h = typeof headers === 'string' ? (headers.trim() ? JSON.parse(headers) : {}) : (headers || {}); } catch { return { ok: false, status: 0, error: 'La cabecera no es un JSON válido.' }; }
  try { b = typeof body === 'string' ? (body.trim() ? JSON.parse(body) : undefined) : body; } catch { return { ok: false, status: 0, error: 'El cuerpo no es un JSON válido.' }; }
  try {
    const r = await axios({ method: metodo, url, headers: { 'Content-Type': 'application/json', ...h }, data: metodo === 'GET' ? undefined : b, params: metodo === 'GET' ? b : undefined, timeout: 15000, maxRedirects: 0, validateStatus: () => true, maxContentLength: 1024 * 1024 });
    return { ok: r.status < 400, status: r.status, data: r.data };
  } catch (e) { return { ok: false, status: 0, error: e.message }; }
}

/* ── Kie.ai ─────────────────────────────────────────────────── */

const KIE = 'https://api.kie.ai';

/** Busca todas las URLs http(s) dentro de una respuesta (sea como sea su forma). */
function urlsEn(x, out = []) {
  if (!x) return out;
  if (typeof x === 'string') {
    const t = x.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && t.length < 200000) { try { return urlsEn(JSON.parse(t), out); } catch { } }
    if (/^https?:\/\/\S+$/.test(t)) out.push(t);
    return out;
  }
  if (Array.isArray(x)) { x.forEach(v => urlsEn(v, out)); return out; }
  if (typeof x === 'object') {
    // Primero los campos de resultado conocidos
    for (const k of ['resultUrls', 'result_urls', 'audioUrl', 'audio_url', 'videoUrl', 'video_url', 'imageUrl', 'image_url', 'url', 'resultJson', 'response', 'sunoData', 'data']) if (k in x) urlsEn(x[k], out);
    for (const [k, v] of Object.entries(x)) if (!['resultUrls', 'result_urls', 'audioUrl', 'audio_url', 'videoUrl', 'video_url', 'imageUrl', 'image_url', 'url', 'resultJson', 'response', 'sunoData', 'data', 'sourceAudioUrl', 'sourceImageUrl', 'streamAudioUrl', 'callBackUrl', 'param'].includes(k)) urlsEn(v, out);
  }
  return out;
}

const MODELO_VIDEO = { 'veo3.1-fast': 'veo3_fast', 'veo3.1-quality': 'veo3', 'veo3.1-lite': 'veo3_fast' };

async function ejecutarKie(d, ctx, canal) {
  const ui = d.ui || {};
  const gen = d.kind || ui.gen || 'image';
  let clave = String(await canal.variables(String(ui.key || ''))).trim();
  if (!clave || /^\{.*\}$/.test(clave)) {
    // Sin clave en el bloque: la de Integraciones (si la hay)
    try {
      const { data } = await supabase.from('user_settings').select('data').eq('user_id', ctx.userId).maybeSingle();
      const ints = data?.data?.settingsData?.integrations || [];
      const c = ints.find(i => i && String(i.prov || '').toLowerCase() === 'kie' && i.active !== false);
      clave = (c && (c.key || c.token)) || '';
    } catch { }
  }
  const guardarEn = String(ui.save || '').trim() || ({ audio: 'kie.ai.result_audio', image: 'kie.ai.image_1', music: 'kie.ai.result_music', video: 'kie.ai.result_video' })[gen];
  const fallo = async (msg) => {
    console.error('[Bloque] Kie.ai:', msg);
    await guardarVars(ctx.conversationId, { 'kie.ai.status': 'error', 'kie.ai.erro': String(msg).slice(0, 500) });
    return { hecho: true, handle: 'failure' };
  };
  if (!clave) return fallo('falta la API key de Kie.ai');
  const H = { headers: { Authorization: `Bearer ${clave}`, 'Content-Type': 'application/json' }, timeout: 30000, validateStatus: () => true };
  const texto = String(await canal.variables(String(ui.text ?? d.prompt ?? ''))).trim();
  if (!texto) return fallo('el texto o prompt está vacío');

  try {
    let crear, consultar;
    if (gen === 'video' && !String(ui.model || '').startsWith('wan')) {
      const imgs = [];
      for (const u of [ui.first, ui.last]) { const r = String(await canal.variables(String(u || ''))).trim(); if (/^https?:\/\//.test(r)) imgs.push(r); }
      crear = await axios.post(`${KIE}/api/v1/veo/generate`, {
        prompt: texto, model: MODELO_VIDEO[ui.model] || 'veo3_fast', aspectRatio: ui.ratio || '16:9',
        ...(imgs.length ? { imageUrls: imgs } : {})
      }, H);
      consultar = id => axios.get(`${KIE}/api/v1/veo/record-info`, { ...H, params: { taskId: id } });
    } else if (gen === 'music') {
      crear = await axios.post(`${KIE}/api/v1/generate`, {
        prompt: texto, customMode: !!ui.custom, instrumental: ui.instr !== false, model: 'V5',
        ...(ui.custom ? { style: ui.style || '', title: ui.title || '' } : {}),
        callBackUrl: process.env.PUBLIC_API_URL ? process.env.PUBLIC_API_URL.replace(/\/$/, '') + '/health' : 'https://example.com/callback'
      }, H);
      consultar = id => axios.get(`${KIE}/api/v1/generate/record-info`, { ...H, params: { taskId: id } });
    } else {
      let model, input;
      if (gen === 'audio') {
        model = ui.model || 'elevenlabs/text-to-speech-multilingual-v2';
        const av = { stability: 0.5, similarity_boost: 0.75, style: 0, speed: 1, ...(ui.adv || {}) };
        input = { text: texto, voice: ui.voice === 'custom' ? (ui.voiceId || 'Rachel') : (ui.voice || 'Rachel'), ...av };
      } else if (gen === 'video') {
        model = ui.model === 'wan-3.0-prime' ? 'wan/3-0-prime' : 'wan/3-0';
        input = { prompt: texto, resolution: String(ui.res || '720P').toLowerCase() };
      } else {
        model = ui.model || 'nano-banana-2';
        const refs = [];
        for (const r of (ui.refs || [])) { const u = String(await canal.variables(String(r.url || ''))).trim(); if (/^https?:\/\//.test(u)) refs.push(u); }
        input = { prompt: texto, aspect_ratio: ui.ratio || '1:1', resolution: ui.res || '1K', output_format: ui.fmt || 'png', ...(refs.length ? { image_input: refs, image_urls: refs } : {}) };
      }
      crear = await axios.post(`${KIE}/api/v1/jobs/createTask`, { model, input }, H);
      consultar = id => axios.get(`${KIE}/api/v1/jobs/recordInfo`, { ...H, params: { taskId: id } });
    }
    const id = crear.data && crear.data.data && (crear.data.data.taskId || crear.data.data.task_id);
    if (crear.status >= 400 || !id) return fallo(`no aceptó la tarea (${crear.status}): ${JSON.stringify(crear.data).slice(0, 300)}`);
    await guardarVars(ctx.conversationId, { 'kie.ai.status': 'processing', 'kie.ai.task_id': id });

    // Espera el resultado (imágenes y voz ~1 min; video y música pueden tardar más)
    const limite = Date.now() + (gen === 'video' ? 10 : gen === 'music' ? 6 : 4) * 60000;
    let urls = [];
    while (Date.now() < limite) {
      await dormir(gen === 'image' || gen === 'audio' ? 5000 : 10000);
      const r = await consultar(id);
      const dd = (r.data && r.data.data) || {};
      const estado = String(dd.state || dd.status || dd.successFlag || '').toLowerCase();
      if (/fail|error|^2$|^3$/.test(estado) && !/success/.test(estado)) return fallo(dd.failMsg || dd.errorMessage || dd.msg || 'la generación falló');
      urls = [...new Set(urlsEn(dd))].filter(u => !/callback|example\.com/.test(u));
      if (urls.length && (/success|complete|^1$/.test(estado) || gen === 'music' && /first_success|text_success|success/.test(estado) || !estado)) break;
      urls = [];
    }
    if (!urls.length) return fallo('se acabó el tiempo esperando el resultado');

    const vars = { 'kie.ai.status': 'success', 'kie.ai.erro': '', [guardarEn]: urls[0] };
    if (gen === 'image') urls.forEach((u, i) => { vars['kie.ai.image_' + (i + 1)] = u; });
    if (gen === 'video') { vars['kie.ai.result_video'] = urls[0]; vars['kie.ai.image_1'] = urls[0]; }
    if (gen === 'music') { vars['kie.ai.result_music'] = urls[0]; if (urls[1]) vars['kie.ai.result_music_2'] = urls[1]; }
    if (gen === 'audio') vars['kie.ai.result_audio'] = urls[0];
    await guardarVars(ctx.conversationId, vars);
    console.log(`[Bloque] Kie.ai ${gen} listo:`, urls[0]);
    return { hecho: true, handle: 'success' };
  } catch (e) { return fallo(e.message); }
}

/* ── Bloque de IA (configurado dentro del nodo) ─────────────── */

function modeloApi(prov, nombre) {
  const m = String(nombre || '').trim();
  if (!m || /^nubify/i.test(m)) return '';
  if (prov === 'openrouter') return m;
  return m.toLowerCase().replace(/\s+/g, '-');
}

async function llamarIA({ prov, key, model, system, mensajes, max = 600, imagen }) {
  if (prov === 'openrouter' || prov === 'deepseek' || prov === 'biziva') {
    const base = prov === 'deepseek' ? 'https://api.deepseek.com/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
    const r = await axios.post(base, { model: model || (prov === 'deepseek' ? 'deepseek-chat' : 'openrouter/auto'), messages: [{ role: 'system', content: system }, ...mensajes], max_tokens: max }, { headers: { Authorization: `Bearer ${key}` }, timeout: 30000 });
    return r.data?.choices?.[0]?.message?.content || '';
  }
  if (prov === 'openai' && imagen) {
    const ult = mensajes[mensajes.length - 1];
    const conImg = { role: 'user', content: [{ type: 'text', text: ult ? String(ult.content) : '' }, { type: 'image_url', image_url: { url: imagen } }] };
    const r = await axios.post('https://api.openai.com/v1/chat/completions', { model: model || 'gpt-4o-mini', messages: [{ role: 'system', content: system }, ...mensajes.slice(0, -1), conImg], max_completion_tokens: max }, { headers: { Authorization: `Bearer ${key}` }, timeout: 40000 });
    return r.data?.choices?.[0]?.message?.content || '';
  }
  const { callAIProvider } = require('./flowEngine');
  return callAIProvider(prov, key, model, system, mensajes, max);
}

async function ejecutarIA(d, ctx, canal) {
  const ui = d.ui || {};
  const provPanel = String(ui.prov || d.provider || 'gpt').toLowerCase();
  const prov = provPanel === 'gpt' || provPanel === 'nubify' ? 'openai' : provPanel === 'gemini' ? 'gemini' : provPanel;
  let key = String(await canal.variables(String(ui.key || ''))).trim();
  if (/^\{.*\}$/.test(key)) key = '';
  // "Integración registrada": usa la clave guardada en Configuración → Integraciones.
  if (!key && ui.auth === 'int' && provPanel !== 'nubify') {
    try {
      let q = supabase.from('ai_config').select('*').eq('user_id', ctx.userId);
      q = ui.intId ? q.eq('id', ui.intId) : q.eq('is_active', true);
      const { data: filas } = await q.limit(5);
      const fila = (filas || []).find(f => prov === 'gemini' ? f.gemini_api_key : prov === 'openai' ? f.openai_api_key : f.claude_api_key) || (filas || [])[0];
      if (fila) key = prov === 'gemini' ? fila.gemini_api_key : prov === 'openai' ? fila.openai_api_key : (fila.claude_api_key || '');
    } catch (_) {}
  }
  const plataforma = !key || provPanel === 'nubify';
  if (plataforma) {
    const { iaPlataformaPermitida } = require('./flowEngine');
    key = prov === 'gemini' ? process.env.GEMINI_API_KEY : prov === 'openai' ? process.env.OPENAI_API_KEY : '';
    if (!key || !(await iaPlataformaPermitida(ctx.userId))) {
      await guardarVars(ctx.conversationId, { 'ai.erro': 'Falta la clave API del proveedor' });
      return { hecho: true, handle: 'failure' };
    }
  }
  const model = plataforma ? (process.env.PLATFORM_AI_MODEL || 'gpt-4o-mini') : modeloApi(provPanel, ui.model || d.model);
  const guardarEn = String(ui.save || d.save_field || 'ai.response').trim() || 'ai.response';
  const pedido = String(await canal.variables(String(ui.msg || d.message || '{last_user_message}').replace(/\{last_user_message\}/g, ctx.userMessage || ''))).trim() || String(ctx.userMessage || '');
  const system = String(await canal.variables(String(ui.prompt || d.prompt || 'Usted es un asistente útil. Responda siempre en español. Sea claro y conciso.')));

  // Historial (mantener contexto)
  let mensajes = [];
  if (ui.ctx || d.context) {
    const n = Math.min(20, Math.max(1, Number(ui.ctxN) || 5));
    const { data } = await supabase.from('messages').select('content, direction').eq('conversation_id', ctx.conversationId).order('created_at', { ascending: false }).limit(n * 2 + 1);
    mensajes = (data || []).reverse().filter(m => m.content).map(m => ({ role: m.direction === 'inbound' ? 'user' : 'assistant', content: m.content }));
    if (mensajes.length && mensajes[mensajes.length - 1].role === 'user') mensajes.pop();
  }
  mensajes.push({ role: 'user', content: pedido });

  // Última imagen del cliente (para "Entender imagen" y comprobantes)
  let imagen = null;
  if (ui.image || ui.receipt) {
    const { data } = await supabase.from('messages').select('media_url, msg_type, created_at').eq('conversation_id', ctx.conversationId).eq('direction', 'inbound').order('created_at', { ascending: false }).limit(1);
    const m = data && data[0];
    if (m && m.media_url && /image/.test(m.msg_type || '') && Date.now() - new Date(m.created_at).getTime() < 10 * 60000) imagen = m.media_url;
  }

  try {
    // 1) Comprobante de pago
    if (ui.receipt && imagen && prov === 'openai') {
      const crudo = await llamarIA({ prov, key, model: model || 'gpt-4o-mini', imagen, max: 400,
        system: 'Analiza la imagen. Si es un comprobante de pago o transferencia, responde SOLO un JSON: {"es_comprobante":true,"valor":"","moneda":"","nome_pagador":"","nome_recebedor":"","chave_pix":"","data":"","banco":""}. Si no lo es: {"es_comprobante":false}.',
        mensajes: [{ role: 'user', content: 'Revisa esta imagen.' }] });
      let info = {}; try { info = JSON.parse(String(crudo).replace(/^[^{]*/, '').replace(/[^}]*$/, '')); } catch { }
      if (info.es_comprobante) {
        const vars = {}; for (const [k, v] of Object.entries(info)) if (k !== 'es_comprobante') vars['comprovante.' + k] = v;
        vars['comprovante.currency'] = info.moneda || ''; vars['comprovante.moeda'] = info.moneda || '';
        await guardarVars(ctx.conversationId, vars);
        const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9@.]/g, '');
        if (ui.vKey) {
          const esperadas = []; for (const v of (ui.vKeyV || [])) { const r = norm(await canal.variables(String(v || ''))); if (r) esperadas.push(r); }
          if (esperadas.length && !esperadas.some(e => norm(info.chave_pix).includes(e) || e.includes(norm(info.chave_pix)) && norm(info.chave_pix))) return { hecho: true, handle: 'badkey' };
        }
        if (ui.vName) {
          const esperados = []; for (const v of (ui.vNameV || [])) { const r = norm(await canal.variables(String(v || ''))); if (r) esperados.push(r); }
          const coincide = e => [info.nome_recebedor, info.nome_pagador].some(n => norm(n) && (norm(n).includes(e) || e.includes(norm(n))));
          if (esperados.length && !esperados.some(coincide)) return { hecho: true, handle: 'badname' };
        }
        return { hecho: true, handle: 'receipt' };
      }
    }

    // 2) Condicionales inteligentes: la IA elige la salida
    const conds = (ui.conds || []).filter(c => c && c.out);
    if (conds.length) {
      const lista = conds.map((c, i) => `${i + 1}. ${c.prompt || c.out}`).join('\n');
      const r = await llamarIA({ prov, key, model, max: 10, imagen: ui.image ? imagen : null,
        system: `Clasifica el último mensaje del cliente. Responde SOLO con el número de la primera condición que se cumpla (en orden de prioridad), o 0 si ninguna se cumple.\n${lista}`,
        mensajes });
      const n = parseInt(String(r).match(/\d+/)?.[0] || '0', 10);
      if (n >= 1 && n <= conds.length) {
        await guardarVars(ctx.conversationId, { [guardarEn]: conds[n - 1].out, 'ai.response': conds[n - 1].out });
        console.log('[Bloque] IA eligió la salida', conds[n - 1].out);
        return { hecho: true, handle: 'c' + conds[n - 1].id };
      }
    }

    // 3) Respuesta normal
    const resp = String(await llamarIA({ prov, key, model, system, mensajes, imagen: ui.image ? imagen : null })).trim();
    if (!resp) throw new Error('respuesta vacía');
    await guardarVars(ctx.conversationId, { [guardarEn]: resp, 'ai.response': resp, 'ai.erro': '' });
    if (plataforma) { try { require('./flowEngine').registrarUsoIA && require('./flowEngine').registrarUsoIA(ctx.userId, true); } catch { } }
    if (ui.auto ?? d.auto_send) await canal.texto(resp);
    return { hecho: true, handle: conds.length ? 'cdef' : 'success' };
  } catch (e) {
    const motivo = e.response ? `${e.response.status}: ${JSON.stringify(e.response.data).slice(0, 200)}` : e.message;
    console.error('[Bloque] IA falló:', motivo);
    await guardarVars(ctx.conversationId, { 'ai.erro': motivo });
    return { hecho: true, handle: 'failure' };
  }
}

/* ── Intervalo inteligente ──────────────────────────────────── */

const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

/** Cuándo debe seguir el flujo (null = ya, sin esperar). */
function cuandoSigue(d, ahora = new Date(), zona = 'America/Lima') {
  const kind = d.kind || 'interval';
  if (kind === 'interval') {
    const s = Math.min(Number(d.seconds) || 0, 31 * 86400);
    return s > 0 ? new Date(ahora.getTime() + s * 1000) : null;
  }
  if (kind === 'date') {
    if (!d.date) return null;
    // "2026-12-24T09:00" en la hora del negocio
    const objetivo = new Date(fechaEnZona(d.date, zona));
    return objetivo > ahora ? objetivo : null;
  }
  // Horarios: espera al próximo tramo activo
  const sc = d.schedule || {};
  let dias = Array.isArray(sc.days) ? sc.days : Array.isArray(sc) ? sc : (sc.days && typeof sc.days === 'object')
    ? [0, 1, 2, 3, 4, 5, 6].map(i => sc.days[i] || sc.days[String(i)] || null) : [];
  // "Usar horarios de funcionamiento" (Configuración › Empresa)
  if (sc.useWork && Array.isArray(d.__workDays)) dias = d.__workDays.map(x => x && { on: !!x.on, ranges: [[x.from || '09:00', x.to || '18:00']] });
  if (!dias.some(x => x && x.on)) return null;
  const local = new Date(ahora.toLocaleString('en-US', { timeZone: zona }));
  const desfase = ahora.getTime() - local.getTime();
  for (let k = 0; k < 8; k++) {
    const dia = new Date(local); dia.setDate(local.getDate() + k);
    const cfg = dias[(dia.getDay() + 6) % 7]; // la lista empieza en lunes
    if (!cfg || !cfg.on) continue;
    for (const r of (cfg.ranges || [['09:00', '18:00']])) {
      const [h1, m1] = String(r[0]).split(':').map(Number), [h2, m2] = String(r[1]).split(':').map(Number);
      const ini = new Date(dia); ini.setHours(h1, m1 || 0, 0, 0);
      const fin = new Date(dia); fin.setHours(h2, m2 || 0, 0, 0);
      if (k === 0 && local >= ini && local < fin) return null; // ya está dentro
      if (ini > local) return new Date(ini.getTime() + desfase);
    }
  }
  return null;
}
function fechaEnZona(txt, zona) {
  const base = new Date(String(txt).length <= 16 ? txt + ':00Z' : txt);
  const enZona = new Date(base.toLocaleString('en-US', { timeZone: zona }));
  const utc = new Date(base.toLocaleString('en-US', { timeZone: 'UTC' }));
  return base.getTime() + (utc - enZona);
}

async function ejecutarIntervalo(nodo, ctx) {
  const d = nodo.data || {};
  let zona = 'America/Lima';
  try {
    const { data } = await supabase.from('user_settings').select('data').eq('user_id', ctx.userId).maybeSingle();
    zona = data?.data?.settingsData?.company?.timezone || zona;
    const wh = data?.data?.settingsData?.workHours;
    if (wh && Array.isArray(wh.days)) d.__workDays = wh.days;
  } catch { }
  const cuando = cuandoSigue(d, new Date(), zona);
  if (!cuando) return { hecho: true };
  const ms = cuando.getTime() - Date.now();
  if (ms <= 30000) { await dormir(Math.max(0, ms)); return { hecho: true }; }
  await supabase.from('conversations').update({
    current_flow_id: ctx.flowId, current_node_id: nodo.id, flow_active: true,
    flow_paused_at: new Date().toISOString(), flow_resume_at: cuando.toISOString()
  }).eq('id', ctx.conversationId);
  console.log(`[Bloque] Intervalo: el flujo sigue el ${cuando.toISOString()}`);
  return { hecho: true, pausar: true };
}

/* ── Distribuidor ───────────────────────────────────────────── */

async function ejecutarDistribuidor(nodo, ctx) {
  const d = nodo.data || {};
  const salidas = (ctx.flow.edges || []).filter(e => e.source === nodo.id);
  if (!salidas.length) return { hecho: true, fin: true };
  const clave = 'split:' + nodo.id;
  // Evitar repetición: el mismo cliente vuelve a la misma salida
  if (d.avoidRepeat !== false) {
    const vars = await leerVars(ctx.conversationId);
    const antes = vars[clave] && salidas.find(e => (e.sourceHandle || e.id) === vars[clave]);
    if (antes) return { hecho: true, handle: antes.sourceHandle || null, destino: antes.target || null };
  }
  let elegida;
  if (d.roundRobin) {
    const { data: f } = await supabase.from('flows').select('run_state').eq('id', ctx.flowId).maybeSingle();
    const estado = (f && f.run_state) || {};
    const n = Number(estado[clave] || 0);
    elegida = salidas[n % salidas.length];
    await supabase.from('flows').update({ run_state: { ...estado, [clave]: n + 1 } }).eq('id', ctx.flowId);
  } else {
    const pesos = d.weights || {};
    const total = salidas.reduce((a, e) => a + (Number(pesos[e.sourceHandle || e.id]) || 1), 0);
    let tirada = Math.random() * total;
    elegida = salidas[salidas.length - 1];
    for (const e of salidas) { tirada -= (Number(pesos[e.sourceHandle || e.id]) || 1); if (tirada <= 0) { elegida = e; break; } }
  }
  await guardarVars(ctx.conversationId, { [clave]: elegida.sourceHandle || elegida.id });
  return { hecho: true, handle: elegida.sourceHandle || null, destino: elegida.target || null };
}

/* ── Al responder el cliente a un bloque que esperaba ───────── */

const buffers = new Map(); // conversación → fin del buffer

/**
 * Devuelve { ignorar } si el mensaje no debe mover el flujo (intervalo en
 * curso o buffer agrupando), o { texto } con la respuesta final.
 */
async function alReanudar(nodo, ctx, canal) {
  const d = nodo.data || {};
  if (nodo.type === 'delay') return { ignorar: true };
  if (nodo.type !== 'wait') return { texto: ctx.userMessage };
  let texto = ctx.userMessage || '';
  if (d.buffer) {
    const seg = Math.min(600, Math.max(1, Number(d.bufferSeconds) || 30));
    const clave = ctx.conversationId;
    if (buffers.has(clave)) { buffers.set(clave, Date.now() + seg * 1000); return { ignorar: true }; }
    buffers.set(clave, Date.now() + seg * 1000);
    try {
      while (Date.now() < buffers.get(clave)) await dormir(1000);
    } finally { buffers.delete(clave); }
    const { data: conv } = await supabase.from('conversations').select('flow_paused_at').eq('id', clave).maybeSingle();
    const desde = (conv && conv.flow_paused_at) || new Date(Date.now() - seg * 2000).toISOString();
    const { data } = await supabase.from('messages').select('content').eq('conversation_id', clave).eq('direction', 'inbound').gte('created_at', desde).order('created_at', { ascending: true });
    const juntos = (data || []).map(m => m.content).filter(Boolean).join('\n');
    if (juntos) texto = juntos;
  }
  const vars = { 'last_user_message': texto, 'lead.response': texto };
  if (d.field) { vars[d.field] = texto; await guardarCampoContacto(ctx.userId, ctx.contactPhone, d.field, texto).catch(() => {}); }
  await guardarVars(ctx.conversationId, vars);
  if (d.react && canal && canal.reaccionar) await canal.reaccionar(d.emoji || '✅').catch(e => console.error('[Bloque] No se pudo reaccionar:', e.message));
  if (d.reply && canal) await guardarVars(ctx.conversationId, { '__citar': Math.min(5, Math.max(1, Number(d.replyN) || 2)) });
  return { texto };
}

module.exports = {
  guardarVars, leerVars, resolverProfundo, leerRuta, guardarCampoContacto,
  ejecutarHttp, probarHttp, ejecutarKie, ejecutarIA, ejecutarIntervalo, cuandoSigue,
  ejecutarDistribuidor, alReanudar
};
