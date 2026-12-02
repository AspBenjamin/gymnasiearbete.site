import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const detailedHistoryMs = 7 * day;
const archiveInterval = 5 * minute;
export const sampleInterval = 5000;
const maxGraphBuckets = 240;
const graphIntervals = [sampleInterval, 30_000, archiveInterval, 10 * minute, 30 * minute,
  hour, 2 * hour, 4 * hour, 6 * hour, 12 * hour, day];
const fields = ['requests', 'limited', 'errors', 'pageViews', 'aiRequests', 'crawlerRequests'];
const periods = new Map([
  ['10m', { windowMs: 10 * minute, intervalMs: sampleInterval }],
  ['1h', { windowMs: hour, intervalMs: 30_000 }],
  ['24h', { windowMs: day, intervalMs: 10 * minute }],
  ['7d', { windowMs: detailedHistoryMs, intervalMs: hour }]
]);
const rawFile = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const hourlyFile = /^(\d{4}-\d{2}-\d{2})\.hourly\.jsonl$/;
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

function* readSamples(path) {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    let sample;
    try {
      sample = JSON.parse(line);
    } catch {
      continue;
    }
    if (Number.isSafeInteger(sample?.time) &&
        fields.every(key => Number.isSafeInteger(sample[key]) && sample[key] >= 0)) yield sample;
  }
}

export function createTrafficHistory() {
  const directory = join(process.env.STATE_DIRECTORY || '.data', 'traffic');
  const hourly = new Map();
  const archive = new Map();
  const recent = [];
  let firstTime = Infinity;
  let lastDay;
  let storageError = false;

  function retain(sample, now, compacted = false) {
    firstTime = Math.min(firstTime, compacted ? sample.time - hour + 1 : sample.time);
    addToBucket(hourly, sample, hour);
    if (!compacted && sample.time > now - detailedHistoryMs) addToBucket(archive, sample, archiveInterval);
    if (!compacted && sample.time > now - hour) recent.push(sample);
  }

  function compactOlderDays(now, names) {
    const cutoff = dateOf(now - detailedHistoryMs);
    for (const name of names) {
      const date = name.slice(0, 10);
      if (!rawFile.test(name) || date >= cutoff) continue;
      const source = join(directory, name);
      const destination = join(directory, date + '.hourly.jsonl');
      const buckets = new Map();
      for (const sample of readSamples(source)) addToBucket(buckets, sample, hour);
      const data = [...buckets.values()].map(sample => JSON.stringify(sample)).join('\n') + '\n';
      writeFileSync(destination + '.tmp', data, { mode: 0o600, flush: true });
      renameSync(destination + '.tmp', destination);
      unlinkSync(source);
    }
  }

  function report(error) {
    if (!storageError) console.error('Could not save or load traffic history:', error.message);
    storageError = true;
  }

  try {
    mkdirSync(directory, { recursive: true });
    const now = Date.now();
    const names = readdirSync(directory).sort();
    const raw = new Set(names.filter(name => rawFile.test(name)));
    for (const name of names) {
      const compacted = hourlyFile.exec(name);
      // Om processen avbröts under komprimeringen finns båda filerna.
      if (!raw.has(name) && (!compacted || raw.has(compacted[1] + '.jsonl'))) continue;
      for (const sample of readSamples(join(directory, name))) {
        if (sample.time <= now) retain(sample, now, Boolean(compacted));
      }
    }
    compactOlderDays(now, raw);
    lastDay = dateOf(now);
  } catch (error) {
    report(error);
  }

  return {
    append(sample) {
      retain(sample, sample.time);
      while (recent[0]?.time <= sample.time - hour) recent.shift();
      for (const time of archive.keys()) {
        if (time <= sample.time - detailedHistoryMs) archive.delete(time);
        else break;
      }
      const date = dateOf(sample.time);
      try {
        // Börja på en ny rad om förra skrivningen avbröts.
        const row = JSON.stringify(sample);
        appendFileSync(join(directory, date + '.jsonl'), `\n${row}\n`, { mode: 0o600 });
        if (date !== lastDay) {
          compactOlderDays(sample.time, readdirSync(directory));
          lastDay = date;
        }
        storageError = false;
      } catch (error) {
        report(error);
      }
    },
    snapshot(period) {
      const windowEnd = Date.now();
      const all = period === 'all';
      let periodSettings = periods.get(period) ?? periods.get('10m');
      let source = periodSettings.windowMs <= hour ? recent : archive.values();
      if (all) {
        const start = Math.min(firstTime, windowEnd);
        const duration = windowEnd - start;
        const resolution = duration < hour ? sampleInterval : duration < detailedHistoryMs ? archiveInterval : hour;
        const minimum = Math.max(resolution, duration / (maxGraphBuckets - 1));
        const intervalMs = graphIntervals.find(interval => interval >= minimum) ?? Math.ceil(minimum / day) * day;
        const windowStart = Math.ceil(start / intervalMs) * intervalMs - intervalMs;
        periodSettings = { intervalMs, windowMs: windowEnd - windowStart };
        source = resolution === sampleInterval ? recent : (resolution === archiveInterval ? archive : hourly).values();
      }
      const { intervalMs, windowMs } = periodSettings;
      const cutoff = all ? -Infinity : windowEnd - windowMs;
      const buckets = new Map();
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
