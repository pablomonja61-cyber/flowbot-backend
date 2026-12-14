const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const axios = require('axios');
const supabase = require('../models/supabase');
const { v4: uuidv4 } = require('uuid');
const plans = require('../services/plans');
const { enviarCorreoVerificacion, enviarCorreoRecuperacion } = require('../services/email');

const MAX_CUENTAS_POR_IP = 5;
const CODIGO_VALIDO_MINUTOS = 15;

function generarCodigo() {
  return Math.floor(100000 + Math.random() * 900000).toString(); // 6 dígitos
}

// Saca la IP real del que hace la petición — funciona bien detrás del
// proxy de Railway siempre que index.js tenga app.set('trust proxy', true).
function obtenerIP(req) {
  return req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'desconocida';
}

// ── POST /api/auth/register ──────────────────────────────────
// Paso 1: valida todo, crea la cuenta SIN activar, manda el código
// de verificación por correo. Todavía no se puede iniciar sesión.
router.post('/register', async (req, res, next) => {
  try {
    const { email, password, name, phone } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Nombre, correo y contraseña son obligatorios.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
    }

    const emailNormalizado = email.toLowerCase().trim();
    const ip = obtenerIP(req);

    // 1. Registro abierto: cualquiera puede crear su cuenta y recibe la prueba gratuita de 7 días.

    // 2. Límite de cuentas por IP — evita que una sola persona cree
    // decenas de cuentas para abusar de pruebas gratis, etc.
    const { count: cuentasDesdeEstaIP } = await supabase
      .from('users')
      .select('*', { count: 'exact', head: true })
      .eq('registration_ip', ip);

    if ((cuentasDesdeEstaIP || 0) >= MAX_CUENTAS_POR_IP) {
      return res.status(403).json({
        error: `Ya se alcanzó el máximo de ${MAX_CUENTAS_POR_IP} cuentas creadas desde esta conexión. Si crees que esto es un error, contáctanos.`
      });
    }

    // 2.5 Un mismo número de teléfono no puede tener más de una cuenta
    const { data: telefonoExistente } = phone ? await supabase
      .from('users')
      .select('id')
      .eq('phone', phone)
      .maybeSingle() : { data: null };

    if (telefonoExistente) {
      return res.status(400).json({ error: 'Ya existe una cuenta registrada con ese número de teléfono.' });
    }

    // 3. Crear usuario en Supabase Auth (esto sí guarda la contraseña
    // de forma segura, encriptada — nosotros nunca la vemos en texto plano)
    // ¿Ya hay un perfil con este correo?
    const { data: perfilExistente } = await supabase
      .from('users').select('id, email_verified').eq('email', emailNormalizado).maybeSingle();
    if (perfilExistente && perfilExistente.email_verified) {
      return res.status(400).json({ error: 'Ya existe una cuenta con este correo. Inicia sesión o usa "Olvidé mi contraseña".' });
    }
    if (perfilExistente && !perfilExistente.email_verified) {
      // Cuenta creada antes pero sin verificar: actualizamos datos y reenviamos el código
      await supabase.auth.admin.updateUserById(perfilExistente.id, { password });
      await supabase.from('users').update({ name, phone: phone || null }).eq('id', perfilExistente.id);
      const cod = generarCodigo();
      await supabase.from('email_verifications').insert({ id: uuidv4(), email: emailNormalizado, code: cod, expires_at: new Date(Date.now() + CODIGO_VALIDO_MINUTOS * 60 * 1000).toISOString(), verified: false });
      const ok = await enviarCorreoVerificacion(emailNormalizado, cod);
      if (!ok) console.error(`[Auth] No se pudo reenviar el código a ${emailNormalizado}: ${cod}`);
      return res.status(201).json({ message: 'Te enviamos un código nuevo a tu correo.', email: emailNormalizado, correo_enviado: !!ok });
    }

    // Crear usuario en Supabase Auth (contraseña encriptada). Si quedó un
    // usuario de un intento anterior sin perfil, se reutiliza.
    let authUserId = null;
    const { data: creado, error: authError } = await supabase.auth.admin.createUser({
      email: emailNormalizado, password, email_confirm: true
    });
    if (authError) {
      if (!/already|registered|exists/i.test(authError.message || '')) {
        throw { status: 400, message: 'No pudimos crear la cuenta: ' + authError.message };
      }
      let encontrado = null;
      for (let page = 1; page <= 20 && !encontrado; page++) {
        const { data: lista } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
        const us = (lista && lista.users) || [];
        encontrado = us.find(u => (u.email || '').toLowerCase() === emailNormalizado);
        if (us.length < 1000) break;
      }
      if (!encontrado) throw { status: 400, message: 'Ya existe una cuenta con este correo.' };
      await supabase.auth.admin.updateUserById(encontrado.id, { password, email_confirm: true });
      authUserId = encontrado.id;
    } else {
      authUserId = creado.user.id;
    }
    const authData = { user: { id: authUserId } };

    // 4. Crear perfil, pero SIN verificar todavía
    const { data: profile, error: profileError } = await supabase
      .from('users')
      .insert({
        id: authData.user.id,
        email: emailNormalizado,
        name,
        phone: phone || null,
        plan: 'trial',
        trial_ends_at: new Date(Date.now() + plans.DIAS_PRUEBA * 86400000).toISOString(),
        registration_ip: ip,
        email_verified: false
      })
      .select()
      .single();
    if (profileError) throw profileError;
    try { require('./hotmart').aplicarComprasPendientes(profile); } catch (_) {}

    // 5. Generar y guardar el código de verificación
    const codigo = generarCodigo();
    const expiresAt = new Date(Date.now() + CODIGO_VALIDO_MINUTOS * 60 * 1000).toISOString();

    const { error: codeInsertError } = await supabase.from('email_verifications').insert({
      id: uuidv4(),
      email: emailNormalizado,
      code: codigo,
      expires_at: expiresAt,
      verified: false
    });
    if (codeInsertError) {
      console.error('[Auth] Error guardando el código de verificación:', codeInsertError.message);
    }

    // 6. Mandar el correo con el código
    const enviado = await enviarCorreoVerificacion(emailNormalizado, codigo);
    if (!enviado) {
      console.error(`[Auth] No se pudo mandar el correo de verificación a ${emailNormalizado} — el código igual quedó guardado: ${codigo}`);
    }

    res.status(201).json({
      message: 'Cuenta creada. Revisa tu correo y verifica tu cuenta con el código que te enviamos.',
      email: emailNormalizado,
      correo_enviado: !!enviado
    });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/auth/verify-email ──────────────────────────────
// Paso 2: el usuario pone el código que recibió por correo. Si es
// correcto, se activa la cuenta y ahí sí se le entrega su sesión.
router.post('/verify-email', async (req, res, next) => {
  try {
    const { email, code } = req.body;
    if (!email || !code) {
      return res.status(400).json({ error: 'correo y código son requeridos' });
    }

    const emailNormalizado = email.toLowerCase().trim();

    const { data: verificacion } = await supabase
      .from('email_verifications')
      .select('*')
      .eq('email', emailNormalizado)
      .eq('code', code)
      .eq('verified', false)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (!verificacion) {
      return res.status(400).json({ error: 'Código incorrecto.' });
    }
    if (new Date(verificacion.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Este código ya venció. Pide uno nuevo.' });
    }

    // Marcar el código como usado
    await supabase.from('email_verifications').update({ verified: true }).eq('id', verificacion.id);

    // Activar la cuenta
    const { data: profile, error: updateError } = await supabase
      .from('users')
      .update({ email_verified: true })
      .eq('email', emailNormalizado)
      .select()
      .single();
    if (updateError) throw updateError;

    const token = jwt.sign(
      { id: profile.id, email: profile.email, plan: profile.plan },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({ token, user: profile });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/auth/resend-code ───────────────────────────────
// Por si el código venció o nunca llegó el correo.
router.post('/resend-code', async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'correo es requerido' });

    const emailNormalizado = email.toLowerCase().trim();

    const { data: profile } = await supabase
      .from('users')
      .select('email_verified')
      .eq('email', emailNormalizado)
      .single();

    if (!profile) return res.status(404).json({ error: 'No existe una cuenta con ese correo.' });
    if (profile.email_verified) return res.status(400).json({ error: 'Esta cuenta ya está verificada.' });

    const codigo = generarCodigo();
    const expiresAt = new Date(Date.now() + CODIGO_VALIDO_MINUTOS * 60 * 1000).toISOString();

    const { error: codeInsertError } = await supabase.from('email_verifications').insert({
      id: uuidv4(),
      email: emailNormalizado,
      code: codigo,
      expires_at: expiresAt,
      verified: false
    });
    if (codeInsertError) {
      console.error('[Auth] Error guardando el código de verificación (reenvío):', codeInsertError.message);
    }

    const enviado = await enviarCorreoVerificacion(emailNormalizado, codigo);
    if (!enviado) return res.status(502).json({ error: 'No pudimos enviar el correo en este momento. Intenta de nuevo en unos minutos.' });
    res.json({ message: 'Te mandamos un nuevo código.' });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/auth/login ─────────────────────────────────────
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'email y password son requeridos' });
    }

    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const { data: profile } = await supabase
      .from('users')
      .select('*')
      .eq('id', data.user.id)
      .single();

    // No dejar entrar si nunca terminó de verificar su correo
    if (!profile.email_verified) {
      return res.status(403).json({
        error: 'Tu cuenta todavía no está verificada. Revisa tu correo, o pide un código nuevo.',
        needs_verification: true,
        email: profile.email
      });
    }

    const token = jwt.sign(
      { id: profile.id, email: profile.email, plan: profile.plan },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({ token, user: profile });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/auth/me ─────────────────────────────────────────
const authMiddleware = require('../middleware/auth');
router.get('/me', authMiddleware, async (req, res, next) => {
  try {
    const { data: profile } = await supabase
      .from('users')
      .select('*')
      .eq('id', req.user.id)
      .single();
    const billing = await plans.billingParaFrontend(req.user.id).catch(() => null);
    res.json({ ...profile, account_id: profile?.id ? 'AB-' + String(profile.id).replace(/-/g, '').slice(0, 8).toUpperCase() : undefined, billing });
  } catch (err) {
    next(err);
  }
});

// ── PUT /api/auth/me ─────────────────────────────────────────
// Lo usa la pantalla "Mi perfil": datos personales (nombre, foto) o cambio de contraseña.
router.put('/me', authMiddleware, async (req, res, next) => {
  try {
    const { name, avatar_url, email, phone, current_password, new_password } = req.body || {};
    const { data: actual } = await supabase.from('users').select('*').eq('id', req.user.id).single();
    if (!actual) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Cambio de contraseña
    if (new_password !== undefined || current_password !== undefined) {
      if (!current_password || !new_password) return res.status(400).json({ error: 'Escribe tu contraseña actual y la nueva.' });
      if (String(new_password).length < 6) return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' });
      const { error: signInError } = await supabase.auth.signInWithPassword({ email: actual.email, password: current_password });
      if (signInError) return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
      const { error: updateError } = await supabase.auth.admin.updateUserById(req.user.id, { password: new_password });
      if (updateError) throw updateError;
      return res.json({ ...actual, message: 'Contraseña actualizada correctamente.' });
    }

    // El correo no se cambia desde aquí (está ligado a tus pagos y a tu acceso)
    if (email !== undefined && String(email).trim().toLowerCase() !== String(actual.email || '').toLowerCase()) {
      return res.status(400).json({ error: 'El correo de la cuenta no se puede cambiar. Escríbenos a soporte si necesitas cambiarlo.' });
    }

    const updates = {};
    if (name !== undefined) {
      const limpio = String(name).trim();
      if (limpio.length < 2 || limpio.length > 100) return res.status(400).json({ error: 'Escribe tu nombre completo (2 a 100 caracteres).' });
      updates.name = limpio;
    }
    if (avatar_url !== undefined) {
      if (avatar_url !== null) {
        try { const u = new URL(avatar_url); if (!['https:', 'http:'].includes(u.protocol)) throw 0; }
        catch { return res.status(400).json({ error: 'La foto no es válida.' }); }
      }
      updates.avatar_url = avatar_url;
    }
    if (phone !== undefined) {
      const tel = String(phone || '').replace(/[^\d+ ]/g, '').trim().slice(0, 25);
      updates.phone = tel || null;
    }
    if (!Object.keys(updates).length) return res.json(actual);

    const { data: profile, error } = await supabase.from('users').update(updates).eq('id', req.user.id).select().single();
    if (error) throw error;
    res.json(profile);
  } catch (err) { next(err); }
});

// ── PATCH /api/auth/profile ──────────────────────────────────
// Editar nombre y/o foto de perfil (avatar_url) — la imagen en sí se
// sube por separado a Supabase Storage (ej. con el endpoint que ya
// existe en /api/media/upload), y acá solo se guarda la URL resultante.
router.patch('/profile', authMiddleware, async (req, res, next) => {
  try {
    const { name, avatar_url } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (avatar_url !== undefined) updates.avatar_url = avatar_url;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'Nada para actualizar' });
    }

    const { data: profile, error } = await supabase
      .from('users')
      .update(updates)
      .eq('id', req.user.id)
      .select()
      .single();

    if (error) throw error;
    res.json(profile);
  } catch (err) {
    next(err);
  }
});

// ── POST /api/auth/change-password ───────────────────────────
// Cambiar contraseña estando YA logueado (distinto del flujo de
// "olvidé mi contraseña" — acá primero se confirma la contraseña
// actual, por seguridad).
router.post('/change-password', authMiddleware, async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ error: 'contraseña actual y nueva son requeridas' });
    }

    const { data: profile } = await supabase
      .from('users')
      .select('email')
      .eq('id', req.user.id)
      .single();
    if (!profile) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Confirmar que la contraseña actual sea correcta antes de cambiarla
    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: profile.email,
      password: current_password
    });
    if (signInError) return res.status(401).json({ error: 'La contraseña actual no es correcta.' });

    const { error: updateError } = await supabase.auth.admin.updateUserById(req.user.id, { password: new_password });
    if (updateError) throw updateError;

    res.json({ message: 'Contraseña actualizada correctamente.' });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/auth/detect-country ─────────────────────────────
