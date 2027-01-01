// admin-ui-standard: v1
import { Gavel } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import { UiSurface } from "../../components/ui";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { hasLeaveGuards } from "../../lib/navigation-guard";
import AssociationProspectsPage from "./AssociationProspectsPage";
import BidContractsPage from "./BidContractsPage";
import BidDeskPage from "./BidDeskPage";
import BidKitPage from "./BidKitPage";
import BidSitesPage from "./BidSitesPage";
import BuilderProspectsPage from "./BuilderProspectsPage";
import RestaurantProspectsPage from "./RestaurantProspectsPage";

// One menu entry, seven tabs. The tab lives in the URL (?tab=, none = Open) and so does the tab's own second row (?view=,
// none = its first view), so a link or a reload lands on the same view.
const TABS = [
  { key: "desk", label: "Open", param: null, Page: BidDeskPage, views: [] },
  { key: "kit", label: "Kit", param: "kit", Page: BidKitPage, views: [{ key: "checklist", label: "Checklist" }, { key: "facts", label: "Facts" }] },
  { key: "sites", label: "Sites", param: "sites", Page: BidSitesPage, views: [] },
  { key: "contracts", label: "Contracts", param: "contracts", Page: BidContractsPage, views: [] },
  { key: "builders", label: "Builders", param: "builders", Page: BuilderProspectsPage, views: [{ key: "pool", label: "Pools" }, { key: "home", label: "Homes" }, { key: "customers", label: "Customers" }] },
  { key: "associations", label: "HOAs", param: "associations", Page: AssociationProspectsPage, views: [{ key: "managers", label: "Managers" }, { key: "communities", label: "Communities" }] },
  { key: "restaurants", label: "Restaurants", param: "restaurants", Page: RestaurantProspectsPage, views: [{ key: "30", label: "30 days" }, { key: "90", label: "90 days" }] },
];

export default function BidsPage() {
  const [params, setParams] = useSearchParams();
  const active = TABS.find((tab) => tab.param && tab.param === params.get("tab")) || TABS[0];
  const view = (active.views.find(({ key }) => key === params.get("view")) || active.views[0])?.key;
  const { ask, dialog } = useAdminDialogs(`${active.key}:${view}`);

  // `value` null takes the parameter out of the URL (the first tab, or a tab's first view).
  const go = async (changes) => {
    if (hasLeaveGuards() && !(await ask("Leave with unsaved changes?", { confirmLabel: "Discard changes" }))) return;
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [name, value] of Object.entries(changes)) {
        if (value) next.set(name, value); else next.delete(name);
      }
      return next;
    }, { replace: true });
  };
  const { Page } = active;

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      {dialog}
      <MobileActionScope>
        <AdminCommandHeader swipe
          variant="workspace"
          title="Bids"
          icon={Gavel}
          sections={TABS.map(({ key, label }) => ({ key, label }))}
          activeKey={active.key}
          onSectionChange={(key) => key !== active.key && go({ tab: TABS.find((tab) => tab.key === key).param, view: null })}
          ariaLabel="Bids view"
          navGridClassName="grid-cols-2 lg:grid-cols-7"
          secondarySections={active.views}
          secondaryActiveKey={view}
          onSecondaryChange={(key) => key !== view && go({ view: key === active.views[0].key ? null : key })}
          secondaryAriaLabel={`${active.label} view`}
        />
        <Page view={view} />
      </MobileActionScope>
    </UiSurface>
  );
}
