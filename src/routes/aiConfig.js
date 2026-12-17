const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');
const { v4: uuidv4 } = require('uuid');

// Nunca se devuelven las claves al navegador. Una config SIN clave propia
// (la IA de la plataforma, que funciona por debajo) se muestra como
// desconectada: solo figura "conectada" cuando la persona puso la suya.
function publico(row) {
  if (!row) return row;
  const { openai_api_key, claude_api_key, gemini_api_key, groq_api_key, ...resto } = row;
  const prov = (row.provider || 'openai').toLowerCase();
  const propia = { openai: openai_api_key, claude: claude_api_key, anthropic: claude_api_key, gemini: gemini_api_key, google: gemini_api_key }[prov] || groq_api_key;
  return { ...resto, is_active: propia ? row.is_active : false };
}

// ── GET /api/ai-config — listar todas las configs ──────────
router.get('/', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('ai_config')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(publico));
  } catch (err) { next(err); }
});

// ── POST /api/ai-config — crear nueva config ───────────────
router.post('/', async (req, res, next) => {
  try {
    const { name, model, response_time, is_active, system_prompt, provider, openai_api_key, claude_api_key, gemini_api_key, perfil } = req.body;

    // Si se activa esta, desactivar las demás
    if (is_active) {
      await supabase
        .from('ai_config')
        .update({ is_active: false })
        .eq('user_id', req.user.id);
    }

    const { data, error } = await supabase
      .from('ai_config')
      .insert({
        id: uuidv4(),
        user_id: req.user.id,
        name: name || 'Configuración IA',
        model: model || 'gpt-4o-mini',
        provider: provider || 'openai',
        openai_api_key: openai_api_key || null,
        claude_api_key: claude_api_key || null,
        gemini_api_key: gemini_api_key || null,
        response_time: response_time || 10,
        is_active: is_active !== undefined ? is_active : true,
        system_prompt: system_prompt || '',
        perfil: perfil && typeof perfil === 'object' ? perfil : {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, data: publico(data) });
  } catch (err) { next(err); }
});

// ── PUT /api/ai-config/:id — actualizar config ─────────────
router.put('/:id', async (req, res, next) => {
  try {
    const { name, model, response_time, is_active, system_prompt, provider, openai_api_key, claude_api_key, gemini_api_key, perfil } = req.body;

    // Si se activa esta, desactivar las demás
    if (is_active) {
      await supabase
        .from('ai_config')
        .update({ is_active: false })
        .eq('user_id', req.user.id);
    }

    const updateData = { updated_at: new Date().toISOString() };
    if (name !== undefined) updateData.name = name;
    if (model !== undefined) updateData.model = model;
    if (response_time !== undefined) updateData.response_time = response_time;
    if (is_active !== undefined) updateData.is_active = is_active;
    if (system_prompt !== undefined) updateData.system_prompt = system_prompt;
    if (provider !== undefined) updateData.provider = provider;
    if (openai_api_key !== undefined) updateData.openai_api_key = openai_api_key;
    if (claude_api_key !== undefined) updateData.claude_api_key = claude_api_key;
    if (gemini_api_key !== undefined) updateData.gemini_api_key = gemini_api_key;
    if (perfil && typeof perfil === 'object') updateData.perfil = perfil;

    const { data, error } = await supabase
      .from('ai_config')
      .update(updateData)
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, data: publico(data) });
  } catch (err) { next(err); }
});

