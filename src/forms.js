import { reply } from './proxy.js';

export const escapeHtml = value => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function safePath(value, reservedPrefix) {
  if (typeof value !== 'string' || value.length > 2048 || !/^\/(?!\/)/.test(value) ||
      /[\\\s\u0000-\u001f\u007f]/.test(value) || value.startsWith(reservedPrefix)) return '/';
  return value;
}

export function sameOrigin(req, proto) {
  const url = `${proto}://${req.headers.host}`;
  return URL.canParse(url) && req.headers.origin === new URL(url).origin;
}

export async function readForm(req, res, maxBytes = 4096) {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') {
    reply(res, 415, 'Expected form data\n', { connection: 'close' });
    return null;
  }
  const chunks = [];
  let received = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    received += chunk.length;
    if (received > maxBytes) {
      reply(res, 413, 'Form too large\n', { connection: 'close' });
      return null;
    }
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
