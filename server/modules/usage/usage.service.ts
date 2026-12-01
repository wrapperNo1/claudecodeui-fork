import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const USAGE_CACHE_TTL_MS = 60_000;
const USAGE_STALE_LIMIT_MS = 15 * 60_000;
const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

// Fallback reset used only when Anthropic's usage endpoint is unreachable:
// Friday 19:00 at UTC+3 (16:00 UTC). Day 5 = Friday.
const FALLBACK_RESET_UTC_DAY = 5;
const FALLBACK_RESET_UTC_HOUR = 16;

/** One slice of the weekly window (a calendar day or a 24h block aligned to the reset time). */
export type UsageDayBucket = {
  startMs: number;
  endMs: number;
  /** Cost-weighted token total that this slice contributed, in input-token equivalents. */
  weight: number;
  /** Share of the weekly limit used inside this slice; null when the real utilization is unknown. */
  limitSharePct: number | null;
};

/** Everything the weekly usage bar needs to render, computed server side. */
export type WeeklyUsageSnapshot = {
  /** 'anthropic' when utilization comes from the account usage endpoint, 'estimate' when only the local split is known. */
  source: 'anthropic' | 'estimate';
  windowStartMs: number;
  windowEndMs: number;
  nowMs: number;
  elapsedPct: number;
  /** Percentage of the weekly limit consumed, or null when the account figure is unavailable. */
  utilizationPct: number | null;
  /** Split by local calendar day (the first and last day are partial). */
  calendarDays: UsageDayBucket[];
  /** Split into seven 24h blocks that start at the weekly reset time. */
  rollingDays: UsageDayBucket[];
};

export type UsageEvent = { timestampMs: number; weight: number; key: string };

type AccountUsage = { utilizationPct: number; resetsAtMs: number };

type SnapshotDependencies = {
  now: () => number;
  fetchAccountUsage: () => Promise<AccountUsage | null>;
  loadEvents: (windowStartMs: number) => Promise<UsageEvent[]>;
};

/** Weights one assistant `usage` block by relative API price so cache reads do not dominate the split. */
function weightUsage(usage: Record<string, unknown>): number {
  const read = (field: string): number => {
    const value = usage[field];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return (
    read('input_tokens')
    + 5 * read('output_tokens')
    + 1.25 * read('cache_creation_input_tokens')
    + 0.1 * read('cache_read_input_tokens')
  );
}

/** Parses one transcript line into a usage event, or null when it carries no assistant usage. */
export function parseUsageEvent(line: string): UsageEvent | null {
  // Cheap pre-filter: most transcript lines are not assistant turns with usage.
  if (!line.includes('"usage"')) {
    return null;
  }
  let entry: any;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  const message = entry?.message;
  if (entry?.type !== 'assistant' || !message?.usage || typeof entry.timestamp !== 'string') {
    return null;
  }
  const timestampMs = Date.parse(entry.timestamp);
  const weight = weightUsage(message.usage);
  if (!Number.isFinite(timestampMs) || weight <= 0) {
    return null;
  }
  // Claude Code can write the same API response more than once (streaming, resume), so dedupe on ids.
  const key = `${message.id ?? ''}:${entry.requestId ?? ''}`;
  return { timestampMs, weight, key: key === ':' ? `${entry.uuid ?? timestampMs}` : key };
}

/** Next weekly reset (Friday 19:00 UTC+3) strictly after `nowMs`, used only when the account endpoint fails. */
export function computeFallbackResetMs(nowMs: number): number {
  const now = new Date(nowMs);
  const todayAtResetHour = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    FALLBACK_RESET_UTC_HOUR,
  );
  const daysAhead = (FALLBACK_RESET_UTC_DAY - now.getUTCDay() + 7) % 7;
  let reset = todayAtResetHour + daysAhead * DAY_MS;
  if (reset <= nowMs) {
    reset += WEEK_MS;
  }
  return reset;
}

/** Splits [startMs, endMs) at local midnights; the first and last slice are usually partial. */
export function splitByCalendarDay(startMs: number, endMs: number): Array<[number, number]> {
  const slices: Array<[number, number]> = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const nextMidnight = new Date(cursor);
    nextMidnight.setHours(24, 0, 0, 0);
    const sliceEnd = Math.min(nextMidnight.getTime(), endMs);
    slices.push([cursor, sliceEnd]);
    cursor = sliceEnd;
  }
  return slices;
}

/** Splits the window into seven 24h blocks that start at the reset time. */
export function splitByRollingDay(startMs: number): Array<[number, number]> {
  return Array.from({ length: 7 }, (_, index): [number, number] => [
    startMs + index * DAY_MS,
    startMs + (index + 1) * DAY_MS,
  ]);
}

