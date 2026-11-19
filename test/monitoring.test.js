import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDdosObserver } from '../src/ddos-observer.js';
import { createResponseTimes } from '../src/response-times.js';

test('response times report a median and p95 from the recent window', () => {
  const times = createResponseTimes();
  const { windowMs } = times.snapshot(0);
  times.record(10_000, 0);
  for (const ms of [40, 10, 30, 20]) times.record(ms, 1);

  const recent = times.snapshot(windowMs);
  assert.equal(recent.count, 4);
  assert.equal(recent.medianMs, 25);
  assert.equal(recent.p95Ms, 40);

  const expired = times.snapshot(windowMs + 1);
  assert.equal(expired.count, 0);
  assert.equal(expired.medianMs, null);
  assert.equal(expired.p95Ms, null);
});

test('response times replace the oldest sample when the buffer is full', () => {
  const times = createResponseTimes();
  const { maxSamples } = times.snapshot(0);
  times.record(5, 0);
  for (let index = 1; index <= maxSamples; index++) times.record(100, index);
  assert.equal(times.snapshot(maxSamples).count, maxSamples);
  assert.equal(times.snapshot(300_000).count, maxSamples);
  assert.equal(times.snapshot(300_001).count, maxSamples - 1);
});

test('traffic observations require consecutive windows and log each transition once', t => {
  const log = t.mock.method(console, 'info', () => {});
  const observer = createDdosObserver(100);
  assert.equal(observer.snapshot().rate, null);

  [100, 99, 120].forEach((rate, index) => observer.observe(rate, index));
  assert.equal(observer.snapshot().elevated, false);
  observer.observe(100, 3);
  assert.equal(observer.snapshot().elevated, true);

  [49, 49, 50, 10, 20].forEach((rate, index) => observer.observe(rate, index + 4));
  assert.equal(observer.snapshot().elevated, true);
  observer.observe(30, 9);
  observer.observe(30, 10);
  assert.equal(observer.snapshot().elevated, false);
  assert.deepEqual(observer.snapshot().events, [
    { time: 9, elevated: false, rate: 30, threshold: 100 },
    { time: 3, elevated: true, rate: 100, threshold: 100 }
  ]);
  assert.equal(log.mock.callCount(), 2);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).event, 'ddos_observation');
});
