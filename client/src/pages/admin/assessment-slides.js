// admin-ui-standard: v1
// The cards over the list of photo assessments, from GET /admin/photo-assessments/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { pct, row } from "../../components/dashboard/slide-parts";
import { blankSlide } from "./dashboard/key-numbers";

const STEPS = [["claimed", "Unlocked"], ["viewed", "Viewed"], ["leads", "Leads"], ["booked", "Booked"]];

function bookedWords(photo, { analyzed, booked }) {
  if (!booked) return `No ${photo} photo has become a booking yet`;
  const one = Math.round(analyzed / booked);
  return one > 1 ? `1 in ${one} ${photo} photos becomes a booking` : `${pct(booked, analyzed)}% of ${photo} photos become a booking`;
}

const funnel = (photo) => ({ [photo]: counts }) => {
  if (!counts.analyzed) return { say: `No ${photo} photos yet` };
  return {
    say: bookedWords(photo, counts),
    rows: [
      row("analyzed", "Photos checked", counts.analyzed, CHART_BAR_SOFT),
      ...STEPS.map(([key, label]) => row(key, label, counts[key], key === "booked" ? CHART_BAR : CHART_BAR_SOFT, `${counts[key]} (${pct(counts[key], counts.analyzed)}%)`)),
    ],
  };
};

/** The two cards. A feed not read yet, or not readable, says so on each. */
export const assessmentSlides = ({ value, error }) => [["Lawn", funnel("lawn")], ["Pest", funnel("pest")]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
