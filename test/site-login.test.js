import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSiteLogin, loginPath } from '../src/site-login.js';

async function encryptForm(html, path, value) {
  const button = { disabled: true };
  const error = { hidden: true };
  const password = { value };
  let submit;
  let submitted = false;
  const form = {
    dataset: { publicKey: /data-public-key="([^"]+)"/.exec(html)[1] },
    elements: {
      challenge: { value: /name="challenge" value="([^"]+)"/.exec(html)[1] },
      credential: { value: '' }
    },
    querySelector: () => button,
    addEventListener: (_event, listener) => { submit = listener; },
    submit: () => { submitted = true; }
  };
  const nodes = { '#login-form': form, '#login-password': password, '#login-error': error };
  runInNewContext(/<script>([\s\S]+)<\/script>/.exec(html)[1], {
    document: { querySelector: selector => nodes[selector] },
    crypto, TextEncoder, atob, btoa
  });
  await submit({ preventDefault() {} });
  assert.ok(submitted, error.textContent);
  assert.equal(password.value, '');
  return new URLSearchParams({ path, challenge: form.elements.challenge.value, credential: form.elements.credential.value });
}

test('the site login accepts its encrypted form only once and restores the requested page', async t => {
  const password = 'å'.repeat(511) + 'a!';
  const login = createSiteLogin(password, false);
  const server = createServer((req, res) => {
    void login.handle(req, res, {
      ip: '127.0.0.1', path: req.url.split('?', 1)[0], proto: 'http'
    }).catch(error => res.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const destination = '/protected?view=example';
  const page = await fetch(origin + destination);
  assert.equal(page.status, 403);
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const html = await page.text();
  assert.match(html, /name="path" value="\/protected\?view=example"/);
  assert.doesNotMatch(html, /name="password"/);
  const encrypted = await encryptForm(html, destination, password);
  assert.match(encrypted.get('credential'), /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(encrypted.get('credential'), 'base64url').includes(Buffer.from(password)), false);

  const submit = (formOrigin, body = encrypted) => fetch(origin + loginPath, {
    method: 'POST',
    headers: { origin: formOrigin },
    body,
    redirect: 'manual'
  });
  for (const formOrigin of ['null', 'https://another.example']) {
    const rejected = await submit(formOrigin);
    assert.equal(rejected.status, 403);
    assert.equal(await rejected.text(), 'Invalid origin\n');
    assert.equal(rejected.headers.get('set-cookie'), null);
  }

  const cleartext = await submit(origin, new URLSearchParams({ path: destination, password }));
  assert.equal(cleartext.status, 400);
  assert.equal(cleartext.headers.get('set-cookie'), null);
  await cleartext.text();

  const tampered = new URLSearchParams(encrypted);
  const bytes = Buffer.from(tampered.get('credential'), 'base64url');
  bytes[bytes.length - 1] ^= 1;
  tampered.set('credential', bytes.toString('base64url'));
  const invalid = await submit(origin, tampered);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('set-cookie'), null);
  await invalid.text();

  const accepted = await submit(origin);
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get('location'), destination);
  assert.match(accepted.headers.get('set-cookie'), /^gymnasie-site=/);
  await accepted.text();

  const replayed = await submit(origin);
  assert.equal(replayed.status, 400);
  assert.equal(replayed.headers.get('set-cookie'), null);
  const retryHtml = await replayed.text();

  const wrong = await submit(origin, await encryptForm(retryHtml, destination, 'wrong password'));
  assert.equal(wrong.status, 403);
  assert.match(await wrong.text(), /Fel lösenord. 2 försök kvar./);
});
