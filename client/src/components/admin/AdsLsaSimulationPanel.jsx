// admin-ui-standard: v1
// LSA simulation, on top of the Route Fill tab (owner 2026-12-21). It shows the practice ad until Dec 27, and from Dec 28
// to Jan 31 the real ad beside what the simulation expected. Read only. The server writes every sentence and sends null after
// Feb 14, 2027. To remove it: delete this file, its test and its line in AdsRouteFillTab.
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Card, Table, TBody, TD, TH, THead, TR } from "../ui";
import { Exhibit } from "../dashboard/exhibits";
import { openPlacesHeadline } from "../../lib/adsHeadlines";
import { readLastList, startLastList } from "../../lib/adminReadCache";
import KeptRoom from "../KeptRoom";
import { formatETDateOnly, formatETTime } from "../../lib/timezone";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const LAST = "ads:lsa-simulation";
const ANY_WIDTH = { anyWidth: true };
const REFRESH_MS = 5 * 60 * 1000;
const OPEN_MINUTE = 7 * 60; // the ad runs from 7 AM to 7 PM
const OPEN_MINUTES = 12 * 60;

const ring = (color) => ({ background: color, border: "2px solid var(--surface-primary)", boxShadow: `0 0 0 1px ${color}` });
const hollow = (color) => ({ background: "var(--surface-primary)", border: `3px solid ${color}` });
const MARKS = {
  answered: { label: "answered", style: { ...ring("var(--waves-ocean)"), borderRadius: "50%" } },
  missed: { label: "missed", style: { ...hollow("var(--waves-ring-alert)"), borderRadius: "50%" } },
  customer: { label: "new customer", style: { ...ring("var(--waves-ring-quality)"), borderRadius: 3, transform: "rotate(45deg)" } },
  unmatched: { label: "not matched yet", style: { ...hollow("var(--text-tertiary)"), borderRadius: "50%" } },
  lost: { label: "came while the ad was off", style: { ...ring("var(--text-tertiary)"), borderRadius: "50%" } },
};
const markOf = (call) => (call.won ? "customer" : call.answered === null ? "unmatched" : call.answered ? "answered" : "missed");
const place = ({ hour, minute }) => Math.min(100, Math.max(0, (100 * (hour * 60 + minute - OPEN_MINUTE)) / OPEN_MINUTES));
const adOnUntil = (darkAt) => (darkAt === "all day" ? 0 : darkAt ? place(darkAt) : 100);
const dayName = (ymd) => formatETDateOnly(ymd, { weekday: "short", month: "short", day: "numeric" }).replace(",", "");
const usd = (n) => `$${Math.round(n).toLocaleString("en-US")}`;
const range = (band, show = String) => (band.low === band.high ? show(band.low) : `${show(band.low)} to ${show(band.high)}`);

function Mark({ kind, left }) {
  const placed = left == null ? {} : { position: "absolute", top: -2, left: `${left}%`, marginLeft: -7 };
  return <span aria-hidden data-mark={kind} className="block h-3.5 w-3.5 shrink-0" style={{ boxSizing: "border-box", ...MARKS[kind].style, ...placed }} />;
}

