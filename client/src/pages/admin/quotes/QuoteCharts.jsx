// admin-ui-standard: v1
// Quotes' own charts (owner 2026-12-24): one card above Leads, one above Estimates. They hold the
// reports that were in Quote totals and on the Dashboard (docs/design/decisions/2026-12-24-quotes-reports-in-one-card.md).
import { useEffect, useState } from "react";
import SliderCard from "../../../components/dashboard/SliderCard";
import { ActionFeedback } from "../../../components/ui";
import { subscribeApiWrites, writesInFlight } from "../../../lib/portalVersion";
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

// Counts the saves made in the portal, so the reports are read again once one is through. The lists cannot tell: a lead
// marked lost leaves the open list. Saves close together count as one.
const SAVES_SETTLE_MS = 500;
function useSaves() {
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    let timer;
    const stop = subscribeApiWrites(() => {
      clearTimeout(timer);
      if (!writesInFlight()) timer = setTimeout(() => setSaves((n) => n + 1), SAVES_SETTLE_MS);
    });
    return () => { clearTimeout(timer); stop(); };
  }, []);
  return saves;
}

// `hidden` steps the card aside for a search, so what it found shows under the box, and keeps what it read.
function QuoteChart({ hidden, feeds, buildSlides }) {
  const [read, setRead] = useState({});
  const [attempt, setAttempt] = useState(0);
  const saves = useSaves();
  useEffect(() => {
    let alive = true;
    // A second read that fails leaves what the first one found.
    const keep = (key, answer) => alive && setRead((now) => (answer.error && now[key]?.value ? now : { ...now, [key]: answer }));
    feeds.forEach(([key, path, valid]) => adminFetch(path).then((value) => {
      if (!valid(value)) throw new Error("unexpected answer");
      keep(key, { value });
    }).catch((error) => keep(key, { error })));
    return () => { alive = false; };
  }, [feeds, attempt, saves]);
  let body = <SliderCard title="Results" slides={buildSlides(read)} />;
  if (read[feeds[0][0]]?.error) {
    body = <ActionFeedback error onRetry={() => { setRead({}); setAttempt((n) => n + 1); }}>Results could not be loaded.</ActionFeedback>;
  }
  return <div hidden={hidden} className="mb-3 min-w-0">{body}</div>;
}

export const LeadCharts = ({ hidden }) => <QuoteChart hidden={hidden} feeds={LEAD_FEEDS} buildSlides={leadSlides} />;
// `estimates` are the rows of the list below it, with its `loading` and `error`. A row of Open types its list in the search box.
export const EstimateCharts = ({ hidden, ...open }) => <QuoteChart hidden={hidden} feeds={ESTIMATE_FEEDS} buildSlides={(read) => estimateSlides(read, open)} />;
