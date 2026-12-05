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