function DayStrip({ ad, sentences }) {
  const lost = ad.open?.calls || [];
  const kinds = ["answered", "missed", "customer", ...(ad.calls.some((c) => markOf(c) === "unmatched") ? ["unmatched"] : []), ...(lost.length ? ["lost"] : [])];
  return (
    <div className="flex flex-col gap-2">
      <div>
        {ad.days.map((day, i) => (
          <div key={day.date} role="img" aria-label={sentences[i]} title={sentences[i]} className="grid h-6 items-center gap-2" style={{ gridTemplateColumns: "84px minmax(0, 1fr)" }}>
            <span className="whitespace-nowrap text-ui-body text-ink-secondary">{dayName(day.date)}</span>
            <div className="waves-progress-track relative h-2.5">
              {ad.kind === "practice" && <div className="waves-progress-fill absolute inset-y-0 left-0" style={{ width: `${adOnUntil(day.darkAt)}%` }} />}
              {ad.calls.filter((c) => c.date === day.date).map((c, n) => <Mark key={`${n} ${c.hour}:${c.minute}`} kind={markOf(c)} left={place(c)} />)}
              {lost.filter((c) => c.date === day.date).map((c, n) => <Mark key={`lost ${n} ${c.hour}:${c.minute}`} kind="lost" left={place(c)} />)}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-ui-body text-ink-secondary">
        <span className="flex items-center gap-1.5">
          <span aria-hidden className={`${ad.kind === "practice" ? "waves-progress-fill" : "waves-progress-track"} block h-2.5 w-6`} />
          {ad.kind === "practice" ? "ad on, 7 AM to 7 PM" : "7 AM to 7 PM"}
        </span>
        {kinds.map((kind) => <span key={kind} className="flex items-center gap-1.5"><Mark kind={kind} />{MARKS[kind].label}</span>)}
      </div>
    </div>
  );
}

// Matt's next weeks, from the live calendar. While he has open places, the ad may cost more than $300 a week (owner 2026-12-21).
function MattWeeks({ matt, sentences }) {
  return (
    <Exhibit card={false} headline={openPlacesHeadline(matt.weeks)}>
      {matt.weeks.map(({ week, booked, open }, i) => (
        <div key={week} role="img" aria-label={sentences[i]} title={sentences[i]} className="grid h-6 items-center gap-2" style={{ gridTemplateColumns: "84px minmax(0, 1fr) 60px" }}>
          <span className="whitespace-nowrap text-ui-body text-ink-secondary">{formatETDateOnly(week, { month: "short", day: "numeric" })}</span>
          <div className="waves-progress-track relative h-2.5">
            <div className="waves-progress-fill absolute inset-y-0 left-0" style={{ width: `${Math.min(100, (100 * booked) / matt.places)}%` }} />
          </div>
          <span className="text-right text-ui-body text-ink-primary u-nums">{open} open</span>
        </div>
      ))}
      <div className="text-ui-body text-ink-secondary">
        {matt.places} places a week, Monday to Thursday.{matt.weeks.some((w) => w.rideAlong) ? " Jan 18 to 29 is the ride-along: two people, one truck." : ""} More stops come in before a week starts.
      </div>
    </Exhibit>
  );
}

// Four short columns that fit a phone: the wide side space of the shared cells is taken out.
const CELL = "!h-auto !px-0 !py-2 !pl-2 first:!pl-0";

function ExpectedTable({ data }) {
  const { ad, expected: { enough, open, few }, plan, doneDays } = data;
  const real = ad.kind === "real" && doneDays > 0;
  const columns = [
    { label: open ? `${usd(plan.weekBudget)} a week` : `$${plan.price.pest} is enough`, bands: enough },
    ...(open ? [{ label: `${usd(plan.openWeekBudget)} a week`, bands: open }] : []),
    { label: `$${plan.price.pest} is too low`, bands: few },
  ];
  const rows = [
    { label: "Paid calls", key: "calls", value: ad.totals.calls },
    { label: "Ad spend", key: "spend", show: usd, value: ad.costUntil ? usd(ad.totals.spend) : "not in yet" },
    { label: "Missed", key: "missed", value: ad.totals.missed },
    { label: "Customers", key: "customers", value: ad.totals.customers },
  ];
  return (
    <Table aria-label="What the simulation expects, and the real ad">
      <THead>
        <TR>
          <TH className={CELL}>{real ? "By now" : `After ${plan.days} days`}</TH>
          {columns.map(({ label }) => <TH key={label} align="right" className={CELL}>{label}</TH>)}
          {real && <TH align="right" className={CELL}>Real ad</TH>}
        </TR>
      </THead>
      <TBody>
        {rows.map(({ label, key, show, value }) => (
          <TR key={key}>
            <TD className={`${CELL} text-ink-secondary`}>{label}</TD>
            {columns.map((c) => <TD key={c.label} align="right" nums className={CELL}>{range(c.bands[key], show)}</TD>)}
            {real && <TD align="right" nums className={`${CELL} font-medium`}>{value}</TD>}
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

// Route Fill does not control LSA. This says what its own rule would do with the ad today.
function routeSentence(pool) {
  if (!pool?.sharedPool || pool.openStops == null) return null;
  const act = pool.openStops <= pool.stopThreshold ? "turn the ad off" : pool.openStops >= pool.runThreshold ? "keep the ad on" : "change nothing";
  return `Route: ${pool.openStops} open ${pool.openStops === 1 ? "stop" : "stops"} in the next 14 days. If Route Fill ran LSA, it would ${act}.`;
}

export default function AdsLsaSimulationPanel({ pool }) {
  // It opens on its last numbers, with the time they were read (contract rule 28).
  const [state, setState] = useState(() => readLastList(LAST, ANY_WIDTH) || { data: undefined, readAt: null, error: "" });
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    const keep = startLastList(LAST, ANY_WIDTH);
    try {
      const res = await fetch(`${API_BASE}/admin/ads/lsa-simulation`, { headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` } });
      const body = await res.json().catch(() => undefined);
      if (!res.ok || body === undefined) throw new Error(requestReason(body?.error, res.status));
      if (latest.current !== id) return;
      const next = { data: body, readAt: new Date(), error: "" };
      keep(next);
      setState(next);
    } catch (err) {
      // A failed refresh keeps the last good numbers; their time stays on the panel.
      if (latest.current === id) setState((old) => (old.data ? old : { ...old, error: `The LSA simulation did not load: ${err?.message || "request failed"}` }));
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, REFRESH_MS);
    return () => { latest.current += 1; clearInterval(timer); };
  }, [load]);

  const { data, readAt, error } = state;
  if (data === null) return null;
  if (error) return <Card className="p-4"><ActionFeedback error onRetry={load}>{error}</ActionFeedback></Card>;
  if (!data) return <KeptRoom id="ads|lsa" waiting><Card className="p-4"><div className="text-ui-body text-ink-secondary">Loading the LSA simulation...</div></Card></KeptRoom>;

  const { ad, text } = data;
  const route = routeSentence(pool);
  return (
    <KeptRoom id="ads|lsa" waiting={false}><Card className="p-4 flex flex-col gap-3" data-testid="lsa-simulation">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-ui-body font-medium text-ink-primary">LSA simulation</h2>
        <Badge tone={ad.kind === "real" ? "accent" : "neutral"}>{ad.kind === "real" ? "Real ad" : "Practice money"}</Badge>
      </div>
      {text.warnings.map((line) => <div key={line} role="alert" className="waves-tint-alert p-3 text-ui-body text-ink-primary">{line}.</div>)}
      {text.today && <div className="text-ui-body text-ink-primary">{text.today}.</div>}
      <div className="grid grid-cols-1 gap-x-8 gap-y-3 lg:grid-cols-2">
        <DayStrip ad={ad} sentences={text.days} />
        <div className="flex flex-col gap-3">
          <div className="text-ui-body text-ink-primary">{text.sum}.</div>
          {text.open && <div className="text-ui-body text-ink-primary">{text.open}.</div>}
          {text.limit && <div className="text-ui-body text-ink-primary">{text.limit}.</div>}
          {data.expected && <ExpectedTable data={data} />}
          <MattWeeks matt={data.matt} sentences={text.matt} />
          {route && <div className="text-ui-body text-ink-secondary">{route}</div>}
        </div>
      </div>
      <div className="text-ui-body text-ink-secondary">Read at {formatETTime(readAt)}. {ad.kind === "real" ? "Google's calls come in once an hour." : "A new call shows a few minutes after it ends."}</div>
    </Card></KeptRoom>
  );
}
