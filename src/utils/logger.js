const { sanitizeText } = require('./sanitize');

function log(level, event, fields = {}) {
  const levels = { debug: 10, info: 20, warn: 30, error: 40 };
  const current = levels[process.env.LOG_LEVEL || 'info'] || 20;
  if ((levels[level] || 20) < current) return;
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') safe[key] = sanitizeText(value);
    else safe[key] = value;
  }
  console.log(JSON.stringify({ level, event, ...safe, timestamp: new Date().toISOString() }));
}

module.exports = {
  debug: (event, fields) => log('debug', event, fields),
  info: (event, fields) => log('info', event, fields),
  warn: (event, fields) => log('warn', event, fields),
  error: (event, fields) => log('error', event, fields)
};