// Detecta el país del visitante por su IP, para preseleccionar el
// código de país (+51, +52, etc.) en el formulario de registro.
router.get('/detect-country', async (req, res) => {
  try {
    const ip = obtenerIP(req);
    const { data } = await axios.get(`https://ipapi.co/${ip}/json/`, { timeout: 5000 });
    res.json({
      country_code: data?.country_code || null, // ej. "PE"
      calling_code: data?.country_calling_code || null // ej. "+51"
    });
  } catch (err) {
    // Si falla la detección, no es grave — el frontend simplemente
    // deja el selector de país en un valor por defecto.
    res.json({ country_code: null, calling_code: null });
  }
});

// ── POST /api/auth/forgot-password ───────────────────────────
// Paso 1: la persona pone su correo, le mandamos un código.
router.post('/forgot-password', async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'correo es requerido' });

    const emailNormalizado = email.toLowerCase().trim();

    const { data: profile } = await supabase
      .from('users')
      .select('id')
      .eq('email', emailNormalizado)
      .maybeSingle();

    // Por seguridad, respondemos igual exista o no la cuenta — así
    // nadie puede usar este formulario para "adivinar" qué correos
    // están registrados en AriaBot.
    if (!profile) {
      return res.json({ message: 'Si ese correo tiene una cuenta, te mandamos un código para restablecer la contraseña.' });
    }

    const codigo = generarCodigo();
    const expiresAt = new Date(Date.now() + CODIGO_VALIDO_MINUTOS * 60 * 1000).toISOString();

    const { error: insertError } = await supabase.from('password_resets').insert({
      id: uuidv4(),
      email: emailNormalizado,
      code: codigo,
      expires_at: expiresAt,
      verified: false
    });
    if (insertError) console.error('[Auth] Error guardando código de recuperación:', insertError.message);

    const enviado = await enviarCorreoRecuperacion(emailNormalizado, codigo);
    if (!enviado) {
      console.error(`[Auth] No se pudo mandar el correo de recuperación a ${emailNormalizado}`);
      return res.status(502).json({ error: 'No pudimos enviar el correo en este momento. Intenta de nuevo en unos minutos.' });
    }

    res.json({ message: 'Si ese correo tiene una cuenta, te mandamos un código para restablecer la contraseña.' });
  } catch (err) {
    next(err);
  }
});

