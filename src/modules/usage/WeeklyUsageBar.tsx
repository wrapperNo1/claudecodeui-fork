import { memo, useMemo } from 'react';

import { useWeeklyUsage } from '@/modules/usage/hooks/useWeeklyUsage';
import type { WeeklyUsageDay, WeeklyUsageGrouping } from '@/shared/types';

// Deliberately outside the app theme: seven-plus muted rainbow hues so adjacent days stay easy to tell apart
// in both light and dark mode. The eighth colour only appears for the calendar view, where Friday is split in two.
const SEGMENT_COLORS = [
  '#d0605c', // red
  '#d98a45', // orange
  '#c9ac3f', // yellow
  '#5fa862', // green
  '#3fa3ad', // cyan
  '#4f82d1', // blue
  '#8c68cc', // violet
  '#c8609f', // magenta
];

const dayLabelFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const resetFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const hourFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });

function formatPct(value: number): string {
  return value >= 10 ? `${Math.round(value)}%` : `${value.toFixed(1)}%`;
}

function formatRemaining(ms: number): string {
  if (ms <= 0) {
    return 'now';
  }
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function dayLabel(day: WeeklyUsageDay, grouping: WeeklyUsageGrouping): string {
  const weekday = dayLabelFormat.format(day.startMs);
  return grouping === 'reset' ? `${weekday} ${hourFormat.format(day.startMs)}` : weekday;
}

function GroupingToggle({
  grouping,
  onChange,
}: {
  grouping: WeeklyUsageGrouping;
  onChange: (next: WeeklyUsageGrouping) => void;
}) {
  const options: Array<{ value: WeeklyUsageGrouping; label: string; title: string }> = [
    { value: 'calendar', label: 'Day', title: 'Consumption per calendar day' },
    { value: 'reset', label: '24h', title: 'Consumption per 24h block aligned with the weekly reset' },
  ];
  return (
    <div role="group" aria-label="Group consumption by" className="flex shrink-0 overflow-hidden rounded-md border border-border text-[11px]">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          aria-pressed={grouping === option.value}
          onClick={() => onChange(option.value)}
          className={`px-2 py-0.5 transition-colors ${
            grouping === option.value
              ? 'bg-primary text-primary-foreground'
              : 'bg-transparent text-muted-foreground hover:bg-muted'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Rendered by ProjectWorkspaceShell as the always-visible weekly Claude usage bar at the top of the page. */
function WeeklyUsageBar() {
  const { snapshot, hasError, grouping, setGrouping, nowMs } = useWeeklyUsage();

  const days = useMemo(
    () => (snapshot ? (grouping === 'reset' ? snapshot.rollingDays : snapshot.calendarDays) : []),
    [snapshot, grouping],
  );

  if (!snapshot) {
    return hasError ? (
      <div className="border-b border-border bg-card px-3 py-1 text-[11px] text-muted-foreground">
        Weekly usage unavailable
      </div>
    ) : null;
  }

  const windowMs = snapshot.windowEndMs - snapshot.windowStartMs;
  const elapsedPct = Math.min(100, Math.max(0, ((nowMs - snapshot.windowStartMs) / windowMs) * 100));
  const usedPct = snapshot.utilizationPct;
  const hasUsage = usedPct !== null;
  const remaining = formatRemaining(snapshot.windowEndMs - nowMs);
  // Burning faster than time passes means the limit would run out before the reset.
  const aheadOfPace = hasUsage && usedPct > elapsedPct;

  return (
    <div
      className="shrink-0 border-b border-border bg-card px-3 pb-1.5 pt-1 sm:px-4"
      style={{ paddingTop: 'max(0.25rem, env(safe-area-inset-top))' }}
      data-testid="weekly-usage-bar"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-5 sm:flex-nowrap">
        <div className="order-1 flex min-w-0 shrink-0 flex-wrap items-center gap-x-3 sm:flex-nowrap sm:whitespace-nowrap">
          <span className="font-medium text-foreground">Weekly</span>
          <span className={aheadOfPace ? 'font-medium text-amber-500' : 'text-foreground'} title="Share of the weekly limit used">
            {hasUsage ? `${formatPct(usedPct)} used` : 'usage n/a'}
          </span>
          <span className="text-muted-foreground" title="Share of the week between resets that has passed">
            {formatPct(elapsedPct)} elapsed
          </span>
          <span className="hidden text-muted-foreground sm:inline">
            resets {resetFormat.format(snapshot.windowEndMs)} · in {remaining}
          </span>
          <span className="text-muted-foreground sm:hidden">resets in {remaining}</span>
        </div>
        {/* Desktop: the bar sits between the stats and the toggle; mobile: it wraps onto its own line. */}
        <div className="order-3 w-full sm:order-2 sm:w-auto sm:min-w-0 sm:max-w-lg sm:flex-1">
        <div
          className="relative h-3 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Weekly usage"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={hasUsage ? Math.round(usedPct) : undefined}
        >
          {hasUsage && (
            <div className="absolute inset-y-0 left-0 flex" style={{ width: `${Math.min(100, usedPct)}%` }}>
              {days.map((day, index) => {
                const share = day.limitSharePct ?? 0;
                if (share <= 0) {
                  return null;
                }
                return (
                  <div
                    key={day.startMs}
                    className="h-full border-r border-card/70 last:border-r-0"
                    style={{
                      // Widths are relative to the filled part so the segments always add up to the used share.
                      width: `${(share / usedPct) * 100}%`,
                      backgroundColor: SEGMENT_COLORS[index % SEGMENT_COLORS.length],
                    }}
                    title={`${dayLabel(day, grouping)}: ${formatPct(share)} of the weekly limit`}
                  />
                );
              })}
            </div>
          )}
          <div
            className="absolute inset-y-0 w-0.5 bg-foreground/80"
            style={{ left: `calc(${elapsedPct}% - 1px)` }}
            title={`${formatPct(elapsedPct)} of the week has passed`}
          />
        </div>
          <div className="relative mt-0.5 h-1 rounded-full bg-muted/60" aria-hidden="true">
          <div className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/40" style={{ width: `${elapsedPct}%` }} />
          {days.slice(1).map((day) => (
            <div
              key={day.startMs}
              className="absolute inset-y-0 w-px bg-border"
              style={{ left: `${((day.startMs - snapshot.windowStartMs) / windowMs) * 100}%` }}
            />
          ))}
        </div>
        </div>
        <div className="order-2 ml-auto sm:order-3">
          <GroupingToggle grouping={grouping} onChange={setGrouping} />
        </div>
      </div>


      {hasUsage && (
        <ul className="mt-1 flex gap-x-3 gap-y-0.5 overflow-x-auto whitespace-nowrap pb-0.5 text-[10px] text-muted-foreground sm:flex-wrap sm:justify-end sm:overflow-visible">
          {days.map((day, index) => (
            <li key={day.startMs} className="flex shrink-0 items-center gap-1">
              <span
                className="inline-block h-2 w-2 rounded-sm"
                style={{ backgroundColor: SEGMENT_COLORS[index % SEGMENT_COLORS.length] }}
              />
              {dayLabel(day, grouping)} {formatPct(day.limitSharePct ?? 0)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default memo(WeeklyUsageBar);
