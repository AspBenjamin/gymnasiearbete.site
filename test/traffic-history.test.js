import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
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
