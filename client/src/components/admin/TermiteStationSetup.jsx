import { useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";

// The saved choice as the form's two fields; no saved choice is Standard with no price.
export function termiteTermsFormValues(terms) {
  return {
    termiteStationSetup: terms?.waiveSetup === true ? "replacing" : "standard",
    termiteOtherYearlyPrice: String(terms?.otherYearlyPrice || ""),
  };
}

// What we quoted beside our regular price, when the stations replace another company's.
export function ReplacedStationPrices({ results, fmt }) {
  const tmBait = results?.tmBait;
  const terms = tmBait?.termiteTermsApplied;
  if (!terms) return null;
  return [
    ["Termite yearly price", tmBait.annualFee, terms.ourAnnualFee],
    ["Station setup", tmBait.setupFee, terms.regularSetupFee],
  ].map(([label, price, regular]) => (
    <div key={label}>
      <dt className="text-zinc-600">{label}</dt>
      <dd className="text-22 font-medium u-nums">{fmt(price)}</dd>
      {price < regular && <dd className="text-ink-secondary u-nums">Regular {fmt(regular)}</dd>}
    </div>
  ));
}

// The owner reviews this offer after the first five homes, so staff see how many have accepted it.
export function AcceptedReplacementHomes() {
  const [homes, setHomes] = useState(null);
  useEffect(() => {
    let live = true;
    adminFetch("/admin/estimates/termite-terms-accepted-count")
      .then((d) => { if (live) setHomes(d.homes); })
      .catch(() => { /* the count is a note; the choice works without it */ });
    return () => { live = false; };
  }, []);
  if (homes === null) return null;
  return (
    <div className="mt-1 text-14 text-ink-secondary">
      Homes accepted: {homes}{homes >= 5 ? " (review due)" : " of 5"}
    </div>
  );
}
