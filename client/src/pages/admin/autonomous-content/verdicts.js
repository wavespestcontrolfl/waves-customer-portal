// admin-ui-standard: v1
// The stored verdict in plain words. It weighs position and clicks together
// (a page can earn "improved" on clicks alone), so no word names either one.
// A page measured too little, or not yet, has none of the three.
export const VERDICTS = {
  improved: { text: "Improved", tone: "green" },
  neutral: { text: "No change", tone: "neutral" },
  regressed: { text: "Worse", tone: "alert" },
};
export const NO_VERDICT = { text: "Not enough data", tone: "neutral" };
