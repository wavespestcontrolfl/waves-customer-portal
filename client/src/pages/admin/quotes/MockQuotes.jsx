// MOCKUP ONLY: made-up people and numbers.
import { useState } from "react";
import ActionSlider from "../../../components/admin/ActionSlider";
import LeadSourceCell from "../../../components/admin/LeadSourceCell";
import SliderCard from "../../../components/dashboard/SliderCard";
import { GmailMark, MapsMark, PhoneMark } from "../../../components/admin/brandMarks";
import { Card, SearchInput, Select } from "../../../components/ui";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { resultSlides, speedSlides } from "./quote-slides";
const ms = ["07", "08", "09", "10", "11", "12"].map((m) => `2026-${m}-01`);
const mins = [210, 150, 95, 120, 48, 22], leads = [31, 38, 42, 36, 40, 22];
const A = [14, 18, 17, 22, 24, 16], E = [9, 8, 11, 7, 8, 5], D = [3, 4, 3, 5, 2, 3];
const row = (label, amount, color, value) => ({ key: label, label, amount, color, value: value || `${amount}` });
const [Count, Value] = resultSlides({ months: ms.map((month, i) => ({ month, accepted: { count: A[i], value: A[i] * 640 }, expired: { count: E[i], value: E[i] * 560 }, declined: { count: D[i], value: D[i] * 700 } })), recentDays: 30, steps: { sent: 40, viewed: 31, accepted: 12 } });
const [Speed] = speedSlides({ months: ms.map((month, i) => ({ month, minutes: mins[i], leads: leads[i] })), reach: { cohort: 0 }, recentDays: 30, booked: [] });
const legend = [["Won", CHART_BAR], ["Lost", CHART_ALERT]];
const plain = (slide, more) => ({ ...slide, sub: "", note: false, ...more });
const SLIDES = [
  plain(Count, { name: "won lost accepted declined expired", say: "111 won, 68 lost", legend }),
  plain(Value, { name: "value money dollars worth", say: "$71,040 won", legend }),
  { name: "steps funnel asked contacted sent opened", say: "Half the people who ask say yes", rows: [row("Asked", 209, CHART_BAR_SOFT), row("Contacted", 196, CHART_BAR_SOFT, "196 (94%)"), row("Estimate sent", 179, CHART_BAR_SOFT, "179 (86%)"), row("Opened", 158, CHART_BAR_SOFT, "158 (76%)"), row("Won", 111, CHART_BAR, "111 (53%)")] },
  plain(Speed, { name: "speed first contact time minutes", say: "First contact is down to 22 min" }),
  { name: "open call today follow-up overdue cold new", say: "24 open now, $1,480 a month", rows: [row("New, not contacted", 3, CHART_ALERT), row("Call today", 5), row("Follow-up overdue", 2, CHART_ALERT), row("Going cold", 4)] },
  { name: "lost reason why price", say: "Price loses the most", rows: [row("Price", 28, CHART_BAR, "28 (41%)"), row("No response", 21, CHART_BAR_SOFT, "21 (31%)"), row("Went with someone else", 13, CHART_BAR_SOFT, "13 (19%)"), row("Outside our area", 6, CHART_BAR_SOFT, "6 (9%)")] },
  { name: "services pest lawn rodent", say: "Pest Control wins 68%", whole: 100, rows: [row("Pest Control", 68, CHART_BAR, "68% of 100"), row("Lawn Care", 56, CHART_BAR_SOFT, "56% of 50"), row("Rodent", 52, CHART_BAR_SOFT, "52% of 29")] },
];
const PEOPLE = [
  ["Sample Person A", "New", "Pest Control", null, "Asked Dec 25, 6:18 PM", "google_business", "Google Business Profile"],
  ["Sample Person B", "Contacted", "Lawn Care", "$89 a month", "Called Dec 25, 9:42 AM", "website", "Website"],
  ["Sample Person C", "Sent", "Pest Control", "$64 a month", "Opened Dec 24, 3:05 PM", "referral", "Referral"],
  ["Sample Person D", "Sent", "Rodent", "$425 one time", "Sent Dec 21, 11:30 AM, not opened", "website", "Website"],
  ["Sample Person E", "New", "Mosquito", null, "Asked Dec 24, 1:12 PM", "google_ads", "Google Ads"],
  ["Sample Person F", "Sent", "Pest + Lawn Care", "$148 a month", "Opened 3 times, last Dec 25, 4:50 PM", "google_business", "Google Business Profile"],
];
const ICE = "!rounded-[10px] !border-[var(--waves-ice-border)] !bg-[var(--waves-ice)] font-medium !text-[var(--waves-navy)]";
const Stage = ({ name, stage }) => <Select className={ICE} aria-label={`Stage for ${name}`} defaultValue={stage}>{["New", "Contacted", "Sent", "Won", "Lost"].map((s) => <option key={s}>{s}</option>)}</Select>;
export function MockDashboard() {
  const [q, setQ] = useState("");
  const shown = SLIDES.filter((s) => s.name.includes(q.trim().toLowerCase()));
  return (
    <div className="grid gap-3">
      <div className="flex gap-2">
        <SearchInput className="flex-1" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="w-[132px] shrink-0"><Select className={ICE} aria-label="Time" defaultValue="6 months">{["This month", "30 days", "90 days", "6 months", "This year", "Last year"].map((s) => <option key={s}>{s}</option>)}</Select></span>
      </div>
      <div className="grid gap-3 md:grid-cols-2">{shown.map((slide) => <SliderCard key={slide.name} slides={[slide]} />)}</div>
    </div>
  );
}
const line = (Mark, words) => <div className="flex items-center gap-2 text-14 font-normal text-ink-primary"><Mark size={20} />{words}</div>;
const Contact = () => <div className="grid gap-2 py-1 xl:col-span-full">{line(PhoneMark, "(941) 555-0100")}{line(GmailMark, "sample@example.com")}{line(MapsMark, "100 Example St, Bradenton")}</div>;
// The next step comes first and is the one yellow button. The rest run from most used to least.
const BUTTONS = [
  ["Call", "Text", "Estimate", "Book", "Copy", "History"],
  ["Send", "Call", "Text", "Edit", "Book", "Copy", "History"],
  ["Text", "Call", "Book", "Resend", "Edit", "Copy", "History"],
  ["Call", "Text", "Resend", "Book", "Edit", "Copy", "History"],
  ["Call", "Text", "Estimate", "Book", "Copy", "History"],
  ["Book", "Call", "Text", "Resend", "Edit", "Copy", "History"],
];
const Urgent = () => <span className="text-14 font-semibold text-alert-fg">Urgent</span>;
export default function MockQuotes() {
  const [q, setQ] = useState("");
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <SearchInput value={q} onChange={(e) => setQ(e.target.value)} />
      <Card className="min-w-0 p-0">
        {PEOPLE.map(([name, stage, service, price, last, kind, label], i) => (
          <div key={name} className={`px-4 py-3 ${i ? "border-t border-hairline border-zinc-200" : ""}`}>
            <div className="grid gap-1 xl:grid-cols-[1fr_1.3fr_1.4fr_1.1fr_140px_72px] xl:items-center xl:gap-4">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 text-16 font-semibold text-[var(--waves-navy)]">{name}</span>
                {i === 0 && <span className="shrink-0 xl:hidden"><Urgent /></span>}
              </div>
              {i === 1 && <div className="xl:hidden"><Contact /></div>}
              <div className="text-14"><span className="font-medium text-ink-primary">{service}</span>{price && <span className="u-nums font-semibold text-ink-primary">{`, ${price}`}</span>}</div>
              <div className="text-14 text-ink-secondary">{last}</div>
              <div className="flex items-center justify-between gap-2 text-14 text-ink-secondary"><LeadSourceCell compact evidence={{ kind, label }} /><span className="w-[130px] shrink-0 xl:hidden"><Stage name={name} stage={stage} /></span></div>
              <span className="hidden xl:block"><Stage name={name} stage={stage} /></span>
              <span className="hidden justify-self-end xl:block">{i === 0 && <Urgent />}</span>
              {i === 1 && <div className="hidden xl:col-span-full xl:block"><Contact /></div>}
            </div>
            <ActionSlider className="mt-2" label={`Actions for ${name}`} actions={BUTTONS[i].map((w, n) => ({ key: w, label: w, variant: n ? "secondary" : "primary" }))} />
          </div>
        ))}
      </Card>
    </div>
  );
}
