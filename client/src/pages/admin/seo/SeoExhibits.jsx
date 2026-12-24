// admin-ui-standard: v1
// The four search and website charts: AI answers, rankings, Google clicks and visits.
import { useCallback, useEffect, useRef, useState } from "react";
import { BarColumns, BarRows, ChartSlides, Exhibit, TONE } from "../../../components/dashboard/exhibits";
import { ActionFeedback } from "../../../components/ui";
import { count } from "../../../lib/chartHeadlines";
import { aiAnswersHeadline, clicksHeadline, rankingsHeadline, visitsHeadline } from "../../../lib/searchHeadlines";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";

const shortDay = (day) => formatETDateOnly(day, { month: "short", day: "numeric" });

const counted = (rows) => rows.map(([label, amount, color]) => ({ key: label, label, amount, color, value: count(amount) }));

// Who an AI answer names is known only where its sources were read (`withSources`). An answer nobody
// read the sources of counts as an answer, never as one that leaves us out. A search no check has looked
// at (`total` less `checked`) is "Not checked", never "No AI answer".
export function AiAnswersExhibit({ total = 0, checked = 0, withAIO = 0, withSources = 0, wavesCited = 0 }) {
  if (total === 0 || withAIO === 0) return null;
  const leftOut = Math.max(0, withSources - wavesCited);
  const unread = Math.max(0, withAIO - withSources);
  const rest = [["No AI answer", Math.max(0, checked - withAIO), TONE.soft], total > checked && ["Not checked", total - checked, TONE.soft]];
  const rows = withSources > 0
    ? [["Names Waves", wavesCited], ["Leaves us out", leftOut, TONE.bad], unread > 0 && ["Not read", unread, TONE.soft], ...rest]
    : [["AI answer", withAIO], ...rest];
  return (
    <Exhibit label="AI answers" headline={aiAnswersHeadline({ named: wavesCited, leftOut, shown: withAIO, checked })}>
      <BarRows rows={counted(rows.filter(Boolean))} />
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
    <Exhibit label="Google rankings" headline={rankingsHeadline({ firstPage: top + page, total: positions.length, up, down })}>
      <BarRows rows={counted([["Top 3", top], ["4 to 10", page], ["Below 10", below, TONE.soft], ["Not found", positions.length - top - page - below, TONE.soft]])} />
    </Exhibit>
  );
}

// Eight numbers share a phone's width, so 1,240 is written 1.2K.
const compact = (value) => value.toLocaleString("en-US", { notation: "compact" });

function GoogleClicksExhibit({ weeks }) {
  if (!weeks || weeks.length < 3) return null;
  const first = weeks[0];
  const last = weeks.at(-1);
  return (
    <Exhibit label="Google clicks" headline={clicksHeadline({ first: first.clicks, last: last.clicks, to: shortDay(last.end), since: shortDay(first.end) })}>
      <BarColumns
        rows={weeks.map((week) => ({ key: week.end, label: shortDay(week.end), value: week.clicks }))}
        format={compact}
      />
    </Exhibit>
  );
}

// Rankings, then clicks. Clicks load later, and a slide added in front would move the row off its first chart. A failed
// load is said above the slides, never behind a swipe.
export function GoogleCharts({ positions, up, down }) {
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
  return (
    <div className="space-y-3">
      {failed && <ActionFeedback error onRetry={load}>Google clicks could not be loaded.</ActionFeedback>}
      <ChartSlides label="Google charts">
        <RankingsExhibit positions={positions} up={up} down={down} />
        <GoogleClicksExhibit weeks={weeks} />
      </ChartSlides>
    </div>
  );
}

const DAY_MS = 86_400_000;
const dayBefore = (day, back) => new Date(Date.parse(`${day}T12:00:00Z`) - back * DAY_MS).toISOString().slice(0, 10);
const sum = (values) => values.reduce((total, value) => total + value, 0);

// Two back-to-back windows ending on the newest finished day, or null when a day is missing (it would read as a drop) or the data is old.
export function visitWindows(daily, days, today = etDateString()) {
  const byDay = new Map((daily || []).filter((row) => row.date < today).map((row) => [row.date, Number(row.sessions) || 0]));
  const latest = [...byDay.keys()].sort().at(-1);
  if (!latest || latest < dayBefore(today, 4)) return null;
  const values = Array.from({ length: days * 2 }, (_, i) => byDay.get(dayBefore(latest, days * 2 - 1 - i)));
  if (values.includes(undefined)) return null;
  const range = (from, to) => `${shortDay(dayBefore(latest, from))} to ${shortDay(dayBefore(latest, to))}`;
  return {
    now: sum(values.slice(days)), nowLabel: range(days - 1, 0),
    before: sum(values.slice(0, days)), beforeLabel: range(days * 2 - 1, days),
  };
}

// The two windows for the period on screen. An answer for a period no longer picked is dropped.
export function useVisits(days) {
  const [visits, setVisits] = useState(null);
  const picked = useRef(days);
  picked.current = days;
  const load = () => {
    const show = (next) => picked.current === days && setVisits(next);
    return adminFetch(`/admin/analytics/trends?period=${days * 2 + 5}`)
      .then((data) => show(visitWindows(data?.daily, days)))
      .catch(() => show({ failed: true }));
  };
  return [visits, load];
}

export function VisitsExhibit({ windows, days, onRetry }) {
  if (!windows) return null;
  if (windows.failed) return <ActionFeedback error onRetry={onRetry}>Website visits could not be loaded.</ActionFeedback>;
  const { now, nowLabel, before, beforeLabel } = windows;
  return (
    <Exhibit label="Website visits" headline={visitsHeadline({ now, before, days })}>
      <BarRows rows={counted([[nowLabel, now], [beforeLabel, before, TONE.soft]])} />
    </Exhibit>
  );
}
