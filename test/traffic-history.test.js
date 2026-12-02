import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTrafficHistory } from '../src/traffic-history.js';

const snapshotTime = Date.UTC(2026, 10, 19, 10, 0, 3);

function useTemporaryHistory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gymnasie-history-'));
  const previous = process.env.STATE_DIRECTORY;
  process.env.STATE_DIRECTORY = directory;
  const clock = t.mock.method(Date, 'now', () => snapshotTime);
  t.after(() => {
    if (previous === undefined) delete process.env.STATE_DIRECTORY;
    else process.env.STATE_DIRECTORY = previous;

    const traffic = join(directory, 'traffic');
    for (const name of readdirSync(traffic)) unlinkSync(join(traffic, name));
    rmdirSync(traffic);
    rmdirSync(directory);
  });
  return clock.mock;
}

function sample(time, requests, errors = 0) {
  return { time, requests, limited: 0, errors, pageViews: 0, aiRequests: 0, crawlerRequests: 0 };
}

test('the 10-minute view merges samples in the same interval across restarts', t => {
  useTemporaryHistory(t);
  const beforeRestart = createTrafficHistory();
  beforeRestart.append(sample(snapshotTime - 8500, 7));
  beforeRestart.append(sample(snapshotTime - 1800, 2, 1));

  const afterRestart = createTrafficHistory();
  afterRestart.append(sample(snapshotTime - 1000, 3, 2));

  const snapshot = afterRestart.snapshot('10m');
  assert.equal(snapshot.intervalMs, 5000);
  assert.equal(snapshot.windowEnd, snapshotTime);
  assert.equal(snapshot.storageError, false);
  assert.deepEqual(snapshot.history, [sample(snapshotTime - 8000, 7), sample(snapshotTime, 5, 3)]);
});

test('an interval with no samples stays empty as the display window moves forward', t => {
  const clock = useTemporaryHistory(t);
  const history = createTrafficHistory();
  history.append(sample(snapshotTime - 8500, 4));
  const later = snapshotTime + 5 * 60_000;
  clock.mockImplementation(() => later);

  const snapshot = history.snapshot('10m');
  assert.equal(snapshot.windowEnd, later);
  assert.deepEqual(snapshot.history, [sample(snapshotTime - 8000, 4)]);
});

test('all history keeps old traffic and AI counts when daily files are compacted and reloaded', t => {
  const clock = useTemporaryHistory(t);
  const oldTime = snapshotTime - 9 * 86_400_000 - 20_000;
  const older = [
    { ...sample(oldTime - 5000, 7), aiRequests: 4 },
    { ...sample(oldTime, 3), crawlerRequests: 2 }
  ];
  clock.mockImplementation(() => oldTime);
  const original = createTrafficHistory();
  for (const entry of older) original.append(entry);

  clock.mockImplementation(() => snapshotTime);
  const migrated = createTrafficHistory();
  const directory = join(process.env.STATE_DIRECTORY, 'traffic');
  const date = new Date(oldTime).toISOString().slice(0, 10);
  assert.deepEqual(readdirSync(directory), [date + '.hourly.jsonl']);
  const current = { ...sample(snapshotTime, 8), aiRequests: 5 };
  migrated.append(current);

  const all = migrated.snapshot('all');
  assert.equal(all.intervalMs, 3_600_000);
  assert.equal(all.storageError, false);
  assert.deepEqual(all.history, [
    { ...sample(Math.ceil(oldTime / all.intervalMs) * all.intervalMs, 10), aiRequests: 4, crawlerRequests: 2 },
    current
  ]);
  assert.deepEqual(migrated.snapshot('10m').history, [current]);
  assert.deepEqual(createTrafficHistory().snapshot('all'), all);

  // A restart between writing the archive and removing its raw file must not add both.
  writeFileSync(join(directory, date + '.jsonl'), older.map(entry => JSON.stringify(entry)).join('\n'));
  assert.deepEqual(createTrafficHistory().snapshot('all'), all);
});
