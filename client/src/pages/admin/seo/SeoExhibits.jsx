// admin-ui-standard: v1
// The four search and website charts: AI answers, rankings, Google clicks and visits.
import { useCallback, useEffect, useState } from "react";
import { Exhibit, TONE } from "../../../components/dashboard/exhibits";
import { DotGroups } from "../../../components/dashboard/DotGroups";
import { GrowthColumns } from "../../../components/dashboard/GrowthColumns";
import { RunningTotals } from "../../../components/dashboard/RunningTotals";
import { SharesBar } from "../../../components/dashboard/SharesBar";
import { ActionFeedback } from "../../../components/ui";
import { STEADY_PCT, changePct } from "../../../lib/chartHeadlines";
import { aiAnswersTitle, clicksTitle, rankingsTitle, visitsTitle } from "../../../lib/searchHeadlines";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";

const shortDay = (day) => formatETDateOnly(day, { month: "short", day: "numeric" });

export function AiAnswersExhibit({ total = 0, withAIO = 0, wavesCited = 0 }) {
  const leftOut = Math.max(0, withAIO - wavesCited);
  if (total === 0) return null;
  return (
    <Exhibit className="mb-5" title={aiAnswersTitle({ named: wavesCited, leftOut, total })}>
      <DotGroups
        groups={[
          { label: "Names Waves", amount: wavesCited, color: TONE.main },
          { label: "Leaves us out", amount: leftOut, color: TONE.bad },
          { label: "No AI answer", amount: Math.max(0, total - withAIO), color: TONE.rest },
        ]}
      />
    </Exhibit>
  );
}

export function RankingsExhibit({ positions, up, down }) {
  const inRange = (low, high) => positions.filter((p) => p != null && p >= low && p <= high).length;
  const top = inRange(1, 3);
  const page = inRange(4, 10);
  const below = inRange(11, Infinity);
  if (positions.length === 0) return null;
  return (
    <Exhibit className="mb-5" title={rankingsTitle({ firstPage: top + page, total: positions.length, up, down })}>
      <SharesBar
        bracket={{ parts: 2, label: "First page" }}
        parts={[
          { label: "Top 3", amount: top, color: TONE.navy },
          { label: "4 to 10", amount: page, color: TONE.main },
          { label: "Below 10", amount: below, color: TONE.pale },
          { label: "Not found", amount: positions.length - top - page - below, color: TONE.rest },
        ]}
      />
    </Exhibit>
  );
}

export function GoogleClicksExhibit() {
  const [{ weeks, failed }, setState] = useState({});
  const load = useCallback(() => {
    setState({});
    adminFetch("/admin/seo/weekly-clicks")
      .then((data) => setState({ weeks: data?.weeks || [] }))
      .catch(() => setState({ failed: true }));
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (failed) return <ActionFeedback error onRetry={load} className="mb-5">Google clicks could not be loaded.</ActionFeedback>;
  if (!weeks || weeks.length < 3) return null;
  const first = weeks[0];
  const last = weeks.at(-1);
  const change = changePct(last.clicks, first.clicks);
  const moved = change !== null && Math.abs(change) >= STEADY_PCT;
  return (
    <Exhibit className="mb-5" title={clicksTitle({ first: first.clicks, last: last.clicks, since: shortDay(first.start) })}>
      <GrowthColumns
        rows={weeks.map((week) => ({ key: week.end, label: `Week to ${shortDay(week.end)}`, value: week.clicks }))}
        change={moved ? `${change > 0 ? "+" : "−"}${Math.abs(change)}%` : null}
        labels={[shortDay(first.start), shortDay(last.end)]}
      />
    </Exhibit>
  );
}

const DAY_MS = 86_400_000;
const dayBefore = (day, back) => new Date(Date.parse(`${day}T12:00:00Z`) - back * DAY_MS).toISOString().slice(0, 10);
const runningTotal = (values) => {
  let sum = 0;
  return values.map((value) => (sum += value));
};

// Two back-to-back windows ending on the newest finished day, or null when a day is missing (it would read as a drop) or the data is old.
export function visitWindows(daily, days, today = etDateString()) {
  const byDay = new Map((daily || []).filter((row) => row.date < today).map((row) => [row.date, Number(row.sessions) || 0]));
  const latest = [...byDay.keys()].sort().at(-1);
  if (!latest || latest < dayBefore(today, 4)) return null;
  const values = Array.from({ length: days * 2 }, (_, i) => byDay.get(dayBefore(latest, days * 2 - 1 - i)));
  if (values.includes(undefined)) return null;
  return { before: runningTotal(values.slice(0, days)), now: runningTotal(values.slice(days)), start: dayBefore(latest, days - 1), end: latest };
}

export function VisitsExhibit({ windows, days, onRetry }) {
  if (!windows) return null;
  if (windows.failed) return <ActionFeedback error onRetry={onRetry}>Website visits could not be loaded.</ActionFeedback>;
  const { now, before, start, end } = windows;
  return (
    <Exhibit title={visitsTitle({ now: now.at(-1), before: before.at(-1), days })}>
      <RunningTotals now={now} before={before} labels={[shortDay(start), shortDay(end)]} />
    </Exhibit>
  );
}
