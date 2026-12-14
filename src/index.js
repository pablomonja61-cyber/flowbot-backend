require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const webhookRoutes = require('./routes/webhook');
const hotmartRoutes = require('./routes/hotmart');
const xpagRoutes = require('./routes/xpag');
const authRoutes = require('./routes/auth');
const flowRoutes = require('./routes/flows');
const triggerRoutes = require('./routes/triggers');
const connectionRoutes = require('./routes/connections');
const conversationRoutes = require('./routes/conversations');
const qrConnectionRoutes = require('./routes/qrConnections');
const { restoreActiveSessions } = require('./services/baileys');
const analyticsRoutes = require('./routes/analytics');
const aiConfigRoutes = require('./routes/aiConfig');
const paymentConfigRoutes = require('./routes/paymentConfig');
const mediaRoutes = require('./routes/media');
const remarketingRoutes = require('./routes/remarketing');
const adsConfigRoutes = require('./routes/adsConfig');
const adsMetricsRoutes = require('./routes/adsMetrics');
const whopRoutes = require('./routes/whop');
const metaRoutes = require('./routes/meta');
const campaignsRoutes = require('./routes/campaigns');
const capiRoutes = require('./routes/capi');
const app = express();
// Necesario para que req.ip devuelva la IP real del visitante, no la
// IP interna del proxy de Railway — lo usa el límite de 5 cuentas
// por IP en el registro.
app.set('trust proxy', true);
const PORT = process.env.PORT || 3000;
// ── Seguridad y utilidades ──────────────────────────────────
app.use(helmet());
app.use(morgan('combined'));
// OAuth del MCP: va antes de cors() porque tiene su propio CORS abierto
// (los clientes de IA no son un origen conocido).
const { wellKnown: mcpWellKnown, oauthRouter: mcpOauthRouter } = require('./routes/mcpOauth');
app.use(mcpWellKnown);
app.use('/oauth', mcpOauthRouter);
app.use(cors({
  origin: [
    process.env.FRONTEND_URL,
    'https://ariabot.app',
    'https://www.ariabot.app',
    'https://boceto-ariabot.vercel.app',
    'https://ariabot-panel-pablo.k4el-ux.chatgpt.site',
    'https://ariabot-flujos-corregidos-pablo.iamblezts.chatgpt.site',
    'https://ariabot-actualizado.irwingsjo.chatgpt.site',
    'https://ariabot-panel-septiembre.k4el-ux.chatgpt.site',
    'https://ariabot-ventas.iamblezts.chatgpt.site',
    'https://ariabot-panel-actualizado.skoolpablo77.chatgpt.site',
    'https://ariabot-oct02.ariabot-app.chatgpt.site',
    'https://ariabot-octubre.iamblezts.chatgpt.site',
    'https://ariabot-pablo.k4el-ux.chatgpt.site',
    'https://ariabot-octubre-2026.iamblezts.chatgpt.site',
    'https://ariabot-oct09.ariabot-app.chatgpt.site',
    'https://ariabot-oct12.skoolpablo77.chatgpt.site',
    // Panel nuevo de Nubify
    'https://nubify-panel.vercel.app',
    'https://nubify-panel-pablo-ads-skool.vercel.app',
    'https://nubify-panel-git-nubify-panel-pablo-ads-skool.vercel.app',
    'http://localhost:5173',
    'https://ventas-vista.lovable.app'
  ],
  credentials: true
}));
// ── Body parser ─────────────────────────────────────────────
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '150mb' }));
app.use(express.urlencoded({ extended: true, limit: '150mb' }));
app.use(express.raw({ type: 'multipart/form-data', limit: '150mb' }));
// ── Health check ────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
// ── Rutas ───────────────────────────────────────────────────
app.use('/webhook', webhookRoutes);
app.use('/webhook', hotmartRoutes);
app.use('/webhook', xpagRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/flows', flowRoutes);
app.use('/api/triggers', triggerRoutes);
app.use('/api/connections', connectionRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/capi-business', require('./routes/capiProjects'));
// Yape está desactivado (solo se cobra por Hotmart). El panel aún consulta estas rutas:
// se responde vacío para que no salga el error 404 al entrar.
app.get('/api/yape/payments', (req, res) => res.json([]));
app.get('/api/yape/prices', (req, res) => res.json([]));
app.all('/api/yape/*', (req, res) => res.status(410).json({ error: 'Los pagos por Yape ya no están disponibles.' }));
app.use('/api/capi-metrics', require('./routes/capiStats'));
const scheduledRoutes = require('./routes/scheduled');
app.use('/api/scheduled-messages', scheduledRoutes);
app.use('/api/qr-connections', qrConnectionRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/ai-config', aiConfigRoutes);
app.use('/api/payment-config', paymentConfigRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/remarketing', remarketingRoutes);
app.use('/api/ads-config', adsConfigRoutes);
app.use('/api/ads-metrics', adsMetricsRoutes);
app.use('/api/whop', whopRoutes);
app.use('/api/meta', metaRoutes);
app.use('/api/campaigns', campaignsRoutes);
app.use('/api/capi', capiRoutes);
app.use('/api/country-block', require('./routes/countryBlock'));
app.use('/api/contacts', require('./routes/contacts'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/push', require('./routes/push'));
app.use('/api/calls', require('./routes/calls'));
app.use('/api/inbound-webhooks', require('./routes/inboundWebhooks').privado);
app.use('/hooks', require('./routes/inboundWebhooks').publico);
app.use('/api/tracking', require('./routes/seguimiento').privado);
app.use('/api/agentes-extra', require('./routes/agentesExtra'));
app.use('/t', require('./routes/seguimiento').publico);
app.use('/api/integraciones', require('./routes/integraciones'));
app.use('/api/api-tokens', require('./routes/apiTokens'));
app.use('/mcp', require('./routes/mcp'));
const { router: teamRoutes, publicRouter: teamPublicRoutes } = require('./routes/team');
app.use('/api/team', teamRoutes);
app.use('/api/team-public', teamPublicRoutes);
app.use('/api/broadcasts', require('./routes/broadcasts'));
app.use('/api/global-blacklist', require('./routes/globalBlacklist'));
const connectionHealth = require('./routes/connectionHealth');
app.use('/api/connection-health', connectionHealth);
connectionHealth.startMonitor();
app.use('/api/meta-profiles', require('./routes/metaProfiles'));
// ── Error handler global ────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  res.status(err.status || 500).json({
    error: err.message || 'Error interno del servidor'
  });
});
setTimeout(() => restoreActiveSessions(), 3000);

// Los envíos masivos programados: se van mandando uno a uno.
require('./services/enviosMasivos').arrancar();
require('./services/tiemposDeEspera').arrancar();
scheduledRoutes.iniciar();

app.listen(PORT, () => {
  console.log(`🚀 Backend corriendo en puerto ${PORT}`);
  console.log(`📡 Webhook: POST /webhook/whatsapp`);
  console.log(`🔐 Auth:    POST /api/auth/register | /api/auth/login`);
  console.log(`📁 Media:   POST /api/media/upload | GET /api/media`);
  console.log(`📢 Remarketing: GET/POST /api/remarketing`);
});
module.exports = app;
