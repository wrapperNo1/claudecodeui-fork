import { useCallback, useEffect, useRef, useState } from 'react';

import { authenticatedFetch } from '@/shared/api';
import type { WeeklyUsageGrouping, WeeklyUsageSnapshot } from '@/shared/types';

const REFRESH_INTERVAL_MS = 60_000;
const GROUPING_STORAGE_KEY = 'cloudcli.weeklyUsage.grouping';

function readStoredGrouping(): WeeklyUsageGrouping {
  try {
    return window.localStorage.getItem(GROUPING_STORAGE_KEY) === 'reset' ? 'reset' : 'calendar';
  } catch {
    return 'calendar';
  }
}

/** Used by WeeklyUsageBar to poll the weekly usage snapshot and remember the day/24h grouping choice. */
export function useWeeklyUsage() {
  const [snapshot, setSnapshot] = useState<WeeklyUsageSnapshot | null>(null);
  const [hasError, setHasError] = useState(false);
  const [grouping, setGroupingState] = useState<WeeklyUsageGrouping>(readStoredGrouping);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    try {
      const response = await authenticatedFetch('/api/usage/weekly');
      if (!response.ok) {
        throw new Error(`Usage request failed (${response.status})`);
      }
      setSnapshot((await response.json()) as WeeklyUsageSnapshot);
      setHasError(false);
    } catch {
      setHasError(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => {
      // Skip background tabs; the visibility handler below refreshes when the tab returns.
      if (document.visibilityState === 'visible') {
        void refresh();
      }
      setNowMs(Date.now());
    }, REFRESH_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now());
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const setGrouping = useCallback((next: WeeklyUsageGrouping) => {
    setGroupingState(next);
    try {
      window.localStorage.setItem(GROUPING_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable (private mode); the choice then lasts for this page load only.
    }
  }, []);

  return { snapshot, hasError, grouping, setGrouping, nowMs };
}
