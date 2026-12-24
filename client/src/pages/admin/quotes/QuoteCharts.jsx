// admin-ui-standard: v1
// Quotes' own charts (owner 2026-12-24): one card above Leads, one above Estimates. They hold the
// reports that were in Quote totals and on the Dashboard (docs/design/decisions/2026-12-24-quotes-reports-in-one-card.md).
import { useEffect, useRef, useState } from "react";
import SliderCard from "../../../components/dashboard/SliderCard";
import { ActionFeedback } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { estimateSlides, leadSlides } from "./quote-slides";

const list = (key) => (feed) => Array.isArray(feed?.[key]);
// The first feed fills the slides the card opens on. Another that cannot be read blanks only its own slide.
const LEAD_FEEDS = [
  ["speed", "/admin/leads/analytics/speed", list("months")],
  ["lost", "/admin/leads/analytics/lost", list("reasons")],
  ["paths", "/admin/leads/analytics/quote-paths", list("rows")],
];
const ESTIMATE_FEEDS = [
  ["results", "/admin/estimates/results", list("months")],
  ["slices", "/admin/estimates/win-loss-slices?days=90", (feed) => list("byDisposition")(feed) && list("byServiceLine")(feed)],
  ["consultations", "/admin/consultations/stats", (feed) => typeof feed?.booked === "number"],
];

// Counts the times a row already on the list came back won, lost, or lost for another reason, so the reports are read
// again. A row that only came into view, by a page or a search, is no change.
function useOutcomeChanges(rows) {
  const seen = useRef(new Map());
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    let changed = false;
    for (const row of rows || []) {
      const outcome = [row.status, row.disposition, row.lost_reason, row.archivedAt].join("|");
      changed ||= seen.current.has(row.id) && seen.current.get(row.id) !== outcome;
      seen.current.set(row.id, outcome);
    }
    if (changed) setChanges((n) => n + 1);
  }, [rows]);
  return changes;
}

// `hidden` steps the card aside for a search, so what it found shows under the box, and keeps what it read.
function QuoteChart({ hidden, rows, feeds, buildSlides }) {
  const [read, setRead] = useState({});
  const [attempt, setAttempt] = useState(0);
  const changes = useOutcomeChanges(rows);
  useEffect(() => {
    let alive = true;
    // A second read that fails leaves what the first one found.
    const keep = (key, answer) => alive && setRead((now) => (answer.error && now[key]?.value ? now : { ...now, [key]: answer }));
    feeds.forEach(([key, path, valid]) => adminFetch(path).then((value) => {
      if (!valid(value)) throw new Error("unexpected answer");
      keep(key, { value });
    }).catch((error) => keep(key, { error })));
    return () => { alive = false; };
  }, [feeds, attempt, changes]);
  let body = <SliderCard title="Results" slides={buildSlides(read)} />;
  if (read[feeds[0][0]]?.error) {
    body = <ActionFeedback error onRetry={() => { setRead({}); setAttempt((n) => n + 1); }}>Results could not be loaded.</ActionFeedback>;
  }
  return <div hidden={hidden} className="mb-3 min-w-0">{body}</div>;
}

export const LeadCharts = ({ hidden, rows }) => <QuoteChart hidden={hidden} rows={rows} feeds={LEAD_FEEDS} buildSlides={leadSlides} />;
// `estimates` are the rows of the list below it, with its `loading` and `error`. A row of Open types its list in the search box.
export const EstimateCharts = ({ hidden, ...open }) => <QuoteChart hidden={hidden} rows={open.estimates} feeds={ESTIMATE_FEEDS} buildSlides={(read) => estimateSlides(read, open)} />;
