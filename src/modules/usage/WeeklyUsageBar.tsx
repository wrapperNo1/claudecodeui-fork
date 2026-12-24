import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { MachineBadge } from '@/modules/machine';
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

/** An account reading older than this is flagged as stale (the server refreshes it every few minutes). */
const STALE_READING_MS = 15 * 60_000;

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

/** Full tooltip text for one segment. */
function segmentText(day: WeeklyUsageDay, grouping: WeeklyUsageGrouping): string {
  const end = new Date(day.endMs);
  const range = grouping === 'reset' ? ` (to ${dayLabelFormat.format(end)} ${hourFormat.format(end)})` : '';
  return `${dayLabel(day, grouping)}${range}: ${formatPct(day.limitSharePct ?? 0)} of the weekly limit · ${day.weight.toLocaleString()} requests`;
}

/** Horizontal centre of a segment as a percentage of the full bar, clamped so the tooltip stays on screen. */
function tooltipLeftPct(days: WeeklyUsageDay[], index: number, usedPct: number): number {
  const before = days.slice(0, index).reduce((sum, day) => sum + (day.limitSharePct ?? 0), 0);
  const centre = before + (days[index].limitSharePct ?? 0) / 2;
  return Math.min(80, Math.max(20, Math.min(centre, usedPct)));
}

// Divs, not buttons: index.css forces "button:hover { background-color: inherit !important }" on touch devices,
// which wipes out a button's background (the active highlight and the segment colors) after a tap.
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
    <div role="radiogroup" aria-label="Group consumption by" className="flex h-5 shrink-0 overflow-hidden rounded-md border border-border text-[11px]">
      {options.map((option) => (
        <div
          key={option.value}
          role="radio"
          tabIndex={0}
          title={option.title}
          aria-checked={grouping === option.value}
          onClick={() => onChange(option.value)}
          // Inline cursor: the .cursor-pointer class is hit by the touch-device "hover: inherit !important" rule in index.css.
          style={{ cursor: 'pointer' }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onChange(option.value);
            }
          }}
          className={`flex h-full items-center px-2 leading-none transition-colors ${
            grouping === option.value
              ? 'bg-primary text-primary-foreground'
              : 'bg-transparent text-muted-foreground hover:bg-muted'
          }`}
        >
          {option.label}
        </div>
      ))}
    </div>
  );
}

