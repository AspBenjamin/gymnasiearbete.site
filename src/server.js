import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { createCaptchaLab } from './captcha-lab.js';
import { checkPath, checkScriptPath, createDdosMode, geographyRules } from './ddos.js';
import { readForm, sameOrigin } from './forms.js';
import { locationDatabase } from './locations.js';
import { createMonitor } from './monitor.js';
import { proxy, reply } from './proxy.js';
import { createSiteLogin, loginPath } from './site-login.js';
import { trafficGuard } from './traffic.js';

const prod = process.env.NODE_ENV === 'production';
const loopback = '127.0.0.1';
const publicHost = prod ? 'gymnasiearbete.site' : 'localhost';
const panelHost = prod ? 'panel.gymnasiearbete.site' : 'panel.localhost';
const captchaHost = prod ? 'captcha.gymnasiearbete.site' : 'captcha.localhost';
const panelUser = process.env.PANEL_USER;
const panelPassword = process.env.PANEL_PASSWORD;

function setting(name, fallback, maximum) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

const port = setting('PORT', 8080, 65535);
const panelUrl = prod ? `https://${panelHost}` : `http://${panelHost}:${port}`;
const captchaUrl = prod ? `https://${captchaHost}` : `http://${captchaHost}:${port}`;
const maxBody = setting('MAX_BODY_BYTES', 1048576, 1073741824);
const timeoutMs = setting('UPSTREAM_TIMEOUT_MS', 25000, 30000);
const publicTraffic = trafficGuard({
  rate: setting('IP_RATE', 10, 10000),
  burst: setting('IP_BURST', 30, 10000),
  globalRate: setting('GLOBAL_RATE', 200, 100000),
  globalBurst: setting('GLOBAL_BURST', 400, 100000),
  maxActive: setting('MAX_ACTIVE', 128, 256),
  maxPerIp: setting('MAX_ACTIVE_PER_IP', 16, 256)
});
const panelTraffic = trafficGuard({
  rate: 1, burst: 15, globalRate: 25, globalBurst: 50, maxActive: 16, maxPerIp: 6
});
const captchaTraffic = trafficGuard({
  rate: 2, burst: 15, globalRate: 30, globalBurst: 60, maxActive: 16, maxPerIp: 4
});
const protectedTraffic = trafficGuard({
  rate: 2, burst: 8, globalRate: 50, globalBurst: 100, maxActive: 48, maxPerIp: 6
});
const challengeTraffic = trafficGuard({
  rate: 1, burst: 10, globalRate: 50, globalBurst: 100, maxActive: 48, maxPerIp: 4
});
const verifyTraffic = trafficGuard({
  rate: 0.25, burst: 4, globalRate: 12, globalBurst: 20, maxActive: 16, maxPerIp: 2
});
const ddos = createDdosMode(prod);
const captchaLab = createCaptchaLab();
const siteLogin = createSiteLogin(process.env.SITE_PASSWORD, prod);

if (Boolean(panelUser) !== Boolean(panelPassword) || panelUser?.includes(':') ||
    (prod && (!panelUser || panelPassword?.length < 20))) {
  throw new Error('Set PANEL_USER (without a colon) and PANEL_PASSWORD (20+ characters in production)');
}

const digest = value => createHash('sha256').update(value).digest();
const panelSecret = panelUser && digest(`${panelUser}:${panelPassword}`);
function authorized(header) {
  if (!panelSecret) return true;
  const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header ?? '')?.[1];
  return Boolean(encoded && timingSafeEqual(digest(Buffer.from(encoded, 'base64')), panelSecret));
}

const upstreamUrl = process.env.UPSTREAM_URL;
if (prod && !upstreamUrl && process.env.DEMO_BACKEND !== 'on') {
  throw new Error('Set UPSTREAM_URL or explicitly enable the bundled site with DEMO_BACKEND=on');
}
const healthPath = process.env.UPSTREAM_HEALTH_PATH ?? (upstreamUrl ? '/' : '/healthz');
if (!healthPath.startsWith('/') || /^[/][\\/]/.test(healthPath)) {
  throw new Error('UPSTREAM_HEALTH_PATH must be a path on the configured backend');
}

const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/panel.js', 'panel.js', 'text/javascript; charset=utf-8'],
  ['/world.svg', 'world.svg', 'image/svg+xml']
].map(async ([path, file, type]) => [
  path, { type, body: await readFile(new URL(`../panel/${file}`, import.meta.url)) }
])));
const challengeScript = await readFile(new URL('./challenge.js', import.meta.url));

