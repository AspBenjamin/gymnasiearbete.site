import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { renderDigitCaptcha } from './captcha-image.js';
import { readForm, sameOrigin } from './forms.js';
import { reply } from './proxy.js';

const shapes = [
  ['Cirkel', 'M 40 12 A 28 28 0 1 0 40 68 A 28 28 0 1 0 40 12 Z'],
  ['Triangel', 'M 40 10 L 73 67 H 7 Z'],
  ['Kvadrat', 'M 14 14 H 66 V 66 H 14 Z']
];

const types = new Map([
  ['/1', {
    title: 'CAPTCHA 1 – Siffror i bild',
    puzzle(entropy) {
      const answer = String(entropy.readUInt32BE() % 100000).padStart(5, '0');
      return { answer, render: () => `${renderDigitCaptcha(answer)}
        <p><label>Skriv de fem siffrorna <input name="answer" inputmode="numeric" pattern="[0-9]{5}" maxlength="5" autocomplete="off" required></label></p>` };
    }
  }],
  ['/2', {
    title: 'CAPTCHA 2 – Huvudräkning',
    puzzle(entropy) {
      const left = 1 + entropy[0] % 9;
      const right = 1 + entropy[1] % 9;
      return { answer: String(left + right), render: () => `<p><label>Vad är ${left} + ${right}?
        <input name="answer" inputmode="numeric" pattern="[0-9]{1,2}" maxlength="2" autocomplete="off" required></label></p>` };
    }
  }],
  ['/3', {
    title: 'CAPTCHA 3 – Känn igen en form',
    puzzle(entropy) {
      const [answer, path] = shapes[entropy[0] % shapes.length];
      const options = shapes.map(([label]) => `<option>${label}</option>`).join('');
      return { answer, render: () => `<svg width="80" height="80" viewBox="0 0 80 80" role="img" aria-label="Geometrisk figur">
          <path d="${path}" fill="#214975"/>
        </svg>
        <p><label>Vilken form visas? <select name="answer" required><option value="">Välj form</option>${options}</select></label></p>` };
    }
  }]
]);

const choices = [...types].map(([path, { title }]) => `<li><a href="${path}">${title}</a></li>`).join('\n');
const challengeSeconds = 300;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const headers = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'same-origin'
};

function page(res, status, title, content) {
  reply(res, status, `<!doctype html>
<html lang="sv">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<main>
  <h1>${title}</h1>
  ${content}
</main>
</html>`, headers);
}

export function createCaptchaLab() {
  const key = randomBytes(32);
  const sign = (scope, path, ip, seed) => createHmac('sha256', key).update(`${scope}\n${path}\n${ip}\n${seed}`).digest();

  function challenge(res, path, ip, status = 200, message = '') {
    const type = types.get(path);
    const seed = `${nowSeconds()}.${randomBytes(16).toString('hex')}`;
    const token = `${seed}.${sign('token', path, ip, seed).toString('hex')}`;
    const { render } = type.puzzle(sign('puzzle', path, ip, seed));
    page(res, status, type.title, `${message ? `<p role="status">${message}</p>` : ''}
    <form method="post" action="${path}">
      <input type="hidden" name="token" value="${token}">
      ${render()}
      <button type="submit">Kontrollera svar</button>
    </form>
    <p><a href="${path}">Ny uppgift</a> · <a href="/">Välj en annan CAPTCHA</a></p>`);
  }

  return async function captchaLab(req, res, { path, ip, proto }) {
    const read = req.method === 'GET' || req.method === 'HEAD';
    const type = types.get(path);
    if (path !== '/' && !type) return reply(res, 404, 'Sidan finns inte.\n');
    if (read && path === '/') return page(res, 200, 'Testa CAPTCHA', `<ul>${choices}</ul>`);
    if (read) return challenge(res, path, ip);
    if (!type || req.method !== 'POST') {
      return reply(res, 405, 'Metoden stöds inte.\n', { allow: type ? 'GET, HEAD, POST' : 'GET, HEAD' });
    }
    if (!sameOrigin(req, proto)) return reply(res, 403, 'Ogiltigt ursprung.\n', { connection: 'close' });
    const form = await readForm(req, res);
    if (!form) return;

    const token = /^(\d{10})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(form.get('token') ?? '');
    if (!token) return challenge(res, path, ip, 400, 'Uppgiften är ogiltig. Prova den nya uppgiften.');
    const [, issued, nonce, signature] = token;
    const seed = `${issued}.${nonce}`;
    const age = nowSeconds() - Number(issued);
    if (age < 0 || age > challengeSeconds ||
        !timingSafeEqual(sign('token', path, ip, seed), Buffer.from(signature, 'hex'))) {
      return challenge(res, path, ip, 400, 'Uppgiften är ogiltig eller har gått ut. Prova den nya uppgiften.');
    }
    // Ta fram samma uppgift som besökaren fick.
    const { answer } = type.puzzle(sign('puzzle', path, ip, seed));
    if (form.get('answer')?.trim() !== answer) {
      return challenge(res, path, ip, 422, 'Fel svar. Prova den nya uppgiften.');
    }
    page(res, 200, type.title, `<p role="status">Rätt svar!</p>
      <p><a href="${path}">Prova igen</a> · <a href="/">Välj en annan CAPTCHA</a></p>`);
  };
}