/** Sums event weights per slice and converts each slice into a share of the weekly limit. */
export function buildBuckets(
  slices: Array<[number, number]>,
  events: UsageEvent[],
  utilizationPct: number | null,
): UsageDayBucket[] {
  const weights = slices.map(([start, end]) =>
    events.reduce(
      (sum, event) => (event.timestampMs >= start && event.timestampMs < end ? sum + event.weight : sum),
      0,
    ),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return slices.map(([startMs, endMs], index) => {
    let limitSharePct: number | null = null;
    if (utilizationPct !== null) {
      limitSharePct = total === 0 ? 0 : (utilizationPct * weights[index]) / total;
    }
    return { startMs, endMs, weight: weights[index], limitSharePct };
  });
}

/** Assembles the snapshot from the account figure (if any) and the local per-day token split. */
export async function buildWeeklyUsageSnapshot(dependencies: SnapshotDependencies): Promise<WeeklyUsageSnapshot> {
  const nowMs = dependencies.now();
  const account = await dependencies.fetchAccountUsage();
  const windowEndMs = account ? Math.round(account.resetsAtMs / 60_000) * 60_000 : computeFallbackResetMs(nowMs);
  const windowStartMs = windowEndMs - WEEK_MS;
  const utilizationPct = account ? account.utilizationPct : null;

  const events = await dependencies.loadEvents(windowStartMs);
  const seen = new Set<string>();
  const unique = events.filter((event) => {
    if (event.timestampMs < windowStartMs || event.timestampMs >= windowEndMs || seen.has(event.key)) {
      return false;
    }
    seen.add(event.key);
    return true;
  });

  return {
    source: account ? 'anthropic' : 'estimate',
    windowStartMs,
    windowEndMs,
    nowMs,
    elapsedPct: Math.min(100, Math.max(0, ((nowMs - windowStartMs) / WEEK_MS) * 100)),
    utilizationPct,
    calendarDays: buildBuckets(splitByCalendarDay(windowStartMs, windowEndMs), unique, utilizationPct),
    rollingDays: buildBuckets(splitByRollingDay(windowStartMs), unique, utilizationPct),
  };
}

type TranscriptFile = { file: string; mtimeMs: number; size: number };

async function* walkTranscripts(directory: string, minMtimeMs: number): AsyncGenerator<TranscriptFile> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkTranscripts(full, minMtimeMs);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const info = await stat(full);
        if (info.mtimeMs >= minMtimeMs) {
          yield { file: full, mtimeMs: info.mtimeMs, size: info.size };
        }
      } catch {
        // File vanished between readdir and stat; skip it.
      }
    }
  }
}

/** Reads assistant usage events from local Claude Code transcripts, reusing parsed files whose mtime and size are unchanged. */
function createTranscriptEventLoader(claudeHome: string): (windowStartMs: number) => Promise<UsageEvent[]> {
  const fileCache = new Map<string, { signature: string; events: UsageEvent[] }>();
  return async (windowStartMs) => {
    const events: UsageEvent[] = [];
    const live = new Set<string>();
    for await (const { file, mtimeMs, size } of walkTranscripts(path.join(claudeHome, 'projects'), windowStartMs)) {
      live.add(file);
      const signature = `${mtimeMs}:${size}`;
      let cached = fileCache.get(file);
      if (!cached || cached.signature !== signature) {
        const parsed: UsageEvent[] = [];
        const lines = readline.createInterface({
          input: createReadStream(file, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });
        for await (const line of lines) {
          const event = parseUsageEvent(line);
          if (event) {
            parsed.push(event);
          }
        }
        cached = { signature, events: parsed };
        fileCache.set(file, cached);
      }
      events.push(...cached.events);
    }
    for (const file of fileCache.keys()) {
      if (!live.has(file)) {
        fileCache.delete(file);
      }
    }
    return events;
  };
}

/** Reads the weekly utilization from Anthropic's account usage endpoint using Claude Code's own OAuth login. */
function createAccountUsageFetcher(claudeHome: string, now: () => number): () => Promise<AccountUsage | null> {
  let cached: { value: AccountUsage | null; atMs: number } | null = null;
  let inFlight: Promise<AccountUsage | null> | null = null;

  const request = async (): Promise<AccountUsage | null> => {
    try {
      const credentials = JSON.parse(await readFile(path.join(claudeHome, '.credentials.json'), 'utf8'));
      const accessToken = credentials?.claudeAiOauth?.accessToken;
      if (typeof accessToken !== 'string' || !accessToken) {
        return null;
      }
      const response = await fetch(USAGE_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        return null;
      }
      const sevenDay = ((await response.json()) as { seven_day?: any })?.seven_day;
      const resetsAtMs = Date.parse(sevenDay?.resets_at);
      if (typeof sevenDay?.utilization !== 'number' || !Number.isFinite(resetsAtMs)) {
        return null;
      }
      return { utilizationPct: sevenDay.utilization, resetsAtMs };
    } catch {
      return null;
    }
  };

  return async () => {
    const nowMs = now();
    if (cached && nowMs - cached.atMs < USAGE_CACHE_TTL_MS) {
      return cached.value;
    }
    inFlight ??= request().finally(() => {
      inFlight = null;
    });
    const value = await inFlight;
    // A transient failure keeps the last good figure for a while instead of flapping to "estimate".
    if (value === null && cached?.value && nowMs - cached.atMs < USAGE_STALE_LIMIT_MS) {
      return cached.value;
    }
    cached = { value, atMs: nowMs };
    return value;
  };
}

/** Creates the weekly usage service wired to the real clock, credentials file and transcript directory. */
export function createWeeklyUsageService(claudeHome: string) {
  const now = () => Date.now();
  const dependencies: SnapshotDependencies = {
    now,
    fetchAccountUsage: createAccountUsageFetcher(claudeHome, now),
    loadEvents: createTranscriptEventLoader(claudeHome),
  };
  return { getSnapshot: () => buildWeeklyUsageSnapshot(dependencies) };
}
