// MOCKUP ONLY: made-up people and numbers.
import { useState } from "react";
import SliderCard from "../../../components/dashboard/SliderCard";
import { Card, SearchInput, Select } from "../../../components/ui";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { resultSlides, speedSlides } from "./quote-slides";
const ms = ["07", "08", "09", "10", "11", "12"].map((m) => `2026-${m}-01`);
const mins = [210, 150, 95, 120, 48, 22], leads = [31, 38, 42, 36, 40, 22];
const A = [14, 18, 17, 22, 24, 16], E = [9, 8, 11, 7, 8, 5], D = [3, 4, 3, 5, 2, 3];
const row = (label, amount, color, value) => ({ key: label, label, amount, color, value: value || `${amount}` });
const [Count, Value] = resultSlides({ months: ms.map((month, i) => ({ month, accepted: { count: A[i], value: A[i] * 640 }, expired: { count: E[i], value: E[i] * 560 }, declined: { count: D[i], value: D[i] * 700 } })), recentDays: 30, steps: { sent: 40, viewed: 31, accepted: 12 } });
const [Speed] = speedSlides({ months: ms.map((month, i) => ({ month, minutes: mins[i], leads: leads[i] })), reach: { cohort: 0 }, recentDays: 30, booked: [] });
const Steps = { name: "Steps", say: "1 in 4 people who ask say yes", sub: "From first ask to yes, last 30 days",
  rows: [row("Asked", 62, CHART_BAR_SOFT), row("Contacted", 57, CHART_BAR_SOFT, "57 (92%)"), row("Estimate sent", 40, CHART_BAR_SOFT, "40 (65%)"), row("Opened", 31, CHART_BAR_SOFT, "31 (50%)"), row("Accepted", 16, CHART_BAR, "16 (26%)")] };
const Open = { name: "Open", say: "24 open, $1,480 a month", sub: "What needs something now", rows: [row("New, not contacted", 3, CHART_ALERT), row("Call today", 5), row("Follow-up overdue", 2, CHART_ALERT), row("Going cold", 4)] };
const Lost = { name: "Lost", say: "Top reason: Price", sub: "22 lost by reason, last 90 days", rows: [row("Price", 9, CHART_BAR, "9 (41%)"), row("No response", 7, CHART_BAR_SOFT, "7 (32%)"), row("Went with someone else", 4, CHART_BAR_SOFT, "4 (18%)"), row("Outside our area", 2, CHART_BAR_SOFT, "2 (9%)")] };
const Services = { name: "Services", say: "Pest Control wins 63%", sub: "Share accepted by service, last 90 days", whole: 100, rows: [row("Pest Control", 63, CHART_BAR, "63% of 40"), row("Lawn Care", 48, CHART_BAR_SOFT, "48% of 25"), row("Rodent", 41, CHART_BAR_SOFT, "41% of 17")] };
const SLIDES = [{ ...Count, name: "Won" }, Value, Steps, Speed, Open, Lost, Services];
const PEOPLE = [
  ["Sample Person A", "New", "Pest Control", null, "Asked 12 minutes ago", "Google Business Profile"],
  ["Sample Person B", "Contacted", "Lawn Care", "Draft, $89 a month", "Called this morning", "Website"],
  ["Sample Person C", "Estimate sent", "Pest Control", "$64 a month", "Opened yesterday", "Referral"],
  ["Sample Person D", "Estimate sent", "Rodent", "$425 one time", "Not opened, sent 4 days ago", "Customer already"],
  ["Sample Person E", "New", "Mosquito", null, "Asked yesterday", "Google Ads"],
  ["Sample Person F", "Estimate sent", "Pest Control + Lawn Care", "$148 a month", "Opened 3 times", "Website"],
];
export function MockDashboard() {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {SLIDES.map((slide) => <SliderCard key={slide.name} title={slide.name} slides={[slide]} />)}
    </div>
  );
}
export default function MockQuotes() {
  const [q, setQ] = useState("");
  return (
    <div className="grid gap-3">
      <SearchInput value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="text-14 text-ink-secondary">24 open quotes</div>
      <Card className="p-0">
        {PEOPLE.map(([name, stage, service, price, last, from], i) => (
          <div key={name} data-row className={`grid gap-1 px-4 py-3 md:grid-cols-[1.2fr_1.2fr_1fr_auto] md:items-center md:gap-4 ${i ? "border-t border-hairline border-zinc-200" : ""}`}>
            <div className="flex items-center justify-between gap-2 md:block">
              <span className="text-16 font-semibold text-[var(--waves-navy)]">{name}</span>
              <span className="w-[164px] shrink-0 md:hidden"><Select aria-label={`Stage for ${name}`} defaultValue={stage}>{["New", "Contacted", "Estimate sent", "Won", "Lost"].map((s) => <option key={s}>{s}</option>)}</Select></span>
            </div>
            <div className="text-14"><span className="font-medium text-ink-primary">{service}</span>{price && <span className="u-nums font-semibold text-ink-primary">{`, ${price}`}</span>}</div>
            <div className="text-14 text-ink-secondary">{last} · {from}</div>
            <span className="hidden w-[150px] md:block"><Select aria-label={`Stage ${name}`} defaultValue={stage}>{["New", "Contacted", "Estimate sent", "Won", "Lost"].map((s) => <option key={s}>{s}</option>)}</Select></span>
          </div>
        ))}
      </Card>
    </div>
  );
}
