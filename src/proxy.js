import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { Transform } from 'node:stream';

const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

function endToEnd(headers) {
  // Connection kan ange fler huvuden som bara gäller den här anslutningen.
  const connectionHeaders = new Set(headers.connection?.toLowerCase().split(',').map(name => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !hopHeaders.has(name) && !connectionHeaders.has(name)
  ));
}

export function reply(res, status, body, headers = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers
  });
  res.end(body);
}

export function proxy(req, res, { target, ip, proto, maxBody, timeoutMs, totals, onPageView, onUpstreamHeaders }) {
  if (Number(req.headers['content-length']) > maxBody) {
    reply(res, 413, 'Request body too large\n', { connection: 'close' });
    return;
  }

  const headers = endToEnd(req.headers);
  // Rensa klientens vidarebefordringshuvuden innan proxyn sätter sina egna.
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-forwarded-') || name === 'forwarded' ||
        name === 'x-real-ip' || name === 'cf-connecting-ip') delete headers[name];
  }
  if (headers.cookie) {
    const cookies = headers.cookie.split(';').map(cookie => cookie.trim()).filter(cookie =>
      !/^(?:__Host-)?gymnasie-(?:pass|site)=/.test(cookie));
    if (cookies.length) headers.cookie = cookies.join('; ');
    else delete headers.cookie;
  }
  headers.host = target.host;
  headers['x-forwarded-for'] = ip;
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = proto;
  delete headers.expect;
  const hasBody = req.headers['content-length'] || req.headers['transfer-encoding'];
  if (hasBody && !headers['content-length']) headers['transfer-encoding'] = 'chunked';

  const transport = target.protocol === 'https:' ? https : http;
  const started = performance.now();
  const upstream = transport.request(target, { path: req.url, method: req.method, headers });
  let received = 0;
  let failed = false;
  let upstreamResponse;
  const upload = new Transform({
    transform(chunk, _encoding, callback) {
      // Räkna byte under uppladdningen, även när längden saknas i anropet.
      received += chunk.length;
      if (received > maxBody) {
        callback(new Error('Request body too large'));
        return;
      }
      callback(null, chunk);
    }
  });

  function fail(status, message) {
    if (failed || res.destroyed || res.writableFinished) return;
    failed = true;
    if (status >= 500 && !(upstreamResponse?.statusCode >= 500)) totals.errors++;
    if (res.headersSent) res.destroy();
    else reply(res, status, message, { connection: 'close' });
    upstream.destroy();
    upstreamResponse?.destroy();
  }

  const timer = setTimeout(() => fail(504, 'Upstream timeout\n'), timeoutMs);
  res.once('close', () => {
    clearTimeout(timer);
    req.unpipe(upload);
    upload.destroy();
    if (!res.writableFinished || !upstream.writableFinished) upstream.destroy();
    if (!res.writableFinished) upstreamResponse?.destroy();
  });
  req.on('error', () => res.destroy());
  upload.once('error', () => fail(413, 'Request body too large\n'));
  upstream.on('error', () => fail(502, 'Bad gateway\n'));
  upstream.once('upgrade', (_response, socket) => {
    socket.destroy();
    fail(502, 'Unsupported upstream upgrade\n');
  });
  upstream.once('response', response => {
    onUpstreamHeaders?.(performance.now() - started);
    upstreamResponse = response;
    if (response.statusCode >= 500) totals.errors++;
    response.on('error', () => fail(502, 'Bad gateway\n'));
    const responseHeaders = endToEnd(response.headers);
    responseHeaders['cache-control'] = 'private, no-store';
    const contentType = responseHeaders['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (onPageView && response.statusCode >= 200 && response.statusCode < 300 &&
        (contentType === 'text/html' || contentType === 'application/xhtml+xml')) {
      res.once('finish', onPageView);
    }
    res.writeHead(response.statusCode, responseHeaders);
    response.pipe(res);
  });

  if (hasBody) req.pipe(upload).pipe(upstream);
  else upstream.end();
}
