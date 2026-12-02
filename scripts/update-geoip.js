import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Reader } from 'mmdb-lib';

const output = process.env.GEOIP_DATABASE || fileURLToPath(new URL('../.data/country.mmdb', import.meta.url));
const releases = 'https://github.com/sapics/ip-location-db/releases/download';
const filename = 'user-country.mmdb';
const download = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Country database download failed with HTTP ${response.status}`);
  return response;
};
const [databaseResponse, checksumResponse] = await Promise.all([
  download(`${releases}/latest/${filename}`),
  download(`${releases}/checksum/${filename}.sha256`)
]);
const [data, checksum] = await Promise.all([databaseResponse.arrayBuffer(), checksumResponse.text()]);
const database = Buffer.from(data);
const digest = createHash('sha256').update(database).digest('hex');
if (checksum.trim() !== `${digest}  ${filename}`) throw new Error('Country database checksum mismatch');
new Reader(database);

await mkdir(dirname(output), { recursive: true });
const staged = `${output}.${randomUUID()}.tmp`;
try {
  await writeFile(staged, database, { flag: 'wx', flush: true });
  await rename(staged, output);
} finally {
  await rm(staged, { force: true });
}
console.log(`Installed ip-location-db user-country: ${output}`);
