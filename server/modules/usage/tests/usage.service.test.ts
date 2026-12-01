import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWeeklyUsageSnapshot,
  computeFallbackResetMs,
  parseUsageEvent,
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

test('fallback reset is the next Friday 19:00 at UTC+3', () => {
  // Tuesday 2026-12-01 12:00 UTC -> Friday 2026-12-04 16:00 UTC
  assert.equal(computeFallbackResetMs(Date.UTC(2026, 11, 1, 12)), Date.UTC(2026, 11, 4, 16));
  // Just after this Friday's reset -> the following Friday
  assert.equal(computeFallbackResetMs(Date.UTC(2026, 11, 4, 16, 1)), Date.UTC(2026, 11, 11, 16));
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

test('snapshot without account data reports an estimate with no limit shares', async () => {
  const snapshot = await buildWeeklyUsageSnapshot({
    now: () => Date.UTC(2026, 11, 1, 12),
    fetchAccountUsage: async () => null,
    loadEvents: async () => [],
  });
  assert.equal(snapshot.source, 'estimate');
  assert.equal(snapshot.utilizationPct, null);
  assert.equal(snapshot.rollingDays[0].limitSharePct, null);
});
