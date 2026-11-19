import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Reader } from 'mmdb-lib';

const date = new Date();
const output = process.env.GEOIP_DATABASE || fileURLToPath(new URL('../.data/country.mmdb', import.meta.url));
let month = date.toISOString().slice(0, 7);
const download = () => fetch(`https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`, {
  signal: AbortSignal.timeout(30_000)
});

let response = await download();
if (response.status === 404) {
  await response.body?.cancel();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - 1);
  month = date.toISOString().slice(0, 7);
  response = await download();
}
if (!response.ok) throw new Error(`DB-IP download failed with HTTP ${response.status}`);
const database = gunzipSync(Buffer.from(await response.arrayBuffer()));
new Reader(database);
await mkdir(dirname(output), { recursive: true });
await writeFile(`${output}.tmp`, database);
await rename(`${output}.tmp`, output);
console.log(`Installed DB-IP Country Lite ${month}: ${output}`);
