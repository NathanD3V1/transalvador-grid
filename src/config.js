require('dotenv').config();

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const path = require('node:path');

module.exports = {
  port: positiveInt(process.env.PORT, 3000),
  targetUrl: process.env.TARGET_URL || 'https://cameras-transalvador.salvador.ba.gov.br/',
  sessionDirectory: path.resolve(__dirname, '../data/sessions'),
  headless: (process.env.HEADLESS || 'true').toLowerCase() !== 'false',
  maxActiveCameras: positiveInt(process.env.MAX_ACTIVE_CAMERAS, 3),
  discoveryDelayMs: positiveInt(process.env.DISCOVERY_DELAY_MS, 1800),
  requestTimeoutMs: positiveInt(process.env.REQUEST_TIMEOUT_MS, 15000),
  sessionRetryLimit: Math.min(positiveInt(process.env.SESSION_RETRY_LIMIT, 3), 3),
  logLevel: process.env.LOG_LEVEL || 'info'
};
