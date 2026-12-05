// Avisos de XPag (cobros generados desde el bloque Pago de los flujos).
const express = require('express');
const router = express.Router();
const { webhookXpag } = require('../services/cobros');

router.post('/xpag/:userId', async (req, res) => {
  try {
    const crudo = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const r = await webhookXpag(req.params.userId, crudo, req.get('X-Webhook-Signature'));
    if (!r.ok && r.motivo === 'firma inválida') return res.status(401).json({ ok: false });
    res.json({ ok: true });
  } catch (e) { console.error('[XPag] Webhook:', e.message); res.status(200).json({ ok: false }); }
});

module.exports = router;
