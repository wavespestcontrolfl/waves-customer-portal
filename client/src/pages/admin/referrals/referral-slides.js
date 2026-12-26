// admin-ui-standard: v1
// The cards of the Overview tab in Referrals, from GET /admin/referrals/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { mostWords, pct, row, timeOf } from "../../../components/dashboard/slide-parts";
import { blankSlide } from "../dashboard/key-numbers";

function referrals(feed) {
  if (!feed.steps.referred) return { say: "No referrals yet" };
  return {
    say: mostWords(feed, (b) => b.referrals, "referral"), unfinished: feed.unfinished,
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.referrals, value: `${b.referrals} referral${b.referrals === 1 ? "" : "s"}`, text: `${b.referrals}` })),
  };
}

// Someone can be referred without a link, so there can be more referrals than link opens: each share is of the step it comes from.
function steps({ steps: { opened, referred, customers } }) {
  if (!opened && !referred) return { say: "No referrals yet" };
  const share = pct(customers, referred);
  return {
    say: referred ? `${Math.abs(share - 50) <= 3 ? "Half" : `${share}%`} of referrals become customers` : "No referrals yet",
    rows: [
      row("Link opened", "Link opened", opened, CHART_BAR_SOFT), row("Referred", "Referred", referred, CHART_BAR_SOFT),
      row("Became customers", "Became customers", customers, CHART_BAR, referred ? `${customers} (${share}%)` : "0"),
    ],
  };
}

function promoters({ promoters: list }) {
  if (!list.length) return { say: "No referral has become a customer yet" };
  const [first, second] = list;
  const leads = first.customers > (second?.customers ?? 0);
  return {
    say: leads ? `${first.name} sent the most customers` : "No one promoter is ahead",
    rows: list.map((p) => row(p.id, p.name, p.customers, leads && p === first ? CHART_BAR : CHART_BAR_SOFT)),
  };
}

/** The three cards. A feed not read yet, or not readable, says so on each. */
export const referralSlides = ({ value, error }) => [["Referrals", referrals], ["Steps", steps], ["Promoters", promoters]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
