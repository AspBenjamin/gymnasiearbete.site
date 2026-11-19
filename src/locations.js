import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Reader } from 'mmdb-lib';

export const databasePath = process.env.GEOIP_DATABASE ||
  fileURLToPath(new URL('../.data/country.mmdb', import.meta.url));
const points = JSON.parse(readFileSync(new URL('./country-points.json', import.meta.url), 'utf8'));
let reader;
try {
  reader = new Reader(readFileSync(databasePath));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
export const locationDatabase = Boolean(reader);

export function countryCode(ip) {
  if (!reader || ip === '::1' || ip.startsWith('127.')) return null;
  try {
    return reader.get(ip)?.country?.iso_code ?? null;
  } catch {
    return null;
  }
}

export function findCountry(ip) {
  const country = countryCode(ip);
  const point = points[country];
  if (!point) return null;
  const [longitude, latitude] = point;
  return { country, longitude, latitude };
}
