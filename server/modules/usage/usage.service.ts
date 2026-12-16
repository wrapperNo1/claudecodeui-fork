import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// The account endpoint rate-limits quickly (HTTP 429 with a ~5 min retry-after), so successful readings are cached
// for 3 minutes and the last good reading is kept (and persisted) to bridge failures and restarts.
const USAGE_CACHE_TTL_MS = 3 * 60_000;
const USAGE_MIN_BACKOFF_MS = 5 * 60_000;
const USAGE_MAX_BACKOFF_MS = 15 * 60_000;
const USAGE_FAILURE_RETRY_MS = 60_000;
const USAGE_CACHE_FILE = path.join(os.homedir(), '.cloudcli', 'weekly-usage-cache.json');
const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

/** One slice of the weekly window (a calendar day or a 24h block aligned to the reset time). */
export type UsageDayBucket = {
  startMs: number;
  endMs: number;
  /** Number of Claude Code requests (assistant API responses) made inside this slice. */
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
  /**
   * Age of the account reading in ms, or null without one. A large value means the endpoint has been failing
   * (expired login, rate limit) and the figure is old, so the bar must not present it as current.
   */
  readingAgeMs: number | null;
  /** Split by local calendar day (the first and last day are partial). */
  calendarDays: UsageDayBucket[];
  /** Split into seven 24h blocks that start at the weekly reset time. */
  rollingDays: UsageDayBucket[];
};

export type UsageEvent = { timestampMs: number; weight: number; key: string };

/** `readAtMs` is when the figure was read from the account endpoint; a restored reading keeps its original time. */
type AccountUsage = { utilizationPct: number; resetsAtMs: number; readAtMs?: number };

type SnapshotDependencies = {
  now: () => number;
  fetchAccountUsage: () => Promise<AccountUsage | null>;
  /** Reset time of the most recent reading, used to project later weekly windows when the account endpoint is unreachable. */
  getResetAnchorMs: () => number | null;
  loadEvents: (windowStartMs: number) => Promise<UsageEvent[]>;
};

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
  // Each assistant API response is one request, matching the "share of your requests" chart on claude.ai.
  const weight = 1;
  if (!Number.isFinite(timestampMs)) {
    return null;
  }
  // Claude Code can write the same API response more than once (streaming, resume), so dedupe on ids.
  const key = `${message.id ?? ''}:${entry.requestId ?? ''}`;
  return { timestampMs, weight, key: key === ':' ? `${entry.uuid ?? timestampMs}` : key };
}

/**
 * Projects the weekly reset that follows `nowMs` from any earlier known reset time (resets repeat every 7 days).
 * Used only when the account endpoint is unreachable and a previous reading exists.
 */
export function projectResetFromAnchor(anchorMs: number, nowMs: number): number {
  if (anchorMs > nowMs) {
    return anchorMs;
  }
  return anchorMs + Math.ceil((nowMs - anchorMs + 1) / WEEK_MS) * WEEK_MS;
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
  const anchorMs = account ? account.resetsAtMs : dependencies.getResetAnchorMs();
  if (anchorMs === null) {
    // Never had a reading, so the weekly window is unknown; the route reports this as an error.
    throw new Error('Weekly usage window is unknown: the account usage endpoint has not been reachable yet.');
  }
  const windowEndMs = Math.round((account ? anchorMs : projectResetFromAnchor(anchorMs, nowMs)) / 60_000) * 60_000;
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
    readingAgeMs: account?.readAtMs === undefined ? null : Math.max(0, nowMs - account.readAtMs),
    calendarDays: buildBuckets(splitByCalendarDay(windowStartMs, windowEndMs), unique, utilizationPct),
    rollingDays: buildBuckets(splitByRollingDay(windowStartMs), unique, utilizationPct),
  };
}

type TranscriptFile = { file: string; mtimeMs: number; size: number };

