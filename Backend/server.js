'use strict';

// Validate env first — fast fail before any module initialises
const config = require('./config');
config.validate();

const express  = require('express');
const cors     = require('cors');
const mongoose = require('mongoose');

const { initWebSocket, closeWebSocket, getConnectedClients } = require('./websocket');
const { startBatchWriter, closeBatchProcessor, getCircuitBreakerState } = require('./batch-processor');
const { initMQTTSubscriber, closeMQTTClient, getMQTTStatus } = require('./mqtt-client');
const { createLogger } = require('./logger');
const rateLimiter      = require('./middleware/rateLimiter');

const log = createLogger('Server');
const app = express();

app.use(cors());
app.use(express.json());

// Rate limit all /api routes — 100 requests/minute per IP
app.use('/api', rateLimiter({ windowMs: 60_000, max: 100 }));

// Routes
app.use('/api/tenants',   require('./routes/tenants'));
app.use('/api/devices',   require('./routes/devices'));
app.use('/api/telemetry', require('./routes/telemetry'));

// Health check — reflects the actual state of every dependency.
// Returns 200 when everything is healthy, 503 when degraded.
// WHY: load balancers and orchestrators (Kubernetes) use this to route traffic.
app.get('/health', (req, res) => {
  const mongoStates = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  const services = {
    mongodb:   mongoStates[mongoose.connection.readyState] ?? 'unknown',
    influxdb:  getCircuitBreakerState(), // CLOSED = healthy, OPEN = down
    mqtt:      getMQTTStatus(),
    websocket: getConnectedClients(),
  };

  const healthy = services.mongodb === 'connected' && services.influxdb !== 'OPEN';
  res.status(healthy ? 200 : 503).json({
    status:    healthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    services,
  });
});

// 404 catch-all
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

// Centralised error handler — catches anything forwarded via next(err)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  log.error(`Express error on ${req.method} ${req.path}: ${err.message}`);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Startup ───────────────────────────────────────────────────────────────────
let httpServer;

async function main() {
  // Connect MongoDB first — if this fails, abort startup rather than running
  // with a broken DB and surfacing confusing 500 errors on every request.
  await mongoose.connect(config.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  log.info('MongoDB connected');

  httpServer = app.listen(config.PORT, () =>
    log.info(`REST API listening on http://localhost:${config.PORT}`)
  );

  // WebSocket, batch writer, and MQTT are independent services.
  // They start after the HTTP server but don't block its startup.
  initWebSocket(config.WS_PORT);
  startBatchWriter();
  initMQTTSubscriber();
}

// ── Graceful Shutdown ─────────────────────────────────────────────────────────
// WHY both SIGINT and SIGTERM: SIGINT = Ctrl+C (local dev), SIGTERM = Docker/systemd stop.
// The original code only handled SIGINT — containers sending SIGTERM would hard-kill the process.
async function shutdown(signal) {
  log.info(`${signal} received — shutting down gracefully`);

  // 1. Stop accepting new HTTP connections
  httpServer?.close();

  // 2. Stop accepting new WebSocket connections and disconnect existing clients
  await closeWebSocket();

  // 3. Stop MQTT — no new messages will enter the pipeline after this
  await closeMQTTClient();

  // 4. Flush the InfluxDB write buffer — don't lose buffered telemetry
  //    BUG FIX: original shutdown never called writeApi.close(), dropping buffered data
  await closeBatchProcessor();

  // 5. Close MongoDB last
  await mongoose.connection.close();

  log.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Unhandled promise rejections crash the process in Node.js 15+.
// Log the reason first so the crash is traceable.
process.on('unhandledRejection', (reason) => {
  log.error(`Unhandled rejection: ${reason}`);
  shutdown('unhandledRejection').catch(() => process.exit(1));
});

main().catch(err => {
  log.error(`Startup failed: ${err.message}`);
  process.exit(1);
});
