// admin-ui-standard: v1
/**
 * <AgentsHubPage> — unified agent oversight surface at /admin/agents.
 * Visible everyday tabs:
 *   - "Waiting" (?tab=needs-you) and "Checking" — the owner's login only, and he lands on the first (owner 2026-12-30)
 *   - "Overview" — AgentControlCenterTab, by Areas or by Models (?tab=models), owner 2026-12-24
 *   - "Runs"     — AgentActivityTab (?tab=activity)
 *   - "Subscriptions" — the owner's login only (owner 2026-12-30)
 *
 * Direct-link-only tabs (hidden from the everyday header strip):
 *   - "Drafts"   — PendingDraftsTab (?tab=drafts; photo_triage & estimate_clarify now live inline in Messages; non-SMS draft alerts keep direct link)
 *   - "Shadow"   — AgentShadowDraftsPage (?tab=shadow; SMS patch-proposal and rule alerts)
 *   - "Dispatch" — AutoDispatchPage (?tab=dispatch; admin-only diagnostic run links)
 *
 * Retired to Mac terminal (owner 2026-12-01): Typed, Hygiene, and Queue panels are
 * removed here; legacy ?tab=typed, ?tab=hygiene, and ?tab=queue links fall back to Overview.
 */
import React, { useState, useCallback, useEffect } from "react";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { Bot } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { Button, UiSurface } from "../../components/ui";
import AgentShadowDraftsPage from "./AgentShadowDraftsPage";
import ApprovalsPage from "./ApprovalsPage";
import PendingDraftsTab from "./PendingDraftsTab";
import AgentActivityTab from "./AgentActivityTab";
import AgentChecksTab from "./agents/AgentChecks";
import AgentSubscriptionsTab from "./agents/AgentSubscriptions";
import AgentControlCenterTab from "./agents/AgentControlCenterTab";
import AutoDispatchPage from "./AutoDispatchPage";
import { getAdminUser } from "../../lib/adminAuth";
import { adminFetch } from "../../utils/admin-fetch";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { readLastList, startLastList } from "../../lib/adminReadCache";

const TAB_KEY = "tab";
const AREAS_KEY = "agents:areas";
const TABS = {
  NEEDS_YOU: "needs-you",
  CHECKING: "checking",
  SUBSCRIPTIONS: "subscriptions",
  OVERVIEW: "overview",
  ACTIVITY: "activity",
  DISPATCH: "dispatch",
  DRAFTS: "drafts",
  SHADOW: "shadow",
  MODELS: "models",
};
const TAB_LIST = [
  { key: TABS.OVERVIEW, label: "Overview" },
  // Runs (URL key stays "activity" so links and the beacon suite keep
  // working) — GATE_AGENT_ACTIVITY; the tab renders a "not enabled" note
  // while the gate is off (the endpoint answers { available: false }).
  { key: TABS.ACTIVITY, label: "Runs" },
  { key: TABS.DRAFTS, label: "Drafts" },
  { key: TABS.SHADOW, label: "Shadow" },
];
// Visible everyday tabs on Agents: Overview and Runs (owner 2026-12-01). Drafts (inline in Messages; non-SMS alerts keep
// ?tab=drafts), Shadow (SMS patch/rule alerts), and admin-only Dispatch stay
// reachable via direct links; Typed, Hygiene, and Queue are retired to terminal.
const VISIBLE_AGENT_TABS = new Set([TABS.OVERVIEW, TABS.ACTIVITY]);
const VISIBLE_TABS = TAB_LIST.filter((t) => VISIBLE_AGENT_TABS.has(t.key));
const OWNER_TABS = [
  { key: TABS.NEEDS_YOU, label: "Waiting" },
  { key: TABS.CHECKING, label: "Checking" },
];
const SUBSCRIPTIONS_TAB = { key: TABS.SUBSCRIPTIONS, label: "Subscriptions" };
const OWNER_SECTIONS = [...OWNER_TABS, ...VISIBLE_TABS, SUBSCRIPTIONS_TAB];
const VALID_TABS = [...TAB_LIST.map((t) => t.key), TABS.MODELS];
// Overview's two views, in the header's second row. Models keeps its own ?tab= key, so links to it still open it.
const OVERVIEW_VIEWS = [
  { key: TABS.OVERVIEW, label: "Areas" },
  { key: TABS.MODELS, label: "Models" },
];