const demo = upstreamUrl ? null : http.createServer((req, res) => {
  if (req.url === '/healthz') return reply(res, 200, 'ok\n');
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed\n');
  if (req.url.split('?', 1)[0] !== '/') return reply(res, 404, 'Not found\n');
  reply(res, 200, `<!doctype html>
<html lang="sv">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gymnasiearbete Reverse Proxy</title>
<h1>Gymnasiearbete Reverse Proxy</h1>
<p>Du har nått den inbyggda demobackenden via proxyn.</p>
<p><a href="${panelUrl}/">Driftpanel</a></p>
<p><a href="${captchaUrl}/">Testa CAPTCHA</a></p>
</html>`, { 'content-type': 'text/html; charset=utf-8' });
});

if (demo) await new Promise(resolve => demo.listen(0, loopback, resolve));
const target = new URL(upstreamUrl || `http://${loopback}:${demo.address().port}`);
if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
    target.pathname !== '/' || target.search || target.hash ||
    (['localhost', loopback].includes(target.hostname) && target.port === String(port))) {
  throw new Error('UPSTREAM_URL must be a separate HTTP(S) origin, e.g. http://127.0.0.1:3000');
}
if (new URL(healthPath, target).origin !== target.origin) {
  throw new Error('UPSTREAM_HEALTH_PATH must stay on the configured backend');
}
const monitor = createMonitor(target, healthPath, setting('DDOS_OBSERVE_RATE', 100, 1_000_000));

const panelHeaders = {
  'content-security-policy': "default-src 'none'; script-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer'
};

async function updateDdos(req, res, path, proto) {
  if (!sameOrigin(req, proto)) return reply(res, 403, 'Invalid origin\n', { connection: 'close' });
  try {
    if (path === '/ddos/geolocation') {
      const form = await readForm(req, res);
      if (!form) return;
      const rules = geographyRules(form.get('mode'), form.get('countries'), form.get('allowUnknown') === 'on');
      if (!rules) return reply(res, 400, 'Ange minst en landskod med två bokstäver när filtret är aktivt.\n');
      if (rules.mode !== 'off' && !locationDatabase) {
        return reply(res, 409, 'IP-databasen saknas. Kör npm run update-geoip och starta om proxyn.\n');
      }
      ddos.setGeography(rules);
    } else {
      ddos.setEnabled(path === '/ddos/enable');
    }
    return reply(res, 303, '', { location: '/' });
  } catch (error) {
    if (!res.destroyed && !res.headersSent) {
      console.error('Could not save DDoS settings:', error.code ?? error.message);
      return reply(res, 500, 'Could not save DDoS settings\n');
    }
  }
}

function panel(req, res, path, proto) {
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (read && path === '/healthz') {
    return reply(res, monitor.ready ? 200 : 503, monitor.ready ? 'ok\n' : 'unavailable\n');
  }
  if (!authorized(req.headers.authorization)) {
    return reply(res, 401, 'Authentication required\n', {
      'www-authenticate': 'Basic realm="Gymnasiearbete panel", charset="UTF-8"'
    });
  }
  if (req.method === 'POST' && ['/ddos/enable', '/ddos/disable', '/ddos/geolocation'].includes(path)) {
    return void updateDdos(req, res, path, proto);
  }
  if (!read) return reply(res, 405, 'Method not allowed\n', { allow: 'GET, HEAD' });
  if (path === '/api/status') {
    const active = publicTraffic.active + challengeTraffic.active + verifyTraffic.active;
    const period = new URLSearchParams(req.url.split('?', 2)[1]).get('period');
    return reply(res, 200, JSON.stringify({ ...monitor.snapshot(active, period), ddos: ddos.snapshot() }), {
      'content-type': 'application/json; charset=utf-8',
      ...panelHeaders
    });
  }
  const asset = assets.get(path);
  if (!asset) return reply(res, 404, 'Not found\n');
  reply(res, 200, asset.body, { 'content-type': asset.type, ...panelHeaders });
}

function limited(res, status, count = true) {
  if (count) monitor.totals.limited++;
  reply(res, status, status === 429 ? 'Too many requests\n' : 'Service busy\n', {
    'retry-after': '1',
    connection: 'close'
  });
}

