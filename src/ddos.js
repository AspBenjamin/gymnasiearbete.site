import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderDigitCaptcha } from './captcha-image.js';
import { escapeHtml, readForm, safePath, sameOrigin } from './forms.js';
import { countryCode } from './locations.js';
import { reply } from './proxy.js';

export const checkPath = '/__gymnasie-check';
export const checkScriptPath = '/__gymnasie-check.js';
const action = 'ddos_check';
const turnstileOrigin = 'https://challenges.cloudflare.com';
const challengeSeconds = 180;
const passSeconds = 1800;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function geographyRules(mode, list, allowUnknown) {
  if (!['off', 'allow', 'block'].includes(mode) || typeof list !== 'string' ||
      typeof allowUnknown !== 'boolean') return null;
  const countries = [...new Set(list.toUpperCase().split(/[\s,;]+/).filter(Boolean))].sort();
  if (countries.some(country => !/^[A-Z]{2}$/.test(country)) || (mode !== 'off' && !countries.length)) return null;
  return { mode, countries, allowUnknown };
}

export function createDdosMode(prod) {
  const siteKey = process.env.TURNSTILE_SITE_KEY;
  const secretKey = process.env.TURNSTILE_SECRET_KEY;
  if (Boolean(siteKey) !== Boolean(secretKey)) throw new Error('Set both Turnstile keys or leave both unset');
  if (prod && [siteKey, secretKey].some(value => /^[123]x0{10,}/.test(value ?? ''))) {
    throw new Error('Use real Turnstile keys in production');
  }
  const stateFile = process.env.DDOS_STATE_FILE || join(process.env.STATE_DIRECTORY || '.', '.ddos-mode');
  const workBits = prod ? 14 : 12;
  const cookieName = prod ? '__Host-gymnasie-pass' : 'gymnasie-pass';
  let enabled = process.env.DDOS_MODE === 'on';
  let key = randomBytes(32);
  let challenged = 0;
  let passed = 0;
  let approvedRequests = 0;
  let blockedRequests = 0;
  let geography = { mode: 'off', countries: [], allowUnknown: true };
  let countrySet = new Set();
  try {
    const state = readFileSync(stateFile, 'utf8').trim();
    if (state === 'on' || state === 'off') {
      enabled = state === 'on';
    } else {
      const saved = JSON.parse(state);
      const rules = geographyRules(saved.geography?.mode, saved.geography?.countries?.join(','), saved.geography?.allowUnknown);
      if (typeof saved.enabled !== 'boolean' || !rules) throw new Error('Invalid DDoS state file');
      enabled = saved.enabled;
      geography = rules;
      countrySet = new Set(rules.countries);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  function saveState(nextEnabled, nextGeography) {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify({ enabled: nextEnabled, geography: nextGeography }) + '\n', { mode: 0o600 });
    renameSync(`${stateFile}.tmp`, stateFile);
  }

  function signature(scope, ip, data) {
    return createHmac('sha256', key).update(`${scope}\n${ip}\n${data}`).digest('hex');
  }

  function validSignature(scope, ip, data, mac) {
    return /^[a-f0-9]{64}$/.test(mac) &&
      timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signature(scope, ip, data), 'hex'));
  }

  function answer(ip, seed) {
    const hex = signature('captcha', ip, seed).slice(0, 8);
    return String(Number.parseInt(hex, 16) % 100000).padStart(5, '0');
  }

  function challenge(req, res, ip, path = req.url, message = 'Sajten kräver en kontroll innan du kan fortsätta.', status = 503) {
    challenged++;
    const seed = `${nowSeconds()}.${randomBytes(16).toString('hex')}`;
    const token = `${seed}.${signature('challenge', ip, seed)}`;
    const humanCheck = siteKey
      ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-action="${action}"></div>`
      : `${renderDigitCaptcha(answer(ip, seed))}
        <p><label>Skriv siffrorna <input name="captcha" inputmode="numeric" pattern="[0-9]{5}" maxlength="5" autocomplete="off" required></label></p>`;
    const widget = siteKey ? `<script src="${turnstileOrigin}/turnstile/v0/api.js" defer></script>` : '';
    const body = `<!doctype html>
<html lang="sv">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Besökskontroll</title>
<script src="${checkScriptPath}" defer></script>
${widget}
<h1>Besökskontroll</h1>
<p>${message}</p>
<form method="post" action="${checkPath}">
  <input type="hidden" name="token" value="${token}">
  <input type="hidden" name="path" value="${escapeHtml(safePath(path, checkPath))}">
  <input type="hidden" name="proof">
  <fieldset>
    <legend>Verifiering</legend>
    ${humanCheck}
    <p id="work-status" role="status" data-bits="${workBits}">Förbereder webbläsarkontrollen.</p>
    <button type="submit" disabled>Fortsätt</button>
  </fieldset>
</form>
<noscript><p>Du behöver slå på JavaScript och ladda om sidan.</p></noscript>
</html>`;
    const thirdParty = siteKey ? ` ${turnstileOrigin}; frame-src ${turnstileOrigin}` : '';
    reply(res, status, body, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'self'${thirdParty}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      'referrer-policy': 'no-referrer',
      'retry-after': '5'
    });
  }

  async function verify(req, res, ip, proto) {
    if (!sameOrigin(req, proto)) return reply(res, 403, 'Invalid origin\n', { connection: 'close' });
    const form = await readForm(req, res);
    if (!form) return;
    const token = form.get('token') ?? '';
    const proof = form.get('proof') ?? '';
    const path = safePath(form.get('path'), checkPath);
    const generation = key;
    const parsed = /^(\d{10})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(token);
    const retry = () => challenge(req, res, ip, path, 'Kontrollen misslyckades eller gick ut. Försök igen.', 403);
    if (!parsed || !/^\d{1,10}$/.test(proof)) return retry();
    const [, issued, nonce, mac] = parsed;
    const seed = `${issued}.${nonce}`;
    const age = nowSeconds() - Number(issued);
    if (age < 0 || age > challengeSeconds || !validSignature('challenge', ip, seed, mac)) return retry();
    const hash = createHash('sha256').update(`${token}:${proof}`).digest();
    if (hash[0] !== 0 || hash[1] >= 2 ** (16 - workBits)) return retry();

    if (siteKey) {
      const response = form.get('cf-turnstile-response');
      if (!response || response.length > 2048) return retry();
      let result;
      try {
        const validation = await fetch(`${turnstileOrigin}/turnstile/v0/siteverify`, {
          method: 'POST',
          body: new URLSearchParams({ secret: secretKey, response }),
          signal: AbortSignal.timeout(2500)
        });
        if (!validation.ok) return reply(res, 503, 'CAPTCHA service unavailable\n', { 'retry-after': '5' });
        result = await validation.json();
      } catch {
        return reply(res, 503, 'CAPTCHA service unavailable\n', { 'retry-after': '5' });
      }
      if (!result.success || (prod && (result.hostname !== new URL(`${proto}://${req.headers.host}`).hostname ||
          result.action !== action))) return retry();
    } else if (form.get('captcha') !== answer(ip, seed)) {
      return retry();
    }

    if (!enabled || generation !== key) return reply(res, 303, '', { location: path });
    const expires = nowSeconds() + passSeconds;
    passed++;
    reply(res, 303, '', {
      location: path,
      'set-cookie': `${cookieName}=${expires}.${signature('pass', ip, expires)}; Path=/; Max-Age=${passSeconds}; HttpOnly; SameSite=Lax${prod ? '; Secure' : ''}`
    });
  }

  return {
    get enabled() { return enabled; },
    setEnabled(next) {
      if (next === enabled) return;
      saveState(next, geography);
      enabled = next;
      key = randomBytes(32);
    },
    setGeography(rules) {
      saveState(enabled, rules);
      geography = rules;
      countrySet = new Set(rules.countries);
    },
    allowsLocation(ip) {
      if (geography.mode === 'off') return true;
      const country = countryCode(ip);
      if (!country) return geography.allowUnknown;
      const listed = countrySet.has(country);
      return geography.mode === 'allow' ? listed : !listed;
    },
    recordApproved() { approvedRequests++; },
    recordBlocked() { blockedRequests++; },
    snapshot() {
      return { enabled, challenged, passed, approvedRequests, blockedRequests, geography, turnstile: Boolean(siteKey) };
    },
    hasPass(req, ip) {
      const cookies = req.headers.cookie?.split(';') ?? [];
      const value = cookies.find(cookie => cookie.trimStart().startsWith(`${cookieName}=`))?.trim().slice(cookieName.length + 1);
      const parsed = /^(\d{10})\.([a-f0-9]{64})$/.exec(value ?? '');
      return Boolean(parsed && Number(parsed[1]) > nowSeconds() && validSignature('pass', ip, parsed[1], parsed[2]));
    },
    challenge,
    verify
  };
}
