// admin-ui-standard: v1
import React, { useState } from "react";
import { Calculator } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { MARGIN_SAMPLE, MarginCalculator } from "./PricingLogicPage";
import AdminPriceChangePage from "./AdminPriceChangePage";
import RateReviewPage, { useRateReviewAvailable } from "./RateReviewPage";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { getAdminUser } from "../../lib/adminAuth";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PricingLogicPanel, { pricesSaved } from "../../components/admin/PricingLogicPanel";
import { ActionFeedback, UiSurface } from "../../components/ui";

// One row of tabs, and each tab renders only its own content.
export const PRICING_AREAS = [
  { key: "prices", label: "Prices" },
  { key: "margins", label: "Margins" },
  // Dark behind GATE_RATE_REVIEW: /api/admin/rate-review answers 404 while
  // the gate is off, so the area exists only once the probe says enabled.
  { key: "rate-review", label: "Rate review", adminOnly: true, gated: true },
  { key: "notices", label: "Notices" },
];

// Links saved before the one-row layout carried ?area=logic or only ?section=.
// Margins has its own tab; every other old section is now part of Prices.
function areaFromParams(searchParams) {
  const area = searchParams.get("area");
  if (area && area !== "logic") return area;
  return searchParams.get("section") === "margins" ? "margins" : "prices";
}

export default function PricingHubPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = getAdminUser()?.role === "admin";
  // 'pending' | 'on' | 'off' — one probe per mount, admins only.
  const rateReview = useRateReviewAvailable(isAdmin);
  const visibleAreas = PRICING_AREAS.filter(({ adminOnly, gated }) => (!adminOnly || isAdmin) && (!gated || rateReview === "on"));
  const requestedArea = areaFromParams(searchParams);
  // A deep link to the gated area waits for the probe instead of flashing
  // Prices first (the ops email links straight to ?area=rate-review).
  const awaitingGate = requestedArea === "rate-review" && isAdmin && rateReview === "pending";
  const activeArea = visibleAreas.some(({ key }) => key === requestedArea)
    ? requestedArea
    : awaitingGate ? null : "prices";

  // Usage beacon for the area that actually RENDERS: an invalid or missing
  // ?area= resolves to Prices without rewriting the URL (Codex #2961 r17).
  useRenderedTabBeacon("/admin/pricing-logic", activeArea, [searchParams]);

  const selectArea = async (area) => {
    // Re-clicking the active area renders nothing new — skip the URL
    // churn (and the usage beacon it would re-fire).
    if (area === activeArea) return;
    // A save that fails after Prices is gone would never be seen, so stay there.
    if (activeArea === "prices" && !(await pricesSaved())) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("section");
    nextParams.set("area", area);
    setSearchParams(nextParams);
  };

  // Prices stays on the page behind the other tabs once it was opened, so a text edit
  // that is not saved yet is still there after a look at Margins.
  const [pricesOpened, setPricesOpened] = useState(false);
  if (activeArea === "prices" && !pricesOpened) setPricesOpened(true);

  // Held here so a price can be changed on Prices and checked on the same property.
  const [sample, setSample] = useState(MARGIN_SAMPLE);
  const flaggedService = searchParams.get("service");
  const prices = (
    <div hidden={activeArea !== "prices"}>
      {/* A below-floor review prompt from the estimate audit is a warning, so
          amber; alert red is for request failures. */}
      {searchParams.get("focus") === "margin" && <div role="status" className="waves-tint-warn mb-5 rounded-md border px-3 py-2 text-14">Review margin rules{flaggedService ? ` for ${flaggedService.replace(/_/g, " ")}` : ""}. The estimate audit flagged this service below the pricing floor.</div>}
      <PricingLogicPanel />
    </div>
  );
  const pages = {
    margins: <MarginCalculator sample={sample} onSampleChange={setSample} />,
    "rate-review": <RateReviewPage embedded />,
    notices: <AdminPriceChangePage embedded />,
  };
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <AdminCommandHeader variant="workspace"
          title="Pricing"
          icon={Calculator}
          sections={visibleAreas}
          activeKey={activeArea}
          onSectionChange={selectArea}
          ariaLabel="Pricing areas"
          hideSectionPicker
      />
      {pricesOpened && prices}
      {activeArea !== "prices" && (pages[activeArea] || <ActionFeedback className="min-h-20">Loading pricing…</ActionFeedback>)}
    </UiSurface>
  );
}