async function* walkTranscripts(
  directory: string,
  minMtimeMs: number,
  visited: Set<string> = new Set(),
): AsyncGenerator<TranscriptFile> {
  // Project folders can be symlinks/junctions into a store shared between two OSes (fork), so links are
  // followed; the real path set stops a link loop from recursing forever.
  try {
    const real = await realpath(directory);
    if (visited.has(real)) {
      return;
    }
    visited.add(real);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const target = await stat(full);
        isDirectory = target.isDirectory();
        isFile = target.isFile();
      } catch {
        continue; // Dangling link.
      }
    }
    if (isDirectory) {
      yield* walkTranscripts(full, minMtimeMs, visited);
    } else if (isFile && entry.name.endsWith('.jsonl')) {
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
function createAccountUsageFetcher(
  claudeHome: string,
  now: () => number,
): { fetchAccountUsage: () => Promise<AccountUsage | null>; getResetAnchorMs: () => number | null } {
  let lastGood: AccountUsage | null = null;
  let lastGoodAtMs = 0;
  let nextAttemptAtMs = 0;
  let inFlight: Promise<void> | null = null;
  let restored = false;
  let lastFailure: string | null = null;
  let seenCredentialsMtimeMs = 0;
  const credentialsPath = path.join(claudeHome, '.credentials.json');

  // Logged once per distinct reason: without this, a failing endpoint silently keeps an old figure on screen.
  const fail = (reason: string, retryInMs: number): void => {
    nextAttemptAtMs = now() + retryInMs;
    if (reason !== lastFailure) {
      lastFailure = reason;
      console.warn(`[usage] account usage unavailable (${reason}); keeping the last reading, next try in ${Math.round(retryInMs / 1000)} s`);
    }
  };

  const request = async (): Promise<void> => {
    try {
      const credentials = JSON.parse(await readFile(credentialsPath, 'utf8'));
      const accessToken = credentials?.claudeAiOauth?.accessToken;
      if (typeof accessToken !== 'string' || !accessToken) {
        fail('no access token in .credentials.json', USAGE_FAILURE_RETRY_MS);
        return;
      }
      const response = await fetch(USAGE_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 429) {
        const retryAfterMs = Number(response.headers.get('retry-after')) * 1000;
        fail('HTTP 429', Math.min(USAGE_MAX_BACKOFF_MS, Math.max(USAGE_MIN_BACKOFF_MS, Number.isFinite(retryAfterMs) ? retryAfterMs : 0)));
        return;
      }
      if (!response.ok) {
        // 401 = the login's access token expired; Claude Code renews it the next time it runs on this OS.
        fail(`HTTP ${response.status}`, USAGE_FAILURE_RETRY_MS);
        return;
      }
      const sevenDay = ((await response.json()) as { seven_day?: any })?.seven_day;
      const resetsAtMs = Date.parse(sevenDay?.resets_at);
      if (typeof sevenDay?.utilization !== 'number' || !Number.isFinite(resetsAtMs)) {
        fail('unexpected response shape', USAGE_FAILURE_RETRY_MS);
        return;
      }
      if (lastFailure !== null) {
        console.log('[usage] account usage reading restored');
        lastFailure = null;
      }
      // Prefer the precise figure when present; the integer one is rounded (64.3 is reported as 65).
      const precise = typeof sevenDay.utilization_precise === 'number' ? sevenDay.utilization_precise : sevenDay.utilization;
      lastGood = { utilizationPct: precise, resetsAtMs };
      lastGoodAtMs = now();
      nextAttemptAtMs = 0;
      await mkdir(path.dirname(USAGE_CACHE_FILE), { recursive: true });
      await writeFile(USAGE_CACHE_FILE, JSON.stringify({ ...lastGood, savedAtMs: lastGoodAtMs }));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), USAGE_FAILURE_RETRY_MS);
    }
  };

  const fetchAccountUsage = async () => {
    const nowMs = now();
    // Claude Code rewrites the login file when it renews the token: that is the moment a failing endpoint can
    // work again, so skip any backoff then instead of waiting it out.
    const credentialsMtimeMs = await stat(credentialsPath).then((info) => info.mtimeMs, () => 0);
    if (credentialsMtimeMs > seenCredentialsMtimeMs) {
      seenCredentialsMtimeMs = credentialsMtimeMs;
      nextAttemptAtMs = 0;
    }
    if (!restored) {
      restored = true;
      try {
        const saved = JSON.parse(await readFile(USAGE_CACHE_FILE, 'utf8'));
        if (typeof saved.utilizationPct === 'number' && typeof saved.resetsAtMs === 'number') {
          lastGood = { utilizationPct: saved.utilizationPct, resetsAtMs: saved.resetsAtMs };
          lastGoodAtMs = Number(saved.savedAtMs) || 0;
        }
      } catch {
        // No saved reading yet.
      }
    }
    const fresh = lastGood !== null && nowMs - lastGoodAtMs < USAGE_CACHE_TTL_MS;
    if (!fresh && nowMs >= nextAttemptAtMs) {
      inFlight ??= request().finally(() => {
        inFlight = null;
      });
      await inFlight;
    }
    // A reading from a past week is useless once its reset has passed.
    return lastGood && lastGood.resetsAtMs > nowMs ? { ...lastGood, readAtMs: lastGoodAtMs } : null;
  };

  return { fetchAccountUsage, getResetAnchorMs: () => lastGood?.resetsAtMs ?? null };
}

/** Creates the weekly usage service wired to the real clock, credentials file and transcript directory. */
export function createWeeklyUsageService(claudeHome: string) {
  const now = () => Date.now();
  const account = createAccountUsageFetcher(claudeHome, now);
  const dependencies: SnapshotDependencies = {
    now,
    ...account,
    loadEvents: createTranscriptEventLoader(claudeHome),
  };
  return { getSnapshot: () => buildWeeklyUsageSnapshot(dependencies) };
}