function browserCheck(req, res, { ip, path, proto }) {
  if (!ddos.enabled) return reply(res, 404, 'Not found\n');
  res.once('finish', () => {
    if (res.statusCode >= 400) ddos.recordBlocked();
  });
  const isVerification = path === checkPath && req.method === 'POST';
  const status = (isVerification ? verifyTraffic : challengeTraffic).admit(ip, res);
  if (status) return limited(res, status);
  if (isVerification) {
    void ddos.verify(req, res, ip, proto).catch(() => {
      if (!res.destroyed && !res.headersSent) reply(res, 400, 'Verification interrupted\n', { connection: 'close' });
    });
    return;
  }
  if (path === checkScriptPath && (req.method === 'GET' || req.method === 'HEAD')) {
    return reply(res, 200, challengeScript, { 'content-type': 'text/javascript; charset=utf-8' });
  }
  if (req.method === 'GET' && (req.headers['sec-fetch-dest'] === 'document' ||
      /\btext\/html\b/i.test(req.headers.accept ?? ''))) return ddos.challenge(req, res, ip);
  reply(res, 503, 'Browser verification required\n', { 'retry-after': '5', connection: 'close' });
}

const server = http.createServer({
  maxHeaderSize: 16384,
  headersTimeout: 5000,
  requestTimeout: 20000,
  connectionsCheckingInterval: 1000,
  keepAliveTimeout: 5000
}, (req, res) => {
  const host = req.headers.host?.toLowerCase().replace(/:\d+$/, '');
  const isPanel = host === panelHost || (!prod && host === 'panel.gymnasiearbete.site');
  const isCaptcha = host === captchaHost || (!prod && host === 'captcha.gymnasiearbete.site');
  const isPublic = host === publicHost || (!prod && [loopback, 'gymnasiearbete.site'].includes(host));
  if (!isPanel && !isCaptcha && !isPublic) return reply(res, 421, 'Unknown host\n', { connection: 'close' });
  if (!req.url.startsWith('/') || req.url.startsWith('//')) {
    return reply(res, 400, 'Invalid request target\n', { connection: 'close' });
  }

  // Caddy skriver över X-Forwarded-For i produktionsläget.
  const ip = prod ? req.headers['x-forwarded-for'] : req.socket.remoteAddress;
  if (!isIP(ip) || (prod && req.headers['x-forwarded-proto'] !== 'https')) {
    return reply(res, 400, 'Invalid forwarding headers\n', { connection: 'close' });
  }
  const path = req.url.split('?', 1)[0];
  const proto = prod ? 'https' : 'http';
  if (isPanel) {
    const status = panelTraffic.admit(ip, res);
    if (status) return limited(res, status, false);
    return panel(req, res, path, proto);
  }
  if (isCaptcha) {
    const status = captchaTraffic.admit(ip, res);
    if (status) return limited(res, status, false);
    void captchaLab(req, res, { path, ip, proto }).catch(() => {
      if (!res.destroyed && !res.headersSent) reply(res, 400, 'Verification interrupted\n', { connection: 'close' });
    });
    return;
  }
  const trackPageView = monitor.recordRequest(req);
  if (ddos.enabled && !ddos.allowsLocation(ip)) {
    ddos.recordBlocked();
    return reply(res, 403, 'Geographic access restricted\n', { connection: 'close' });
  }
  if (path === checkPath || path === checkScriptPath || (ddos.enabled && !ddos.hasPass(req, ip))) {
    return browserCheck(req, res, { ip, path, proto });
  }
  const status = publicTraffic.admit(ip, res) || (ddos.enabled && protectedTraffic.admit(ip, res));
  if (status) {
    if (ddos.enabled) ddos.recordBlocked();
    return limited(res, status);
  }
  if (path === loginPath || !siteLogin.hasSession(req, ip)) {
    void siteLogin.handle(req, res, { ip, path, proto }).catch(() => {
      if (!res.destroyed && !res.headersSent) reply(res, 400, 'Login interrupted\n', { connection: 'close' });
    });
    return;
  }
  if (ddos.enabled) ddos.recordApproved();
  proxy(req, res, {
    target, ip, proto, maxBody, timeoutMs, totals: monitor.totals,
    onUpstreamHeaders: monitor.recordResponseTime,
    onPageView: trackPageView ? () => monitor.recordPageView(ip) : null
  });
});

server.maxConnections = 512;
server.setTimeout(30000, socket => socket.destroy());
server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
server.listen(port, loopback, () => {
  console.log(`Reverse proxy: ${prod ? `https://${publicHost}` : `http://${loopback}:${port}`} → ${target.origin}`);
  console.log(`Panel: ${panelUrl}`);
  console.log(`CAPTCHA: ${captchaUrl}`);
});

function shutdown() {
  server.close(() => {
    monitor.stop();
    demo?.close();
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
