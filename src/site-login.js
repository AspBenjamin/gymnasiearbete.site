import {
  createDecipheriv, createHash, createHmac, generateKeyPairSync, privateDecrypt, randomBytes, timingSafeEqual
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { escapeHtml, readForm, safePath, sameOrigin } from './forms.js';
import { reply } from './proxy.js';

export const loginPath = '/__gymnasie-login';
const attemptLimit = 3;
const windowMs = 15 * 60 * 1000;
const sessionSeconds = 8 * 60 * 60;
const challengeMs = 10 * 60 * 1000;
const maxPasswordBytes = 1024;
const rsaKeyBytes = 256;
const ivBytes = 12;
const tagBytes = 16;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: rsaKeyBytes * 8 });
const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const loginScript = readFileSync(new URL('./login-form.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const scriptHash = createHash('sha256').update(loginScript).digest('base64');
const nowSeconds = () => Math.floor(Date.now() / 1000);
const formHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  'referrer-policy': 'same-origin'
};

function page(res, path, status, message, { challenge, retryAfter }) {
  const form = challenge ? `<form id="login-form" method="post" action="${loginPath}" data-public-key="${publicKeyBase64}">
    <input type="hidden" name="path" value="${escapeHtml(path)}">
    <input type="hidden" name="challenge" value="${challenge}">
    <input type="hidden" name="credential" value="">
    <p><label>Lösenord <input id="login-password" type="password" autocomplete="current-password" maxlength="${maxPasswordBytes}" required autofocus></label></p>
    <button type="submit" disabled>Logga in</button>
    <p id="login-error" role="alert" hidden></p>
  </form>
  <noscript><p>Aktivera JavaScript för att logga in.</p></noscript>
  <script>${loginScript}</script>` : '';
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

function decryptPassword(credential, challenge) {
  if (!credential || !/^[A-Za-z0-9_-]+$/.test(credential)) return null;
  // Webbläsaren skickar IV, RSA-krypterad AES-nyckel, chiffertext och GCM-tagg i den ordningen.
  const payload = Buffer.from(credential, 'base64url');
  const ciphertextOffset = ivBytes + rsaKeyBytes;
  const tagOffset = payload.length - tagBytes;
  if (tagOffset <= ciphertextOffset || tagOffset - ciphertextOffset > maxPasswordBytes) return null;
  try {
    const key = privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, payload.subarray(ivBytes, ciphertextOffset));
    if (key.length !== 32) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, ivBytes), { authTagLength: tagBytes });
    decipher.setAAD(Buffer.from(challenge));
    decipher.setAuthTag(payload.subarray(tagOffset));
    const plaintext = decipher.update(payload.subarray(ciphertextOffset, tagOffset));
    decipher.final();
    return plaintext;
  } catch {
    return null;
  }
}

export function createSiteLogin(password, prod, passwordSetting = 'SITE_PASSWORD') {
  if (!password || Buffer.byteLength(password) > maxPasswordBytes) {
    throw new Error(`Set ${passwordSetting} to a nonempty password of at most 1024 bytes`);
  }
  const secret = randomBytes(32);
  const digest = value => createHmac('sha256', secret).update(value).digest();
  const digestPassword = value => createHmac('sha256', secret).update('password\n').update(value).digest();
  const passwordDigest = digestPassword(password);
  const cookieName = prod ? '__Host-gymnasie-site' : 'gymnasie-site';
  const attempts = new Map();
  const usedChallenges = new Map();

  function showForm(res, path, ip, status, message) {
    const token = `${Math.floor(performance.now()) + challengeMs}.${randomBytes(16).toString('hex')}`;
    const signature = digest(`login\n${ip}\n${token}`).toString('hex');
    return page(res, path, status, message, { challenge: `${token}.${signature}` });
  }

  function entryFor(ip, now) {
    const entry = attempts.get(ip);
    if (entry && entry.until > now) return entry;
    attempts.delete(ip);
  }

  setInterval(() => {
    const now = performance.now();
    for (const ip of attempts.keys()) entryFor(ip, now);
    for (const [token, expires] of usedChallenges) {
      if (expires <= now) usedChallenges.delete(token);
    }
  }, 60_000).unref();

  function lockout(res, path, entry, now) {
    const seconds = Math.ceil((entry.until - now) / 1000);
    page(res, path, 429, 'För många felaktiga försök. Vänta upp till 15 minuter och ladda sedan om sidan.', { retryAfter: seconds });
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
        return showForm(res, destination, ip, 403, 'Ange lösenordet för att komma in på sidan.');
      }
      if (path !== loginPath || req.method !== 'POST') {
        return reply(res, 403, 'Logga in för att komma åt sidan.\n', { connection: 'close' });
      }
      if (!sameOrigin(req, proto)) return reply(res, 403, 'Invalid origin\n', { connection: 'close' });
      const form = await readForm(req, res, 8192);
      if (!form) return;
      const redirect = safePath(form.get('path'), loginPath);
      now = performance.now();
      entry = entryFor(ip, now);
      if (entry?.count >= attemptLimit) return lockout(res, redirect, entry, now);
      if (!entry && attempts.size >= 16_384) {
        return reply(res, 503, 'Försök igen om en stund.\n', { 'retry-after': '60' });
      }

      const challenge = form.get('challenge') ?? '';
      const match = /^((\d{1,15})\.[a-f0-9]{32})\.([a-f0-9]{64})$/.exec(challenge);
      if (form.has('password') || !match || Number(match[2]) <= now || usedChallenges.has(match[1]) ||
          !timingSafeEqual(digest(`login\n${ip}\n${match[1]}`), Buffer.from(match[3], 'hex'))) {
        return showForm(res, redirect, ip, 400, 'Inloggningsförsöket är ogiltigt. Försök igen.');
      }
      const plaintext = decryptPassword(form.get('credential'), challenge);
      if (!plaintext) return showForm(res, redirect, ip, 400, 'Lösenordet kunde inte verifieras. Försök igen.');

      usedChallenges.set(match[1], Number(match[2]));
      const validPassword = timingSafeEqual(digestPassword(plaintext), passwordDigest);
      plaintext.fill(0);
      if (!validPassword) {
        const count = (entry?.count ?? 0) + 1;
        const until = count === attemptLimit ? now + windowMs : (entry?.until ?? now + windowMs);
        attempts.set(ip, { count, until });
        if (count === attemptLimit) return lockout(res, redirect, { until }, now);
        const left = attemptLimit - count;
        return showForm(res, redirect, ip, 403, `Fel lösenord. ${left} försök kvar.`);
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
