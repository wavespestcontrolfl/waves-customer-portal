import { useState } from "react";
import SliderCard from "../../components/dashboard/SliderCard";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { Select } from "../../components/ui";
const usd = (n) => `$${Math.round(n).toLocaleString("en-US")}`;
const k = (n) => (n >= 1000 ? `$${+(n / 1000).toFixed(1)}k` : usd(n));
const row = (label, amount, value, top) => ({ key: label, label, amount, value, color: top ? CHART_BAR : CHART_BAR_SOFT });
const wk = ["Oct 3","Oct 10","Oct 17","Oct 24","Oct 31","Nov 7","Nov 14","Nov 21","Nov 28","Dec 5","Dec 12","Dec 19"];
const spend = [610, 655, 640, 702, 688, 725, 690, 612, 748, 790, 735, 645], budget = 750;
const PPC = [
  { name: "Spend", say: `${usd(spend.reduce((a, b) => a + b))} spent, ${usd(budget * 12 - spend.reduce((a, b) => a + b))} under budget`,
    legend: [["Spent", CHART_BAR], ["Budget", CHART_BAR_SOFT]],
    line: spend.map((s, i) => ({ key: wk[i], name: `Week of ${wk[i]}`, label: wk[i], amount: s, soft: budget, value: `${usd(s)} of ${usd(budget)}`, text: usd(s) })) },
  { name: "Cost per lead", say: "Pest Search is the cheapest at $33 a lead",
    rows: [["Pest Search", 33, 62], ["Google LSA", 47, 71], ["Lawn Search", 60, 19], ["Rodent Search", 78, 14], ["Termite Search", 104, 6]].map(([n, c, l], i) => row(n, c, `$${c}, ${l} leads`, i === 0)) },
  { name: "Steps", say: "1 in 4 ad leads becomes a paying customer",
    rows: [["Leads", 172], ["Booked", 58], ["Paid", 43]].map(([n, v], i) => row(n, v, i ? `${v} (${Math.round(v / 1.72)}%)` : `${v}`, i === 2)) },
  { name: "Services", say: "Pest Control is half of ad leads",
    rows: [["Pest Control", 86], ["Lawn Care", 34], ["Rodent", 25], ["Termite", 15], ["Mosquito", 12]].map(([n, v], i) => row(n, v, `${v} (${Math.round(v / 1.72)}%)`, i === 0)) },
];
const mo = [["Jul","J"],["Aug","A"],["Sep","S"],["Oct","O"],["Nov","N"],["Dec","D"]];
const into = [31200, 33800, 32100, 36400, 38900, 29700], out = [24100, 25900, 27300, 26200, 28800, 22900];
const sum = (l) => l.reduce((a, b) => a + b);
const cats = [["Payroll", 58200], ["Supplies", 31400], ["Vehicles", 19800], ["Advertising", 16900], ["Software", 11300], ["Insurance", 9400], ["Stripe fees", 5100], ["Everything else", 3100]];
const BANK = [
  { name: "In and out", say: `${usd(sum(into) - sum(out))} more came in than went out`, unfinished: true, legend: [["In", CHART_BAR], ["Out", CHART_BAR_SOFT]],
    line: mo.map(([n, l], i) => ({ key: n, name: i === 5 ? "Dec so far" : n, label: l, amount: into[i], soft: out[i], value: `${usd(into[i])} in, ${usd(out[i])} out`, text: k(into[i]) })) },
  { name: "Spending", say: "Payroll takes 38% of what you spend",
    rows: cats.map(([n, v], i) => row(n, v, `${usd(v)} (${Math.round((v / sum(cats.map((c) => c[1]))) * 100)}%)`, i === 0)) },
];
export default function MockCharts({ of }) {
  const [t, setT] = useState(of === "ppc" ? "90 days" : "6 months");
  return (
    <div className="grid gap-3">
      <div className="flex justify-end"><span className="w-[132px]">
        <Select className="waves-ice-select" aria-label="Time" value={t} onChange={(e) => setT(e.target.value)}>{["This month", "30 days", "90 days", "6 months", "This year", "Last year"].map((x) => <option key={x}>{x}</option>)}</Select>
      </span></div>
      <div className="grid items-start gap-3 md:grid-cols-2">{(of === "ppc" ? PPC : BANK).map((s) => <SliderCard key={s.name} slides={[s]} />)}</div>
    </div>
  );
}
