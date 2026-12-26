// Picture only: made-up numbers.
import { useState } from "react";
import { Boxes, Camera, ClipboardList, Gift, LayoutDashboard, Mail, Megaphone, Newspaper, Star, Users, Wrench, Landmark } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { row, timeOf } from "../../components/dashboard/slide-parts";
import { ChartGrid, PeriodSelect } from "../../components/dashboard/ChartsTab";
import SliderCard from "../../components/dashboard/SliderCard";
import { UiSurface, Button } from "../../components/ui";

const ends = { "07": 31, "08": 31, "09": 30, 10: 31, 11: 30, 12: 26 };
const buckets = Object.entries(ends).sort((a, b) => a[0] - b[0]).map(([m, e]) => ({ start: `2026-${m}-01`, end: `2026-${m}-${e}` }));
const usd = (n) => `$${n.toLocaleString("en-US")}`;
// Six months as one line; `soft` is the pale second line.
const months = (list, show = String, soft, words = ["", ""]) => ({
  unfinished: true,
  line: list.map((n, i) => ({ ...timeOf(buckets[i], { unit: "month", unfinished: true, buckets }), amount: n, text: show(n), value: soft ? `${show(n)} ${words[0]}, ${show(soft[i])} ${words[1]}` : show(n), ...(soft && { soft: soft[i] }) })),
});
const rows = (list, show = String) => ({ rows: list.map(([label, n, value], i) => row(label, label, n, i ? CHART_BAR_SOFT : CHART_BAR, value ?? show(n))) });
const steps = (list, whole) => ({ whole, rows: list.map(([label, n, value, soft]) => row(label, label, n, soft ? CHART_BAR_SOFT : CHART_BAR, value)) });
const pct = (n) => `${n}%`;
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const PAGES = {
  staff: { title: "Staff", icon: Users, tabs: ["Dashboard", "Time", "Team", "Pay", "Recruiting"], on: 0, slides: [
    { name: "Hours", say: "The team worked 118 hours this week", line: [21, 24, 22, 25, 20, 6].map((n, i) => ({ key: days[i], name: days[i], label: days[i], amount: n, text: `${n}`, value: `${n} hours` })) },
    { name: "Revenue an hour", say: "Tech One brings in the most an hour", ...rows([["Tech One", 148], ["Tech Two", 131], ["Tech Three", 104]], usd) },
    { name: "Time on jobs", say: "71% of paid time is on jobs, up from 62%", ...months([62, 64, 63, 68, 70, 71], pct) },
  ] },
  reviews: { title: "Reviews", icon: Star, tabs: ["Reviews", "Requests", "Incentives", "Texts"], on: 1, slides: [
    { name: "Reviews", say: "41 new reviews in December, the most yet", ...months([18, 22, 25, 24, 33, 41]) },
    { name: "Asks", say: "3 in 10 people we ask go to Google", ...steps([["Asked", 320, "320"], ["Opened", 214, "214, 67%", 1], ["Rated", 131, "131, 41%", 1], ["Went to Google", 98, "98, 31%", 1]]) },
    { name: "Offices", say: "Lakewood Ranch gets the most reviews", ...rows([["Lakewood Ranch", 62], ["Sarasota", 48], ["Venice", 31], ["Parrish", 22]]) },
    { name: "Texts", say: "The text from the technician works best", ...rows([["From the technician", 38, "38%"], ["First ask", 31, "31%"], ["Day 3 reminder", 19, "19%"]]) },
  ] },
  referrals: { title: "Referrals", icon: Gift, tabs: ["Overview", "Queue", "Promoters", "Settings"], on: 0, slides: [
    { name: "Referrals", say: "9 referrals in December, up from 4", ...months([3, 5, 4, 6, 4, 9]) },
    { name: "Steps", say: "Half of referrals become customers", ...steps([["Link opened", 74, "74"], ["Referred", 31, "31, 42%", 1], ["Became customers", 16, "16, 52%", 1]]) },
    { name: "Promoters", say: "Sample Person A sent the most customers", ...rows([["Sample Person A", 5], ["Sample Person B", 3], ["Sample Person C", 2], ["Sample Person D", 1]]) },
  ] },
  blog: { title: "Blog", icon: Newspaper, tabs: ["Posts", "Autopilot"], on: 1, slides: [
    { name: "Clicks", say: "Blog clicks doubled since July", ...months([410, 455, 520, 610, 745, 830], (n) => n.toLocaleString()) },
    { name: "After publishing", say: "18 of 41 posts moved up on Google", ...rows([["Improved", 18], ["No change", 12], ["Worse", 4], ["Too early to tell", 7]]) },
    { name: "Posts", say: "The chinch bug post brings the most clicks", ...rows([["Chinch bugs in Florida lawns", 212], ["Ghost ants in the kitchen", 148], ["When to treat for termites", 96], ["Fertilizer rules by county", 71]]) },
  ] },
  ppc: { title: "PPC", icon: Megaphone, tabs: ["Dashboard", "Routes", "Advisor", "Services"], on: 1, slides: [
    { name: "Openings", say: "29 stops are open in the next 14 days", ...steps([["Booked", 83, "83 stops"], ["Open", 29, "29 stops", 1]], 112) },
    { name: "Spend", say: "Ads used 62% of this month's $4,500 cap", ...steps([["Google Ads", 1940, "$1,940"], ["Google LSA", 610, "$610", 1], ["Meta", 240, "$240", 1]], 4500) },
  ] },
  equipment: { title: "Equipment", icon: Wrench, tabs: ["Assets", "Maintenance", "Calibrations", "Dashboard"], on: 3, slides: [
    { name: "Repairs", say: "Repairs cost $640 in December, up from $180", ...months([220, 340, 150, 410, 180, 640], usd) },
    { name: "Cost", say: "Truck 2 costs the most to keep running", ...rows([["Truck 2", 214], ["Truck 1", 131], ["Spray rig A", 58], ["Backpack mister", 12]], (n) => `${usd(n)} a month`) },
    { name: "Down time", say: "Spray rig A was down the longest", ...rows([["Spray rig A", 31], ["Truck 2", 14], ["Spreader", 5]], (n) => `${n} hours`) },
  ] },
  assessments: { title: "Assessments", icon: Camera, tabs: ["Funnel", "Field"], on: 0, slides: [
    { name: "Lawn", say: "1 in 9 lawn photos becomes a booking", ...steps([["Photos checked", 144, "144"], ["Unlocked", 88, "88, 61%", 1], ["Viewed", 71, "71, 49%", 1], ["Leads", 34, "34, 24%", 1], ["Booked", 16, "16, 11%", 1]]) },
    { name: "Pest", say: "1 in 6 pest photos becomes a booking", ...steps([["Photos checked", 96, "96"], ["Unlocked", 62, "62, 65%", 1], ["Viewed", 55, "55, 57%", 1], ["Leads", 29, "29, 30%", 1], ["Booked", 16, "16, 17%", 1]]) },
  ] },
  newsletter: { title: "Newsletter", icon: Mail, tabs: ["History", "Subscribers", "Events", "Automations", "Dashboard"], on: 4, slides: [
    { name: "Opens", say: "46% open the newsletter, up from 38%", ...months([38, 41, 40, 43, 44, 46], pct) },
    { name: "Subscribers", say: "1,284 people get the newsletter", ...rows([["Active", 1284], ["Pending", 61], ["Unsubscribed", 118]], (n) => n.toLocaleString()) },
  ] },
  tax: { title: "Taxes", icon: Landmark, tabs: ["Overview", "Setup", "Expenses", "Assets", "Reports"], on: 0, slides: [
    { name: "Profit", say: "You keep 21 cents of every dollar", ...steps([["Money in", 48200, "$48,200"], ["Job costs", 21700, "−$21,700", 1], ["Running the office", 14600, "−$14,600", 1], ["Wear on equipment", 1800, "−$1,800", 1], ["Profit", 10100, "$10,100"]]) },
    { name: "By month", say: "Profit is up $3,400 since July", ...months([6700, 7100, 5900, 8400, 9200, 10100], (n) => `$${(n / 1000).toFixed(1)}k`) },
  ] },
  services: { title: "Services", icon: ClipboardList, tabs: ["Catalog", "Mixing", "Discounts", "Dashboard"], on: 3, slides: [
    { name: "Margin", say: "Mosquito keeps the most of each dollar", ...rows([["Mosquito", 64, "64%"], ["Pest control", 58, "58%"], ["Termite", 55, "55%"], ["Tree and shrub", 47, "47%"], ["Lawn care", 41, "41%"]]) },
    { name: "Revenue", say: "Pest control brings in half the money", ...rows([["Pest control", 24100], ["Lawn care", 12800], ["Termite", 5900], ["Mosquito", 3300], ["Tree and shrub", 2100]], usd) },
    { name: "More than one", say: "34% of customers have 2 or more services", ...months([27, 28, 30, 31, 33, 34], pct) },
    { name: "Areas", say: "ZIP 34202 makes the most profit", ...rows([["34202", 5200], ["34211", 4100], ["34240", 2900], ["34219", 1700]], usd) },
  ] },
  dashboard: { title: "Dashboard", icon: LayoutDashboard, tabs: ["Overview", "Business"], on: 1, slides: [
    { name: "Office cost", say: "Each stop costs $11 in office time, down from $15", ...months([15, 14, 14, 13, 12, 11], usd) },
    { name: "Owner", say: "88% of stops are done without you", ...rows([["The team", 88, "88%"], ["You", 12, "12%"]]) },
    { name: "Stops", say: "Routes fit 1.8 stops an hour, up from 1.5", ...months([1.5, 1.5, 1.6, 1.7, 1.7, 1.8]) },
  ] },
};

export default function MockCharts({ name }) {
  const { title, icon, tabs, on, slides } = PAGES[name];
  const [period, set] = useState("6m");
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <AdminCommandHeader title={title} icon={icon || Boxes} sections={tabs.map((label) => ({ key: label, label }))} activeKey={tabs[on]} onSectionChange={() => {}} ariaLabel="Section" />
      <div className="grid gap-3"><div className={name === "ppc" ? "hidden" : "flex justify-end"}><PeriodSelect period={period} onPick={set} /></div><ChartGrid slides={slides} fit /></div>
    </UiSurface>
  );
}

export function AskedChart() {
  return (
    <div className="mt-3">
      <SliderCard slides={[{ name: "Mosquito revenue", say: "Mosquito revenue peaked in September at $6,100", ...months([3900, 5400, 6100, 5200, 3700, 3300], (n) => `$${(n / 1000).toFixed(1)}k`) }]} />
      <div className="mt-2 flex justify-end"><Button variant="secondary" density="comfortable">Pin</Button></div>
    </div>
  );
}
