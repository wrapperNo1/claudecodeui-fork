import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWeeklyUsageSnapshot,
  parseUsageEvent,
  projectResetFromAnchor,
  splitByCalendarDay,
  splitByRollingDay,
} from '../usage.service.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('parseUsageEvent counts one request per assistant usage line and ignores other lines', () => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-01T10:00:00.000Z',
    requestId: 'r1',
    message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 4, cache_read_input_tokens: 100 } },
  });
  const event = parseUsageEvent(line);
  assert.equal(event?.weight, 1);
  assert.equal(event?.key, 'm1:r1');
  assert.equal(parseUsageEvent(JSON.stringify({ type: 'user', message: {} })), null);
  assert.equal(parseUsageEvent('not json "usage"'), null);
});

test('projectResetFromAnchor repeats the last known reset every 7 days', () => {
  const anchor = Date.UTC(2026, 11, 4, 16);
  assert.equal(projectResetFromAnchor(anchor, anchor - 1), anchor);
  assert.equal(projectResetFromAnchor(anchor, anchor), anchor + 7 * DAY);
  assert.equal(projectResetFromAnchor(anchor, anchor + 20 * DAY), anchor + 21 * DAY);
});

test('rolling split gives seven 24h blocks', () => {
  const slices = splitByRollingDay(1000);
  assert.equal(slices.length, 7);
  assert.deepEqual(slices[6], [1000 + 6 * DAY, 1000 + 7 * DAY]);
});

test('calendar split covers the window exactly with partial first and last days', () => {
  const start = Date.UTC(2026, 11, 4, 16);
  const slices = splitByCalendarDay(start, start + 7 * DAY);
  assert.equal(slices[0][0], start);
  assert.equal(slices[slices.length - 1][1], start + 7 * DAY);
  for (let index = 1; index < slices.length; index += 1) {
    assert.equal(slices[index][0], slices[index - 1][1]);
  }
  assert.ok(slices.length === 8 || slices.length === 7);
});

test('snapshot distributes utilization by weight and dedupes events', async () => {
  const windowEnd = Date.UTC(2026, 11, 4, 16);
  const windowStart = windowEnd - 7 * DAY;
  const snapshot = await buildWeeklyUsageSnapshot({
    now: () => windowStart + 3.5 * DAY,
    fetchAccountUsage: async () => ({ utilizationPct: 40, resetsAtMs: windowEnd }),
    getResetAnchorMs: () => windowEnd,
    loadEvents: async () => [
      { timestampMs: windowStart + HOUR, weight: 100, key: 'a' },
      { timestampMs: windowStart + HOUR, weight: 100, key: 'a' },
      { timestampMs: windowStart + DAY + HOUR, weight: 100, key: 'b' },
      { timestampMs: windowStart - HOUR, weight: 999, key: 'old' },
    ],
  });
  assert.equal(snapshot.source, 'anthropic');
  assert.equal(snapshot.elapsedPct, 50);
  assert.equal(snapshot.rollingDays[0].limitSharePct, 20);
  assert.equal(snapshot.rollingDays[1].limitSharePct, 20);
  assert.equal(snapshot.rollingDays[2].limitSharePct, 0);
  const total = snapshot.calendarDays.reduce((sum, bucket) => sum + (bucket.limitSharePct ?? 0), 0);
  assert.ok(Math.abs(total - 40) < 1e-9);
});

test('snapshot reports how old the account reading is, so a failing endpoint cannot pass an old figure off as current', async () => {
  const windowEnd = Date.UTC(2026, 11, 4, 16);
  const nowMs = windowEnd - 2 * DAY;
  const base = { now: () => nowMs, getResetAnchorMs: () => windowEnd, loadEvents: async () => [] };
  const old = await buildWeeklyUsageSnapshot({
    ...base,
    fetchAccountUsage: async () => ({ utilizationPct: 59, resetsAtMs: windowEnd, readAtMs: nowMs - 16 * HOUR }),
  });
  assert.equal(old.readingAgeMs, 16 * HOUR);
  const unknown = await buildWeeklyUsageSnapshot({ ...base, fetchAccountUsage: async () => ({ utilizationPct: 59, resetsAtMs: windowEnd }) });
  assert.equal(unknown.readingAgeMs, null);
  const none = await buildWeeklyUsageSnapshot({ ...base, fetchAccountUsage: async () => null });
  assert.equal(none.readingAgeMs, null);
});

test('snapshot without account data projects the window from the last reset and has no limit shares', async () => {
  const lastReset = Date.UTC(2026, 11, 4, 16);
  const snapshot = await buildWeeklyUsageSnapshot({
    now: () => lastReset + 2 * DAY,
    fetchAccountUsage: async () => null,
    getResetAnchorMs: () => lastReset,
    loadEvents: async () => [],
  });
  assert.equal(snapshot.source, 'estimate');
  assert.equal(snapshot.windowEndMs, lastReset + 7 * DAY);
  assert.equal(snapshot.utilizationPct, null);
  assert.equal(snapshot.rollingDays[0].limitSharePct, null);
});

test('snapshot fails when the window has never been known', async () => {
  await assert.rejects(
    buildWeeklyUsageSnapshot({
      now: () => Date.UTC(2026, 11, 1),
      fetchAccountUsage: async () => null,
      getResetAnchorMs: () => null,
      loadEvents: async () => [],
    }),
    /window is unknown/,
  );
});
