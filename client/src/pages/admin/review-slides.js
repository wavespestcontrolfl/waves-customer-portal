// admin-ui-standard: v1
// The cards of the Requests page in Reviews, from GET /admin/reviews/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, mostWords, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

const TOP_TEXTS = 5;
const reviewCount = (n) => `${n} review${n === 1 ? "" : "s"}`;

// A stored template key in readable words ("day0_ask_tech_voice" reads "Day 0 ask from the technician").
function textName(key) {
  if (!key) return "Standard";
  const name = key.replace(/_tech_voice$/, " from the technician").replace(/_personalized$/, " made personal").replace(/_/g, " ").replace(/^day(\d)/, "day $1");
  return name[0].toUpperCase() + name.slice(1);
}

function reviews(feed) {
  if (!sum(feed.buckets, (b) => b.reviews)) return { say: "No new reviews yet" };
  return {
    say: mostWords(feed, (b) => b.reviews, "new review"), unfinished: feed.unfinished,
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.reviews, value: reviewCount(b.reviews), text: `${b.reviews}` })),
  };
}

function asks({ steps: { sent, opened, rated, reviewed } }) {
  if (!sent) return { say: "Nobody asked yet" };
  const step = (label, amount, color = CHART_BAR_SOFT) => row(label, label, amount, color, `${amount} (${pct(amount, sent)}%)`);
  return {
    say: `${pct(reviewed, sent)}% of asks go to Google`,
    rows: [row("Sent", "Sent", sent, CHART_BAR_SOFT), step("Opened", opened), step("Rated", rated), step("Went to Google", reviewed, CHART_BAR)],
  };
}

const offices = (onOffice) => ({ offices: list }) => {
  const ranked = [...list].sort((a, b) => b.reviews - a.reviews);
  const [first, second] = ranked;
  const leads = first.reviews > (second?.reviews ?? 0);
  return {
    say: leads ? `${first.name} gets the most reviews` : first.reviews ? "No one office is ahead" : "No new reviews yet",
    rows: ranked.map((office) => ({ ...row(office.id, office.name, office.reviews, leads && office === first ? CHART_BAR : CHART_BAR_SOFT), onPick: () => onOffice(office.id) })),
  };
};

// Best first. A text sent only a few times is last, because its share says little yet.
function texts({ texts: list }) {
  if (!list.length) return { say: "Nobody asked yet" };
  const all = list.map((text) => ({ ...text, share: pct(text.reviewed, text.sent) })).sort((a, b) => b.sent - a.sent);
  const tried = all.filter((text) => text.sent >= ENOUGH).sort((a, b) => b.share - a.share);
  const best = tried[0]?.share > (tried[1]?.share ?? -1) && tried[0].share > 0 ? tried[0] : null;
  const alike = tried.length ? "No one text stands out" : "Too few asks to name the best text";
  return {
    say: best ? `${textName(best.key)} works best` : alike, whole: 100,
    rows: [...tried, ...all.filter((text) => text.sent < ENOUGH)].slice(0, TOP_TEXTS)
      .map((text) => row(`${text.key}`, textName(text.key), text.share, text === best ? CHART_BAR : CHART_BAR_SOFT, `${text.share}% of ${text.sent}`)),
  };
}

/** The four cards. `onOffice(id)` opens the customers of one office. A feed not read yet, or not readable, says so on each. */
export const reviewSlides = (onOffice) => ({ value, error }) => [["Reviews", reviews], ["Asks", asks], ["Offices", offices(onOffice)], ["Texts", texts]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