// ── DELETE /api/ai-config/:id — eliminar config ────────────
// ── POST /api/ai-config/:id/test — probar el agente desde el panel ──
// Manda la conversación de prueba al modelo con las instrucciones del agente.
router.post('/:id/test', async (req, res, next) => {
  try {
    const { data: cfg } = await supabase.from('ai_config').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!cfg) return res.status(404).json({ error: 'Agente no encontrado' });
    const msgs = (Array.isArray(req.body?.messages) ? req.body.messages : []).slice(-12)
      .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 2000) })).filter(m => m.content);
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ error: 'Escribe un mensaje para probar.' });
    const fe = require('../services/flowEngine');
    const prov = cfg.provider || 'openai';
    if (fe.usaClavePlataforma(cfg, prov) && !(await fe.iaPlataformaPermitida(req.user.id))) return res.status(429).json({ error: 'Llegaste al límite mensual de la IA de la plataforma. Agrega tu propia clave.' });
    const clave = fe.resolveApiKey(cfg, prov);
    if (!clave) return res.status(400).json({ error: 'Este agente no tiene clave de API guardada.' });
    const borrador = typeof req.body?.system_prompt === 'string' && req.body.system_prompt.trim() ? req.body.system_prompt.slice(0, 20000) : null;
    const sistema = (borrador || cfg.system_prompt || 'Eres un asistente de ventas amable y profesional. Responde en español de forma concisa.') + '\n\n(Esto es una prueba desde el panel; responde como lo harías con un cliente real por WhatsApp.)';
    const t0 = Date.now();
    const respuesta = await fe.callAIProvider(prov, clave, cfg.model, sistema, msgs, 700);
    res.json({ reply: respuesta || '(El modelo no devolvió texto)', ms: Date.now() - t0, model: cfg.model || null });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.response?.data?.error || err.message;
    res.status(502).json({ error: 'El proveedor respondió con un error: ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 300) });
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase
      .from('ai_config')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.user.id);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) { next(err); }
});


// ── PATCH /api/ai-config/:id — toggle activo ──────────────
router.patch('/:id', async (req, res, next) => {
  try {
    const { is_active, name, model, response_time, system_prompt, provider, openai_api_key, claude_api_key, gemini_api_key, perfil } = req.body;

    if (is_active) {
      await supabase
        .from('ai_config')
        .update({ is_active: false })
        .eq('user_id', req.user.id);
    }

    const updateData = { updated_at: new Date().toISOString() };
    if (name !== undefined) updateData.name = name;
    if (model !== undefined) updateData.model = model;
    if (response_time !== undefined) updateData.response_time = response_time;
    if (is_active !== undefined) updateData.is_active = is_active;
    if (system_prompt !== undefined) updateData.system_prompt = system_prompt;
    if (provider !== undefined) updateData.provider = provider;
    if (openai_api_key !== undefined) updateData.openai_api_key = openai_api_key;
    if (claude_api_key !== undefined) updateData.claude_api_key = claude_api_key;
    if (gemini_api_key !== undefined) updateData.gemini_api_key = gemini_api_key;
    if (perfil && typeof perfil === 'object') updateData.perfil = perfil;

    const { data, error } = await supabase
      .from('ai_config')
      .update(updateData)
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, data: publico(data) });
  } catch (err) { next(err); }
});

// ── PUT /api/ai-config (legacy) — compatibilidad ──────────
router.put('/', async (req, res, next) => {
  try {
    const { model, response_time, is_active, system_prompt, provider, openai_api_key, claude_api_key, gemini_api_key } = req.body;

    const { data: existing } = await supabase
      .from('ai_config')
      .select('id')
      .eq('user_id', req.user.id)
      .limit(1)
      .single();

    if (existing) {
      const { data, error } = await supabase
        .from('ai_config')
        .update({
          model, response_time, is_active, system_prompt, provider, openai_api_key,
          updated_at: new Date().toISOString()
        })
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      return res.json({ success: true, data: publico(data) });
    } else {
      const { data, error } = await supabase
        .from('ai_config')
        .insert({
          id: uuidv4(),
          user_id: req.user.id,
          name: 'Configuración IA',
          model: model || 'gpt-4o-mini',
          provider: provider || 'openai',
          openai_api_key: openai_api_key || null,
        claude_api_key: claude_api_key || null,
        gemini_api_key: gemini_api_key || null,
          response_time: response_time || 10,
          is_active: is_active !== undefined ? is_active : true,
          system_prompt: system_prompt || '',
        perfil: perfil && typeof perfil === 'object' ? perfil : {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .select()
        .single();
      if (error) throw error;
      return res.json({ success: true, data: publico(data) });
    }
  } catch (err) { next(err); }
});

module.exports = router;