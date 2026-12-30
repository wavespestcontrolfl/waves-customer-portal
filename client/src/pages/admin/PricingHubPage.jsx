// admin-ui-standard: v1
import React, { useRef, useState } from "react";
import { Calculator } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { MARGIN_SAMPLE, MarginCalculator } from "./PricingLogicPage";
import AdminPriceChangePage from "./AdminPriceChangePage";
import RealMargins from "./RealMargins";
import CustomerMargins from "./CustomerMargins";
import MarginFindings from "./MarginFindings";
import PriceCheck from "./PriceCheck";
import RateReviewPage, { useRateReviewAvailable } from "./RateReviewPage";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { getAdminUser } from "../../lib/adminAuth";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PricingLogicPanel from "../../components/admin/PricingLogicPanel";
import { ActionFeedback, UiSurface } from "../../components/ui";

// One row of tabs, and each tab renders only its own content.
export const PRICING_AREAS = [
  { key: "prices", label: "Prices" },
  { key: "margins", label: "Margins" },
  // Dark behind GATE_RATE_REVIEW: /api/admin/rate-review answers 404 while
  // the gate is off, so the area exists only once the probe says enabled.
  { key: "rate-review", label: "Review", adminOnly: true, gated: true },
  { key: "notices", label: "Notices" },
];

const MARGIN_VIEWS = [{ key: "services", label: "Services" }, { key: "customers", label: "Customers" }, { key: "check", label: "Price check" }];

// Links saved before the one-row layout carried ?area=logic or only ?section=.
// Margins has its own tab; every other old section is now part of Prices.
function areaFromParams(searchParams) {
  const area = searchParams.get("area");
  if (area && area !== "logic") return area;
  return searchParams.get("section") === "margins" ? "margins" : "prices";
}

// The second row of Margins, for the header: what the margins are of. Real margins are the owner's alone, so nobody else has it.
function useMarginViews(shown, searchParams, setSearchParams) {
  const asked = shown && MARGIN_VIEWS.find(({ key }) => key === searchParams.get("view"));
  return {
    secondarySections: shown ? MARGIN_VIEWS : [],
    secondaryActiveKey: asked ? asked.key : "services",
    secondaryAriaLabel: "Margins of",
    onSecondaryChange: (view) => {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set("view", view);
      setSearchParams(nextParams);
    },
  };
}

function Margins({ view, isAdmin, sample, onSampleChange, lastPriceRequest }) {
  if (view === "customers") return <CustomerMargins lastPriceRequest={lastPriceRequest} />;
  if (view === "check") return <PriceCheck lastPriceRequest={lastPriceRequest} />;
  return <div className="space-y-5">{isAdmin && <><MarginFindings lastPriceRequest={lastPriceRequest} /><RealMargins lastPriceRequest={lastPriceRequest} /><h2 className="m-0 text-18 font-medium text-ink-primary">Sample home</h2></>}<MarginCalculator sample={sample} onSampleChange={onSampleChange} lastPriceRequest={lastPriceRequest} /></div>;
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

  const selectArea = (area) => {
    // Re-clicking the active area renders nothing new — skip the URL
    // churn (and the usage beacon it would re-fire).
    if (area === activeArea) return;
    // Leaving a price box saves it, also when the tap on a tab does not move the focus.
    document.activeElement?.blur?.();
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("section");
    nextParams.delete("view");
    nextParams.set("area", area);
    setSearchParams(nextParams);
  };
  const margins = useMarginViews(isAdmin && activeArea === "margins", searchParams, setSearchParams);

  // Prices stays behind the other tabs once it was opened. Margins waits for the last price
  // request, so it never shows numbers from before a save.
  const lastPriceRequest = useRef(Promise.resolve());
  const [pricesOpened, setPricesOpened] = useState(false);
  if (activeArea === "prices" && !pricesOpened) setPricesOpened(true);

  // Held here so a price can be changed on Prices and checked on the same property.
  const [sample, setSample] = useState(MARGIN_SAMPLE);
  const flaggedService = searchParams.get("service");
  // A below-floor review prompt from the estimate audit is a warning, so amber; alert
  // red is for request failures.
  const flagged = activeArea === "prices" && searchParams.get("focus") === "margin" && <div role="status" className="waves-tint-warn mb-5 rounded-md border px-3 py-2 text-14">Review margin rules{flaggedService ? ` for ${flaggedService.replace(/_/g, " ")}` : ""}. The estimate audit flagged this service below the pricing floor.</div>;
  const pages = {
    margins: <Margins view={margins.secondaryActiveKey} isAdmin={isAdmin} sample={sample} onSampleChange={setSample} lastPriceRequest={lastPriceRequest} />,
    "rate-review": <RateReviewPage embedded />,
    notices: <AdminPriceChangePage embedded />,
  };
  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <AdminCommandHeader variant="workspace"
          title="Pricing"
          swipe
          icon={Calculator}
          sections={visibleAreas}
          activeKey={activeArea}
          onSectionChange={selectArea}
          ariaLabel="Pricing areas"
          {...margins}
      />
      {flagged}
      {pricesOpened && <div data-swipe-free className="contents"><PricingLogicPanel open={activeArea === "prices"} lastRequest={lastPriceRequest} /></div>}
      {activeArea !== "prices" && (pages[activeArea] || <ActionFeedback className="min-h-20">Loading pricing…</ActionFeedback>)}
    </UiSurface>
  );
}
