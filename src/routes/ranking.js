// Ranking de comercios: quiénes más vendieron en Nubify en el período.
// Cada comercio aparece oculto (nombre enmascarado y sin foto) hasta que
// define su nombre público en Configuración → Ranking.
const express = require('express');
const router = express.Router();
const axios = require('axios');
const auth = require('../middleware/auth');
const supabase = require('../models/supabase');

router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Tipos de cambio (por 1 USD), guardados 6 horas
let cambio = { t: 0, rates: null };
const RESPALDO = { USD: 1, PEN: 3.75, MXN: 18.5, COP: 4000, CLP: 950, ARS: 1000, BRL: 5.4, EUR: 0.92, BOB: 6.9, GTQ: 7.75, DOP: 60, CRC: 510, PYG: 7400, UYU: 40, VES: 40 };
async function tasas() {
  if (cambio.rates && Date.now() - cambio.t < 6 * 3600 * 1000) return cambio.rates;
  try {
    const { data } = await axios.get('https://open.er-api.com/v6/latest/USD', { timeout: 8000 });
    if (data && data.rates && data.rates.PEN) { cambio = { t: Date.now(), rates: data.rates }; return data.rates; }
  } catch (_) {}
  return cambio.rates || RESPALDO;
}

// Inicio de los períodos con la hora de Lima (UTC-5)
function rango(periodo) {
  const LIMA = 5 * 3600 * 1000, DIA = 86400000;
  const ahora = Date.now();
  const hoy = Math.floor((ahora - LIMA) / DIA) * DIA + LIMA; // 00:00 de hoy en Lima, en UTC
  const d = new Date(ahora - LIMA);
  const mes = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) + LIMA;
  const r = {
    today: [hoy, ahora + 60000],
    yesterday: [hoy - DIA, hoy],
    '7d': [hoy - 6 * DIA, ahora + 60000],
    '30d': [hoy - 29 * DIA, ahora + 60000],
    month: [mes, ahora + 60000],
    all: [Date.UTC(2020, 0, 1), ahora + 60000],
  }[periodo] || [hoy, ahora + 60000];
  return r.map(x => new Date(x).toISOString());
}

const enmascarar = n => {
  const base = String(n || 'nubify').replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ]/g, '').toLowerCase() || 'nu';
  return base.slice(0, 2) + '******';
};

// Lee las ventas directo de conversations (sin depender de permisos de funciones SQL)
async function ventasDelPeriodo(desde, hasta) {
  const agg = new Map();
  const PAG = 1000;
  for (let i = 0; i < 200; i++) {
    const { data, error } = await supabase.from('conversations')
      .select('user_id,sale_amount,sale_currency,sale_at')
      .eq('is_sale', true).not('user_id', 'is', null)
      .gte('sale_at', desde).lt('sale_at', hasta)
      .order('sale_at', { ascending: true })
      .range(i * PAG, i * PAG + PAG - 1);
    if (error) throw error;
    for (const c of data || []) {
      const moneda = String(c.sale_currency || 'PEN').trim().toUpperCase() || 'PEN';
      const k = c.user_id + '|' + moneda;
      const x = agg.get(k) || { user_id: c.user_id, moneda, total: 0, ventas: 0 };
      x.total += Number(c.sale_amount) || 0; x.ventas += 1;
      agg.set(k, x);
    }
    if (!data || data.length < PAG) break;
  }
  return [...agg.values()];
}

router.get('/', async (req, res, next) => {
  try {
    const periodo = String(req.query.period || 'today');
    const [desde, hasta] = rango(periodo);
    const filas = await ventasDelPeriodo(desde, hasta);
    const r = await tasas();
    const por = new Map();
    for (const f of filas || []) {
      const tasa = Number(r[f.moneda]) || Number(RESPALDO[f.moneda]) || 1;
      const x = por.get(f.user_id) || { total_usd: 0, ventas: 0 };
      x.total_usd += Number(f.total || 0) / tasa;
      x.ventas += Number(f.ventas || 0);
      por.set(f.user_id, x);
    }
    const orden = [...por.entries()].filter(([, v]) => v.total_usd > 0).sort((a, b) => b[1].total_usd - a[1].total_usd);
    const top = orden.slice(0, 50);
    const ids = [...new Set([...top.map(([id]) => id), req.user.id])];
    const { data: users } = await supabase.from('users').select('id,name,ranking_name,avatar_url').in('id', ids);
    const u = new Map((users || []).map(x => [x.id, x]));
    const yoU = u.get(req.user.id) || {};
    const fila = ([id, v], i) => {
      const x = u.get(id) || {};
      const publico = !!(x.ranking_name && x.ranking_name.trim());
      return {
        pos: i + 1, yo: id === req.user.id,
        nombre: publico ? x.ranking_name.trim() : enmascarar(x.name),
        avatar: publico ? (x.avatar_url || null) : null,
        total_usd: Math.round(v.total_usd * 100) / 100, ventas: v.ventas,
      };
    };
    const miPos = orden.findIndex(([id]) => id === req.user.id);
    res.json({
      periodo, desde, hasta,
      total_usd: Math.round(orden.reduce((a, [, v]) => a + v.total_usd, 0) * 100) / 100,
      ventas: orden.reduce((a, [, v]) => a + v.ventas, 0),
      comercios: orden.length,
      top: top.map(fila),
      yo: { pos: miPos >= 0 ? miPos + 1 : null, total_usd: miPos >= 0 ? Math.round(orden[miPos][1].total_usd * 100) / 100 : 0, ventas: miPos >= 0 ? orden[miPos][1].ventas : 0, nombre_publico: yoU.ranking_name || null },
      tasas: { PEN: r.PEN, MXN: r.MXN, BRL: r.BRL, COP: r.COP, CLP: r.CLP, ARS: r.ARS, EUR: r.EUR },
    });
  } catch (err) { next(err); }
});

// Nombre público en el ranking (vacío = volver a aparecer oculto)
router.put('/nombre', async (req, res, next) => {
  try {
    const n = String(req.body?.nombre ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (n && n.length < 3) return res.status(400).json({ error: 'El nombre debe tener al menos 3 letras.' });
    const { error } = await supabase.from('users').update({ ranking_name: n || null }).eq('id', req.user.id);
    if (error) throw error;
    res.json({ ok: true, nombre_publico: n || null });
  } catch (err) { next(err); }
});

module.exports = router;
