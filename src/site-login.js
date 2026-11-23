import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { escapeHtml, readForm, safePath, sameOrigin } from './forms.js';
import { reply } from './proxy.js';

export const loginPath = '/__gymnasie-login';
const attemptLimit = 3;
const windowMs = 15 * 60 * 1000;
const sessionSeconds = 8 * 60 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const formHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'same-origin'
};

function page(res, path, status, message, retryAfter) {
  const form = retryAfter ? '' : `<form method="post" action="${loginPath}">
    <input type="hidden" name="path" value="${escapeHtml(path)}">
    <p><label>Lösenord <input type="password" name="password" autocomplete="current-password" required autofocus></label></p>
    <button type="submit">Logga in</button>
  </form>`;
  reply(res, status, `<!doctype html>
<html lang="sv">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Logga in</title>
<h1>Logga in</h1>
<p>${message}</p>
${form}
</html>`, { ...formHeaders, ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}) });
}

export function createSiteLogin(password, prod, passwordSetting = 'SITE_PASSWORD') {
  if (!password || Buffer.byteLength(password) > 1024) {
    throw new Error(`Set ${passwordSetting} to a nonempty password of at most 1024 bytes`);
  }
  const secret = randomBytes(32);
  const digest = value => createHmac('sha256', secret).update(value).digest();
  const passwordDigest = digest(`password\n${password}`);
  const cookieName = prod ? '__Host-gymnasie-site' : 'gymnasie-site';
  const attempts = new Map();

  function entryFor(ip, now) {
    const entry = attempts.get(ip);
    if (entry && entry.until > now) return entry;
    attempts.delete(ip);
  }

  setInterval(() => {
    const now = performance.now();
    for (const ip of attempts.keys()) entryFor(ip, now);
  }, 60_000).unref();

  function lockout(res, path, entry, now) {
    const seconds = Math.ceil((entry.until - now) / 1000);
    page(res, path, 429, 'För många felaktiga försök. Vänta upp till 15 minuter och ladda sedan om sidan.', seconds);
  }

  return {
    hasSession(req, ip) {
      const cookie = req.headers.cookie?.split(';').find(value => value.trimStart().startsWith(`${cookieName}=`));
      const token = cookie?.trim().slice(cookieName.length + 1) ?? '';
      const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(token);
      return Boolean(match && Number(match[1]) > nowSeconds() &&
        timingSafeEqual(digest(`session\n${ip}\n${match[1]}`), Buffer.from(match[2], 'hex')));
    },
    async handle(req, res, { ip, path, proto }) {
      const destination = safePath(req.url, loginPath);
      let now = performance.now();
      let entry = entryFor(ip, now);
      if (entry?.count >= attemptLimit) return lockout(res, destination, entry, now);
      if (req.method === 'GET' || req.method === 'HEAD') {
        return page(res, destination, 403, 'Ange lösenordet för att komma in på sidan.');
      }
      if (path !== loginPath || req.method !== 'POST') {
        return reply(res, 403, 'Logga in för att komma åt sidan.\n', { connection: 'close' });
      }
      if (!sameOrigin(req, proto)) return reply(res, 403, 'Invalid origin\n', { connection: 'close' });
      const form = await readForm(req, res);
      if (!form) return;
      const redirect = safePath(form.get('path'), loginPath);
      now = performance.now();
      entry = entryFor(ip, now);
      if (entry?.count >= attemptLimit) return lockout(res, redirect, entry, now);
      if (!entry && attempts.size >= 16_384) {
        return reply(res, 503, 'Försök igen om en stund.\n', { 'retry-after': '60' });
      }
      if (!timingSafeEqual(digest(`password\n${form.get('password') ?? ''}`), passwordDigest)) {
        const count = (entry?.count ?? 0) + 1;
        const until = count === attemptLimit ? now + windowMs : (entry?.until ?? now + windowMs);
        attempts.set(ip, { count, until });
        if (count === attemptLimit) return lockout(res, redirect, { until }, now);
        const left = attemptLimit - count;
        return page(res, redirect, 403, `Fel lösenord. ${left} försök kvar.`);
      }
      attempts.delete(ip);
      const expires = nowSeconds() + sessionSeconds;
      const token = `${expires}.${digest(`session\n${ip}\n${expires}`).toString('hex')}`;
      return reply(res, 303, '', {
        location: redirect,
        'set-cookie': `${cookieName}=${token}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; SameSite=Lax${prod ? '; Secure' : ''}`
      });
    }
  };
}
