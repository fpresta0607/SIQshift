import { useState } from "react";

import { SegmentedControl, type SegmentedOption } from "./segmented-control.js";

/// Calendar days on the viewer's own clock, both ends included, as a date input writes them.
export type DashboardDays = { from: string; to: string };

const CUSTOM = "custom";

/// The most days the reports read at once: they take up to 367 days of instants, and a daylight-saving hour must still fit.
const MAX_SPAN_DAYS = 366;

/// A date input's value for a local calendar day.
export const localDay = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/// The calendar day `offset` days from `day`.
const shiftedDay = (day: string, offset: number): string => {
  const [year, month, date] = day.split("-").map(Number);
  return localDay(new Date(year!, month! - 1, date! + offset));
};

/// A whole date with a four-digit year, as a date input writes one once every part of it is typed.
const WHOLE_DAY = /^[1-9]\d{3}-\d{2}-\d{2}$/;

/// Days the reports read: both whole, From on or before To, To no later than today, and at most `MAX_SPAN_DAYS` of them.
const isReadable = (days: DashboardDays, today: string): boolean =>
  WHOLE_DAY.test(days.from)
  && WHOLE_DAY.test(days.to)
  && days.from <= days.to
  && days.to <= today
  && days.from >= shiftedDay(days.to, 1 - MAX_SPAN_DAYS);

/**
 * Instant bounds for calendar days on the viewer's own clock: from the first
 * day's local midnight to the midnight after the last day. Calendar-date
 * params would be read as UTC days, which roll over mid-afternoon west of
 * Greenwich, so the page always sends instants.
 */
export const dayBounds = (days: DashboardDays): { fromAt: string; toExclusiveAt: string } => {
  const [fromYear, fromMonth, fromDay] = days.from.split("-").map(Number);
  const [toYear, toMonth, toDay] = days.to.split("-").map(Number);
  return {
    fromAt: new Date(fromYear!, fromMonth! - 1, fromDay!).toISOString(),
    toExclusiveAt: new Date(toYear!, toMonth! - 1, toDay! + 1).toISOString(),
  };
};

/**
 * The dashboard's one filter, drawn in its head: the range - a preset, or
 * custom days. Every card, the chart and the board read under it, so there is
 * one place to change what the page measures. The page always reads every
 * project: time is always worked out, so there is no project to narrow to
 * (issue 220). Each date input writes only its own day, and the page reads the
 * days only once they are ones the reports read; until then it keeps the last
 * such days and says what to pick.
 */
export const DashboardFilter = <Preset extends string>({
  presets,
  range,
  onRange,
  days,
  onDays,
}: {
  presets: readonly SegmentedOption<Preset>[];
  /// A preset, or "custom" for `days`.
  range: Preset | typeof CUSTOM;
  onRange: (range: Preset | typeof CUSTOM) => void;
  days: DashboardDays;
  onDays: (days: DashboardDays) => void;
}) => {
  const [draft, setDraft] = useState(days);
  const today = localDay(new Date());
  const options: readonly SegmentedOption<Preset | typeof CUSTOM>[] = [...presets, { value: CUSTOM, label: "Custom" }];
  const choose = (next: DashboardDays): void => {
    setDraft(next);
    if (isReadable(next, today)) onDays(next);
  };

  return (
    <div className="tv-filter">
      <SegmentedControl
        label="Date range"
        options={options}
        value={range}
        onChange={(next) => {
          if (next === CUSTOM && range !== CUSTOM) choose(days);
          onRange(next);
        }}
      />
      {range === CUSTOM && (
        <div className="tv-days">
          <label>
            From
            <input
              type="date"
              value={draft.from}
              max={draft.to}
              onChange={(event) => choose({ from: event.target.value, to: draft.to })}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={draft.to}
              min={draft.from}
              max={today}
              onChange={(event) => choose({ from: draft.from, to: event.target.value })}
            />
          </label>
          {!isReadable(draft, today) && (
            <p className="tv-days-note" role="status">Pick a From day on or before To, and a To no later than today, at most {MAX_SPAN_DAYS} days in all.</p>
          )}
        </div>
      )}
    </div>
  );
};
