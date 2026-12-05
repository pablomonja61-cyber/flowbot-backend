// Audio con IA (ElevenLabs) para el bloque Mensaje → Audio → IA.
// Usa la clave guardada en Configuración → Integraciones (ElevenLabs).
const axios = require('axios');
const supabase = require('../models/supabase');
const integ = require('../routes/integraciones');

const MODELOS = { v3: 'eleven_v3', v2: 'eleven_multilingual_v2', turbo: 'eleven_turbo_v2_5', flash: 'eleven_flash_v2_5' };

async function urlTTS(conversationId, tts) {
  try {
    if (!tts || !String(tts.text || '').trim()) return null;
    const { data: conv } = await supabase.from('conversations').select('user_id').eq('id', conversationId).maybeSingle();
    if (!conv) return null;
    const cred = (tts.key && await integ.claveId(conv.user_id, tts.key)) || await integ.claveDe(conv.user_id, 'elevenlabs');
    if (!cred) { console.warn('[Voz] No hay clave de ElevenLabs en Integraciones'); return null; }
    const { aplicarVariablesGlobales } = require('./flowEngine');
    const texto = String(await aplicarVariablesGlobales(conversationId, String(tts.text))).slice(0, 2500);
    const voz = tts.voice || '21m00Tcm4TlvDq8ikWAM';
    const r = await axios.post(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voz)}?output_format=mp3_44100_128`,
      { text: texto, model_id: MODELOS[tts.model] || tts.model || 'eleven_multilingual_v2' },
      { headers: { 'xi-api-key': cred.secret, 'Content-Type': 'application/json', Accept: 'audio/mpeg' }, responseType: 'arraybuffer', timeout: 60000 });
    const ruta = `tts/${conv.user_id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`;
    const { error } = await supabase.storage.from('media').upload(ruta, Buffer.from(r.data), { contentType: 'audio/mpeg', upsert: false });
    if (error) throw error;
    const { data } = supabase.storage.from('media').getPublicUrl(ruta);
    console.log('[Voz] Audio generado con ElevenLabs');
    return data.publicUrl;
  } catch (e) {
    const m = e.response?.data ? Buffer.from(e.response.data).toString('utf8').slice(0, 200) : e.message;
    console.error('[Voz] ElevenLabs no generó el audio:', m);
    return null;
  }
}

module.exports = { urlTTS };

/* Mensaje de texto con IA: reescribe el texto con otras palabras antes de enviarlo
   (mismo sentido, mismas {variables}). Si algo falla, se envía el original. */
async function reescribirIA(conversationId, texto, ia) {
  try {
    if (!ia || !String(texto || '').trim()) return texto;
    const fe = require('./flowEngine');
    const { data: conv } = await supabase.from('conversations').select('user_id').eq('id', conversationId).maybeSingle();
    if (!conv) return texto;
    let prov = 'openai', key = '', model = 'gpt-4o-mini';
    if (ia === 'nubify') {
      if (!(await fe.iaPlataformaPermitida(conv.user_id))) return texto;
      key = process.env.OPENAI_API_KEY;
    } else {
      const { data: c } = await supabase.from('ai_config').select('*').eq('user_id', conv.user_id).eq('id', ia).maybeSingle();
      if (!c) return texto;
      prov = ['claude', 'anthropic'].includes(c.provider) ? 'claude' : ['gemini', 'google'].includes(c.provider) ? 'gemini' : 'openai';
      key = fe.resolveApiKey(c, prov); model = c.model || (prov === 'gemini' ? 'gemini-2.0-flash' : prov === 'claude' ? 'claude-sonnet-4-20250514' : 'gpt-4o-mini');
    }
    if (!key) return texto;
    const sistema = 'Reescribe el mensaje del usuario con otras palabras, en el mismo idioma, con el mismo sentido, el mismo tono y una longitud parecida. Mantén exactamente igual todo lo que esté entre llaves como {nombre}, los enlaces, los números y los emojis. Responde solo con el mensaje reescrito, sin comillas ni explicaciones.';
    const r = await fe.callAIProvider(prov, key, model, sistema, [{ role: 'user', content: String(texto) }], 600);
    const nuevo = String((r && (r.text || r.content || r)) || '').trim();
    return nuevo && typeof nuevo === 'string' && nuevo.length < String(texto).length * 3 + 50 ? nuevo : texto;
  } catch (e) { console.error('[IA] No se pudo reescribir el mensaje:', e.message); return texto; }
}

module.exports.reescribirIA = reescribirIA;