// ── POST /api/auth/reset-password ────────────────────────────
// Paso 2: la persona pone el código + su contraseña nueva.
router.post('/reset-password', async (req, res, next) => {
  try {
    const { email, code } = req.body;
    const new_password = req.body.new_password || req.body.password;
    if (new_password && String(new_password).length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
    }
    if (!email || !code || !new_password) {
      return res.status(400).json({ error: 'correo, código y nueva contraseña son requeridos' });
    }

    const emailNormalizado = email.toLowerCase().trim();

    const { data: reset } = await supabase
      .from('password_resets')
      .select('*')
      .eq('email', emailNormalizado)
      .eq('code', code)
      .eq('verified', false)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (!reset) return res.status(400).json({ error: 'Código incorrecto.' });
    if (new Date(reset.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Este código ya venció. Pide uno nuevo.' });
    }

    const { data: profile } = await supabase
      .from('users')
      .select('id')
      .eq('email', emailNormalizado)
      .single();
    if (!profile) return res.status(404).json({ error: 'No existe una cuenta con ese correo.' });

    // Cambiar la contraseña de verdad, usando el acceso de administrador
    const { error: updateError } = await supabase.auth.admin.updateUserById(profile.id, { password: new_password });
    if (updateError) throw updateError;

    await supabase.from('password_resets').update({ verified: true }).eq('id', reset.id);
    // Quien recibió el código demostró que el correo es suyo: la cuenta queda verificada.
    await supabase.from('users').update({ email_verified: true }).eq('id', profile.id);

    res.json({ message: 'Contraseña actualizada. Ya puedes iniciar sesión con tu nueva contraseña.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
