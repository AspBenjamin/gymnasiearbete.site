import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const retentionMs = 7 * day;
const archiveInterval = 5 * minute;
export const sampleInterval = 5000;
const fields = ['requests', 'limited', 'errors', 'pageViews', 'aiRequests', 'crawlerRequests'];
const periods = new Map([
  ['10m', { windowMs: 10 * minute, intervalMs: sampleInterval }],
  ['1h', { windowMs: hour, intervalMs: 30_000 }],
  ['24h', { windowMs: day, intervalMs: 10 * minute }],
  ['7d', { windowMs: retentionMs, intervalMs: hour }]
]);
const dateOf = time => new Date(time).toISOString().slice(0, 10);

function addToBucket(buckets, sample, intervalMs) {
  const time = Math.ceil(sample.time / intervalMs) * intervalMs;
  let bucket = buckets.get(time);
  if (!bucket) {
    bucket = { time, requests: 0, limited: 0, errors: 0, pageViews: 0, aiRequests: 0, crawlerRequests: 0 };
    buckets.set(time, bucket);
  }
  for (const key of fields) bucket[key] += sample[key];
}

export function createTrafficHistory() {
  const directory = join(process.env.STATE_DIRECTORY || '.data', 'traffic');
  const archive = new Map();
  const recent = [];
  let lastDay;
  let storageError = false;

  function retain(sample, now) {
    if (sample.time > now - retentionMs) addToBucket(archive, sample, archiveInterval);
    if (sample.time > now - hour) recent.push(sample);
  }

  function files(now) {
    const cutoff = dateOf(now - retentionMs);
    return readdirSync(directory).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().filter(name => {
      if (name.slice(0, 10) >= cutoff) return true;
      unlinkSync(join(directory, name));
      return false;
    });
  }

  function report(error) {
    if (!storageError) console.error('Could not save or load traffic history:', error.message);
    storageError = true;
  }

  try {
    mkdirSync(directory, { recursive: true });
    const now = Date.now();
    for (const name of files(now)) {
      const lines = readFileSync(join(directory, name), 'utf8').split('\n');
      for (const line of lines) {
        if (!line) continue;
        let sample;
        try {
          sample = JSON.parse(line);
        } catch {
          continue;
        }
        if (Number.isSafeInteger(sample?.time) && sample.time <= now &&
            fields.every(key => Number.isSafeInteger(sample[key]) && sample[key] >= 0)) retain(sample, now);
      }
    }
    lastDay = dateOf(now);
  } catch (error) {
    report(error);
  }

  return {
    append(sample) {
      retain(sample, sample.time);
      while (recent[0]?.time <= sample.time - hour) recent.shift();
      for (const time of archive.keys()) {
        if (time <= sample.time - retentionMs) archive.delete(time);
        else break;
      }
      const date = dateOf(sample.time);
      try {
        // Börja på en ny rad om förra skrivningen avbröts.
        const row = JSON.stringify(sample);
        appendFileSync(join(directory, date + '.jsonl'), `\n${row}\n`, { mode: 0o600 });
        if (date !== lastDay) {
          files(sample.time);
          lastDay = date;
        }
        storageError = false;
      } catch (error) {
        report(error);
      }
    },
    snapshot(period) {
      const { intervalMs, windowMs } = periods.get(period) ?? periods.get('10m');
      const windowEnd = Date.now();
      const cutoff = windowEnd - windowMs;
      const buckets = new Map();
      const source = windowMs <= hour ? recent : archive.values();
      for (const sample of source) {
        if (sample.time > cutoff) addToBucket(buckets, sample, intervalMs);
      }
      const history = [...buckets.values()]
        .sort((a, b) => a.time - b.time)
        .map(sample => ({ ...sample, time: Math.min(sample.time, windowEnd) }));
      return { intervalMs, windowMs, windowEnd, history, storageError };
    }
  };
}
