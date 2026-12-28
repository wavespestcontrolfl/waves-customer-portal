// admin-ui-standard: v1
// The cards of the Dashboard tab in Staff: the week's hours, for everyone, and the office's own two from
// GET /admin/timetracking/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, change, leader, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { formatETDateOnly } from "../../lib/timezone";
import { addStaffCalendarDays as addDays } from "../../lib/staffTimeDate";
import { blankSlide, money } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";
import { DAYS, dayWords, fmt, paidMinutesOf, ymdOnly } from "./staff/staffShared";

const number = (value) => Number(value) || 0;
const hours = (minutes) => `${Number((minutes / 60).toFixed(1))}`;

/** The hours of this week, day by day up to today. `restricted` is a technician, who gets their own hours and no money. */
export function weekHours({ weekDailies, weekStart, today }, restricted) {
  const days = DAYS.map((label, i) => {
    const date = addDays(weekStart, i);
    const minutes = sum(weekDailies.filter((d) => ymdOnly(d.work_date) === date), paidMinutesOf);
    return { key: date, name: dayWords(date), label, amount: minutes / 60, value: `${hours(minutes)} hours`, text: hours(minutes) };
  }).filter((day, i) => day.key <= today && (i < 6 || day.amount > 0));
  const total = hours(sum(weekDailies, paidMinutesOf));
  const overtime = sum(weekDailies, (d) => number(d.overtime_minutes));
  const longest = leader(days, (d) => d.amount);
  return {
    name: "Hours", say: `${restricted ? "You" : "The team"} worked ${total} ${total === "1" ? "hour" : "hours"} this week${longest ? `, the most on ${formatETDateOnly(longest.key, { weekday: "long" })}` : ""}`,
    line: days, unfinished: days.at(-1)?.key === today,
    note: restricted ? null : `${fmt(sum(weekDailies, (d) => number(d.revenue_generated)))} revenue, ${hours(overtime)} ${overtime === 60 ? "hour" : "hours"} of overtime`,
  };
}

// Fewer paid hours than this cannot name anyone the best.
function revenueAnHour({ techs }) {
  if (!techs.length) return { say: "No jobs done yet" };
  const anHour = (tech) => tech.revenue / tech.hours;
  const best = techs.find((tech) => tech.hours >= ENOUGH);
  const all = sum(techs, (t) => t.revenue) / sum(techs, (t) => t.hours);
  return {
    say: best && techs.length > 1 ? `${best.name} brings in the most an hour` : `Each paid hour brings in ${money(all)}`,
    rows: techs.map((tech) => row(tech.id, tech.name, Math.max(0, anHour(tech)), tech === best || techs.length === 1 ? CHART_BAR : CHART_BAR_SOFT, money(anHour(tech)))),
  };
}

function timeOnJobs(feed) {
  const buckets = feed.buckets.filter((b) => b.paidHours > 0);
  if (!buckets.length) return { say: "No hours clocked yet" };
  const share = (b) => pct(b.jobHours, b.paidHours);
  const enough = buckets.filter((b) => b.paidHours >= ENOUGH);
  const all = pct(sum(buckets, (b) => b.jobHours), sum(buckets, (b) => b.paidHours));
  return {
    say: enough.length > 1 ? `${share(enough.at(-1))}% of paid time is on jobs${change(share(enough[0]), share(enough.at(-1)), (n) => `${n}%`)}` : `${all}% of paid time is on jobs`,
    unfinished: feed.unfinished && buckets.at(-1) === feed.buckets.at(-1),
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: share(b), value: `${share(b)}% of ${Math.round(b.paidHours)} paid hours`, text: `${share(b)}%` })),
  };
}

/** The office's two cards. A feed not read yet, or not readable, says so on each. */
export const staffSlides = ({ value, error }) => [["Revenue an hour", revenueAnHour], ["Time on jobs", timeOnJobs]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