// Overview is the Control center. It makes its own reads beside the hub probe, and draws once the product areas are
// known, because a deep link's ?area= is checked against them.
function OverviewTab({ hub, view, onRetry }) {
  if (!hub.failed) return <AgentControlCenterTab areas={hub.areas} view={view} />;
  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 pb-6">
      <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
        <span>Failed to load Agents</span>
        <Button onClick={onRetry}>Retry</Button>
      </div>
    </UiSurface>
  );
}

// The tab a link opens for this login. Auto-Dispatch is autonomous: its diagnostic deep links remain admin-only, but it is
// no longer a section in the everyday navigation.
function tabFor(param, owner) {
  if (param === TABS.DISPATCH && getAdminUser()?.role === "admin") return param;
  if (VALID_TABS.includes(param) || (owner && OWNER_SECTIONS.some(({ key }) => key === param))) return param;
  return owner ? TABS.NEEDS_YOU : TABS.OVERVIEW;
}

const TAB_PAGES = {
  [TABS.NEEDS_YOU]: ApprovalsPage,
  [TABS.CHECKING]: AgentChecksTab,
  [TABS.ACTIVITY]: AgentActivityTab,
  [TABS.SUBSCRIPTIONS]: AgentSubscriptionsTab,
  [TABS.DISPATCH]: AutoDispatchPage,
  [TABS.DRAFTS]: PendingDraftsTab,
  [TABS.SHADOW]: AgentShadowDraftsPage,
};

export default function AgentsHubPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // One probe: the product areas (GET /admin/agents/control/hub). `areas` is
  // the last ones seen, or null, until it answers; a failed probe with none leaves Overview on Retry.
  const [hub, setHub] = useState(() => ({ areas: readLastList(AREAS_KEY, { anyWidth: true }), failed: false }));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    const keep = startLastList(AREAS_KEY, { anyWidth: true });
    adminFetch("/admin/agents/control/hub")
      .then((d) => {
        const areas = Array.isArray(d?.areas) ? d.areas : [];
        keep(areas);
        if (!disposed) setHub({ areas, failed: false });
      })
      .catch(() => { if (!disposed) setHub((now) => ({ ...now, failed: !now.areas })); });
    return () => { disposed = true; };
  }, [attempt]);
  const retryHub = () => {
    setHub({ areas: null, failed: false });
    setAttempt((n) => n + 1);
  };
  // The server says which login is the owner's; the owner's own tabs hold his requests, checks and bills.
  const owner = useOutletContext()?.user?.ownerLogin === true;
  const tab = tabFor(searchParams.get(TAB_KEY), owner);
  const TabPage = TAB_PAGES[tab];
  const openView = useCallback(
    (next) => {
      // Re-clicking the active section renders nothing new — skip the URL
      // churn (and the usage beacon it would re-fire).
      if (next === tab) return;
      setSearchParams(
        (current) => {
          const params = new URLSearchParams(current);
          params.set(TAB_KEY, next);
          // A header tap opens a view from its start, not on the last area or model.
          params.delete("area");
          params.delete("model");
          return params;
        },
        { replace: true }
      );
    },
    [setSearchParams, tab]
  );

  // Usage beacon for the tab that actually RENDERS: an invalid deep link
  // (?tab=typo) falls back to the first tab without rewriting the URL, so the
  // layout's raw-query beacon would record a tab that never rendered
  // (Codex #2961 r15).
  useRenderedTabBeacon("/admin/agents", tab, [searchParams]);

  const onOverview = tab === TABS.OVERVIEW || tab === TABS.MODELS;

  return (
    <div className="flex flex-col min-h-[calc(100vh-64px)] max-w-[1300px] mx-auto">
      <AdminCommandHeader
        title="Agents"
        swipe
        icon={Bot}
        sections={owner ? OWNER_SECTIONS : VISIBLE_TABS}
        activeKey={onOverview ? TABS.OVERVIEW : tab}
        onSectionChange={openView}
        ariaLabel="Agents section"
        navGridClassName={owner ? "grid-cols-5" : "grid-cols-2"}
        secondarySections={onOverview ? OVERVIEW_VIEWS : []}
        secondaryActiveKey={tab}
        onSecondaryChange={openView}
        secondaryAriaLabel="Group usage by"
        secondaryNavGridClassName="grid-cols-2"
      />
      <div aria-label="Agents content" className="flex-1 min-h-0 flex flex-col">
        {TabPage ? <TabPage /> : <OverviewTab hub={hub} view={tab === TABS.MODELS ? "models" : "areas"} onRetry={retryHub} />}
      </div>
    </div>
  );
}