/** Rendered by ProjectWorkspaceShell as the always-visible weekly Claude usage bar at the top of the page. */
function WeeklyUsageBar() {
  const { snapshot, hasError, grouping, setGrouping, nowMs } = useWeeklyUsage();

  // Segment whose full text is shown in the tooltip (hover on desktop, tap on touch screens).
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  // Width of the bar in pixels, so a segment only shows its number when the number fits inside it.
  const [barElement, setBarElement] = useState<HTMLDivElement | null>(null);
  const [barWidthPx, setBarWidthPx] = useState(0);
  useEffect(() => {
    if (!barElement) {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => setBarWidthPx(entry.contentRect.width));
    observer.observe(barElement);
    return () => observer.disconnect();
  }, [barElement]);

  // Phones: keep the toggle on row 1 when the stats leave room for it, otherwise put it beside the bar on row 2.
  const rowRef = useRef<HTMLDivElement | null>(null);
  const statsRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLDivElement | null>(null);
  const [toggleOnFirstRow, setToggleOnFirstRow] = useState(true);
  // Only used to re-render (and so re-measure) when the row is resized.
  const [, setRowWidthPx] = useState(0);
  const hasSnapshot = snapshot !== null;
  useEffect(() => {
    const row = rowRef.current;
    if (!row) {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => setRowWidthPx(entry.contentRect.width));
    observer.observe(row);
    return () => observer.disconnect();
  }, [hasSnapshot]);
  // Runs after every render: the stats text changes with each reading, which a size observer would not report.
  // No dependency list on purpose; the state only changes when the answer flips, so it cannot loop.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const row = rowRef.current;
    const stats = statsRef.current;
    const toggle = toggleRef.current;
    if (!row || !stats || !toggle) {
      return;
    }
    const columnGapPx = parseFloat(getComputedStyle(row).columnGap) || 0;
    // scrollWidth is the stats' natural one-line width, even while the column squeezes it.
    const fits = stats.scrollWidth + columnGapPx + toggle.offsetWidth <= row.clientWidth;
    setToggleOnFirstRow((current) => (current === fits ? current : fits));
  });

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
  // The account figure normally refreshes every few minutes; an old one is shown, but flagged.
  const readingAgeMs = snapshot.readingAgeMs ?? 0;
  const isStale = readingAgeMs > STALE_READING_MS;
  const remaining = formatRemaining(snapshot.windowEndMs - nowMs);
  // When usage is ahead of the clock, show how long until elapsed time reaches the used share (assuming no more use).
  const catchUpMs = hasUsage && usedPct > elapsedPct ? ((usedPct - elapsedPct) / 100) * windowMs : null;
  // Burning faster than time passes means the limit would run out before the reset.
  const aheadOfPace = hasUsage && usedPct > elapsedPct;

  return (
    <div
      className="shrink-0 border-b border-border bg-card px-3 pb-1 pt-1 sm:px-4"
      style={{ paddingTop: 'max(0.25rem, env(safe-area-inset-top))' }}
      data-testid="weekly-usage-bar"
    >
      {/* Phone: stats fill row 1, the bar and the toggle share row 2. Desktop: stats | bar | toggle on one row. */}
      <div ref={rowRef} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-[11px] leading-5 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-3">
        <div ref={statsRef} className={`${toggleOnFirstRow ? 'col-span-1' : 'col-span-2'} flex min-w-0 items-center gap-x-2 overflow-hidden whitespace-nowrap sm:col-span-1 sm:gap-x-3`}>
          <MachineBadge />
          <span className="hidden font-medium text-foreground sm:inline">Weekly</span>
          <span className={aheadOfPace ? 'font-medium text-amber-500' : 'text-foreground'} title="Share of the weekly limit used">
            {hasUsage ? `${formatPct(usedPct)} used` : 'usage n/a'}
          </span>
          {hasUsage && isStale ? (
            <span
              className="text-amber-500"
              title="The account usage endpoint has not answered since this reading, so the real figure is probably higher. Claude Code renews the login (and fixes this) the next time it runs on this OS."
            >
              stale {formatRemaining(readingAgeMs)} old
            </span>
          ) : null}
          <span className="text-muted-foreground" title="Share of the week between resets that has passed">
            {formatPct(elapsedPct)} elapsed
          </span>
          {catchUpMs !== null ? (
            <>
              <span className="text-amber-500" title="Time until the elapsed share of the week reaches the used share, if you stop now">
                catch-up <span className="hidden sm:inline">{formatRemaining(catchUpMs)}</span>
                <span className="sm:hidden">{formatRemaining(catchUpMs).split(' ')[0]}</span>
              </span>
              <span className="text-muted-foreground" title={`Weekly reset: ${resetFormat.format(snapshot.windowEndMs)}`}>
                <span className="hidden sm:inline">({remaining} left)</span>
                <span className="sm:hidden">{remaining} left</span>
              </span>
            </>
          ) : (
            <>
              <span className="hidden text-muted-foreground sm:inline">
                resets {resetFormat.format(snapshot.windowEndMs)} · ({remaining} left)
              </span>
              <span className="text-muted-foreground sm:hidden">{remaining} left</span>
            </>
          )}
        </div>
        <div className={`relative ${toggleOnFirstRow ? 'col-span-2' : 'col-span-1'} col-start-1 row-start-2 min-w-0 sm:col-span-1 sm:col-start-2 sm:row-start-1`}>
        <div
          ref={setBarElement}
          className="relative h-3.5 overflow-hidden rounded-full bg-muted"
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
                    role="img"
                    aria-label={segmentText(day, grouping)}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseLeave={() => setActiveIndex(null)}
                    onClick={() => setActiveIndex(activeIndex === index ? null : index)}
                    className="flex h-full min-w-0 items-center justify-center overflow-hidden whitespace-nowrap border-r border-card/70 text-[10px] font-medium leading-none text-white last:border-r-0"
                    style={{
                      // Widths are relative to the filled part so the segments always add up to the used share.
                      width: `${(share / usedPct) * 100}%`,
                      backgroundColor: SEGMENT_COLORS[index % SEGMENT_COLORS.length],
                      cursor: 'pointer',
                    }}
                  >
                    {/* Only label a slice whose number fits; the tooltip still gives it on hover or tap. */}
                    {(share / 100) * barWidthPx >= formatPct(share).length * 6 + 6 ? formatPct(share) : null}
                  </div>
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
          <div className="relative mt-0.5 h-1 rounded-full bg-muted/[0.67]" aria-hidden="true">
          <div className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/[0.47]" style={{ width: `${elapsedPct}%` }} />
          {days.slice(1).map((day) => (
            <div
              key={day.startMs}
              className="absolute inset-y-0 w-px bg-border"
              style={{ left: `${((day.startMs - snapshot.windowStartMs) / windowMs) * 100}%` }}
            />
          ))}
        </div>
          {activeIndex !== null && days[activeIndex] && hasUsage && (
            <div
              role="tooltip"
              className="pointer-events-none absolute top-full z-50 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow-md"
              style={{ left: `${tooltipLeftPct(days, activeIndex, usedPct)}%` }}
            >
              {segmentText(days[activeIndex], grouping)}
            </div>
          )}
        </div>
        <div ref={toggleRef} className={`col-start-2 ${toggleOnFirstRow ? 'row-start-1' : 'row-start-2'} sm:col-start-3 sm:row-start-1`}>
          <GroupingToggle grouping={grouping} onChange={setGrouping} />
        </div>
      </div>
    </div>
  );
}

export default memo(WeeklyUsageBar);
