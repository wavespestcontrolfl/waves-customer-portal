// admin-ui-standard: v1
// The Audit tab in Staff > Pay: a card for each technician and the words for what a visit did not follow, from
// GET /admin/tech-protocol-audits. Pure: no React, no fetches.
import { blankSlide } from "../../pages/admin/dashboard/key-numbers";
import { sum } from "../../pages/admin/dashboard/money-cards";
import { pct, timeOf } from "../dashboard/slide-parts";

const ofVisits = ({ followed, checked }) => `${followed} of ${checked} ${checked === 1 ? "visit" : "visits"}`;

function techSlide({ name, notChecked, buckets }, feed) {
  const some = buckets.filter((b) => b.checked > 0);
  const all = { followed: sum(some, (b) => b.followed), checked: sum(some, (b) => b.checked) };
  return {
    name, checked: all.checked,
    say: all.checked ? `${name} followed the lawn protocol on ${ofVisits(all)}` : `None of ${name}'s lawn visits could be checked`,
    unfinished: feed.unfinished && some.at(-1) === buckets.at(-1),
    line: some.map((b) => ({ ...timeOf(feed.buckets.find(({ start }) => start === b.start), feed), amount: pct(b.followed, b.checked), value: ofVisits(b), text: `${pct(b.followed, b.checked)}%` })),
    note: all.checked && notChecked > 0 ? `${notChecked} more could not be checked` : null,
  };
}

export function protocolSlides({ value, error }) {
  if (!value) return [blankSlide("Lawn protocol", value, error)];
  if (!value.techs.length) return [{ name: "Lawn protocol", say: "No lawn visits yet" }];
  // Someone with nothing checked comes last.
  return value.techs.map((tech) => techSlide(tech, value)).sort((a, b) => Boolean(b.checked) - Boolean(a.checked));
}

const amount = (n) => `${Number(n.toFixed(n < 1 ? 2 : 1))}`;
/** "Sample product at 5 fl oz, should be 3" */
export function problemWords({ kind, name, used, planned, unit, reason }) {
  if (kind === "left_out") return `${name} left out${reason ? `: ${reason}` : ""}`;
  if (kind === "not_in_protocol") return `${name} is not in the protocol`;
  return `${name} at ${amount(used)} ${unit.replace("_", " ")}, should be ${amount(planned)}`;
}
