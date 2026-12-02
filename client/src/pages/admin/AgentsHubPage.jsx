/**
 * <AgentsHubPage> — unified agent oversight surface at /admin/agents.
 * Tabs rendered as one centered pill:
 *   - "Overview"           — AgentOpsPage (fleet health cards + task queue),
 *                            or the Control center once features.ledger is enabled
 *   - "Triage & Decisions" — AgentDecisionsPage (shadow decision review)
 *   - "Typed"             — TypedDecisionsReviewPage (label typed-decision
 *                            shadow rows)
 *   - "Pending Drafts"     — PendingDraftsTab (owner-approval queue for
 *                            parked message_drafts; approve/revise sends)
 *   - "Shadow Drafts"      — AgentShadowDraftsPage (brand-voice loop:
 *                            silent SMS drafts + nightly judge scores)
 *   - "Models"             — AgentModelsTab (model registry per AI lane +
 *                            Railway env change composer)
 *
 * Per-tab URL state via ?tab=<key>; the URL is the single source of
 * truth (tab derives from useSearchParams on every render), so in-app
 * links that change only the query — e.g. the Overview task queue's
 * "Open Agent Review" actionUrl → ?tab=decisions — switch tabs while
 * the component stays mounted. Default = overview. The legacy
 * /admin/agent-decisions route redirects to ?tab=decisions (App.jsx)
 * so existing bookmarks and server actionUrls keep working.
 *
 * Both pages are imported statically: the hub itself is code-split via
 * App.jsx's lazyWithRetry (which handles stale-chunk reloads after a
 * deploy), so a nested React.lazy here would bypass that retry path
 * for no real chunk-size win — the pages are small.
 *
 * Why a tab wrapper at /admin/agents (not sibling routes): one canonical
 * URL space for agent supervision — upcoming surfaces (shadow SMS drafts,
 * judge scores, agent config) land here as additional tabs rather than
 * scattering across nav sections again.
 *
 * Tier 1 V2 styling for the shell; the embedded pages keep their own
 * Tier 2 styles.
 */
import React, { useState, useCallback, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { Activity, Bot, Cpu, LayoutGrid, MessageSquareDashed, MailCheck, DatabaseZap, Layers, Binary } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AgentOpsPage from "./AgentOpsPage";
import AgentShadowDraftsPage from "./AgentShadowDraftsPage";
import PendingDraftsTab from "./PendingDraftsTab";
import DataHygienePage from "./DataHygienePage";
import AgentActivityTab from "./AgentActivityTab";
import AgentModelsTab from "./AgentModelsTab";
import AgentControlCenterTab from "./agents/AgentControlCenterTab";
import TypedDecisionsReviewPage from "./TypedDecisionsReviewPage";
import AgentQueueTab from "./AgentQueueTab";
import AutoDispatchPage from "./AutoDispatchPage";
import { getAdminUser } from "../../lib/adminAuth";
import { adminFetch } from "../../utils/admin-fetch";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useHubParams } from "./agents/hubParams";

const TAB_KEY = "tab";
const TABS = {
  OVERVIEW: "overview",
  ACTIVITY: "activity",
  DISPATCH: "dispatch",
  TYPED: "typed",
  DRAFTS: "drafts",
  SHADOW: "shadow",
  HYGIENE: "hygiene",
  MODELS: "models",
  QUEUE: "queue",
};
const TAB_LIST = [
  { key: TABS.OVERVIEW, label: "Overview", Icon: LayoutGrid },
  // Runs (URL key stays "activity" so links and the beacon suite keep
  // working) — GATE_AGENT_ACTIVITY; the tab renders a "not enabled" note
  // while the gate is off (the endpoint answers { available: false }).
  { key: TABS.ACTIVITY, label: "Runs", Icon: Activity },
  { key: TABS.DRAFTS, label: "Drafts", Icon: MailCheck },
  { key: TABS.SHADOW, label: "Shadow", Icon: MessageSquareDashed },
  // Models — which model every AI lane runs on today, and the Railway env
  // change that moves it (server/services/model-switchboard.js).
  { key: TABS.MODELS, label: "Models", Icon: Cpu },
];
// GATE_ADMIN_OPS_QUEUE: the Queue tab exists only when the server says the
// gate is on (hub probe), so a dark gate renders nothing new.
const QUEUE_TAB = { key: TABS.QUEUE, label: "Queue", Icon: Layers };
// GATE_TYPED_DECISIONS: the Typed tab (owner labels typed-decision shadow rows;
// the daily admin alert links to ?tab=typed) exists only when the hub probe
// says the lane is live. Fails closed: a dark gate shows no tab and
// ?tab=typed falls back to Overview.
const TYPED_TAB = { key: TABS.TYPED, label: "Typed", Icon: Binary };
// GATE_DATA_HYGIENE_UI: the Hygiene tab (and its API) exists only when the
// hub probe says the review surface is on. Fails closed: a dark gate shows no
// tab and ?tab=hygiene falls back to Overview.
const HYGIENE_TAB = { key: TABS.HYGIENE, label: "Hygiene", Icon: DatabaseZap };
// Visible everyday tabs on Agents (owner 2026-12-01): Overview, Runs, Drafts.
// Models stays openable via direct bookmark; Typed, Shadow, Hygiene, Queue, and
// Dispatch stay reachable via deep links until bell silencing retires them.
const VISIBLE_AGENT_TABS = new Set([TABS.OVERVIEW, TABS.ACTIVITY, TABS.DRAFTS]);
// Literal classes so Tailwind keeps them: one column per visible tab.
const XL_COLS = { 3: "xl:grid-cols-3", 5: "xl:grid-cols-5", 6: "xl:grid-cols-6", 7: "xl:grid-cols-7", 8: "xl:grid-cols-8", 9: "xl:grid-cols-9" };
// Tabs that read ?area= get the product-area strip under the tab row
// (AdminCommandHeader's secondary row). Overview joins while it renders the
// Control center (the old Overview does not read the area).
const AREA_TABS = new Set([TABS.MODELS]);
const ALL_AREAS = "all";
const AREA_LABELS = {
  sms: "SMS",
  calls: "Calls",
  voice: "Voice",
  photos: "Photos",
  estimates: "Sales",
  reports: "Reports",
  email: "Email",
  content: "Content",
  ib: "Intelligence",
  portal: "Portal",
  agents: "Agents",
  office: "Office",
};
const areaLabel = (area) => AREA_LABELS[area.key] || area.label || area.key;
function readsArea(tab, controlCenter) {
  return AREA_TABS.has(tab) || (controlCenter && tab === TABS.OVERVIEW);
}

// Overview is the Control center once the ledger phase exists, else the
// fleet-health page it has always been.
function OverviewTab({ controlCenter, areas }) {
  return controlCenter ? <AgentControlCenterTab areas={areas} /> : <AgentOpsPage embedded />;
}

export default function AgentsHubPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { area, set: setHubParams } = useHubParams();
  // One probe: which gated surfaces exist + the product areas the strip
  // filters by (GET /admin/agents/control/hub). Fails closed to no extras.
  const [hub, setHub] = useState({ features: {}, areas: [] });
  useEffect(() => {
    let disposed = false;
    adminFetch("/admin/agents/control/hub")
      .then((d) => { if (!disposed) setHub({ features: d?.features || {}, areas: Array.isArray(d?.areas) ? d.areas : [] }); })
      .catch(() => { if (!disposed) setHub({ features: {}, areas: [] }); });
    return () => { disposed = true; };
  }, []);
  const queueAvailable = hub.features.queue === true;
  // Auto-Dispatch is autonomous. Its diagnostic deep links remain admin-only,
  // but it is no longer a section in the everyday navigation.
  const controlCenter = hub.features.ledger === true;
  const typedAvailable = hub.features.typed === true;
  const hygieneAvailable = hub.features.hygiene === true;
  const tabList = [
    ...TAB_LIST.flatMap((t) => [
      t,
      ...(t.key === TABS.ACTIVITY && typedAvailable ? [TYPED_TAB] : []),
      ...(t.key === TABS.SHADOW && hygieneAvailable ? [HYGIENE_TAB] : []),
    ]),
    ...(queueAvailable ? [QUEUE_TAB] : []),
  ];
  const visibleTabs = tabList.filter((t) => VISIBLE_AGENT_TABS.has(t.key));
  const validTabs = tabList.map((t) => t.key);
  const paramTab = searchParams.get(TAB_KEY);
  const diagnosticDispatch = paramTab === TABS.DISPATCH && getAdminUser()?.role === "admin";
  const tab = diagnosticDispatch || validTabs.includes(paramTab) ? paramTab : TABS.OVERVIEW;
  const setTab = useCallback(
    (next) => {
      // Re-clicking the active section renders nothing new — skip the URL
      // churn (and the usage beacon it would re-fire).
      if (next === tab) return;
      setSearchParams(
        (current) => {
          const params = new URLSearchParams(current);
          params.set(TAB_KEY, next);
          return params;
        },
        { replace: true }
      );
    },
    [setSearchParams, tab]
  );

  // Usage beacon for the tab that actually RENDERS: an invalid deep link
  // (?tab=typo) falls back to Overview without rewriting the URL, so the
  // layout's raw-query beacon would record a tab that never rendered
  // (Codex #2961 r15).
  useRenderedTabBeacon("/admin/agents", tab, [searchParams]);

  const showAreas = readsArea(tab, controlCenter) && hub.areas.length > 0;
  const areaSections = showAreas ? [{ key: ALL_AREAS, label: "All" }, ...hub.areas.map((a) => ({ key: a.key, label: areaLabel(a) }))] : [];
  const activeArea = hub.areas.some((a) => a.key === area) ? area : ALL_AREAS;

  return (
    <div className="flex flex-col bg-surface-page min-h-[calc(100vh-64px)] max-w-[1300px] mx-auto">
      <AdminCommandHeader
        title="Agents"
        icon={Bot}
        sections={visibleTabs}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Agents section"
        navGridClassName={`grid-cols-2 md:grid-cols-3 ${XL_COLS[visibleTabs.length] || "xl:grid-cols-3"}`}
        secondarySections={areaSections}
        secondaryActiveKey={activeArea}
        onSecondaryChange={(key) => setHubParams({ area: key === ALL_AREAS ? null : key })}
        secondaryAriaLabel="Product area"
        secondaryNavGridClassName="grid-cols-2 md:grid-cols-4 lg:grid-cols-7"
      />
      <div aria-label="Agents content" className="flex-1 min-h-0 flex flex-col">
        {tab === TABS.OVERVIEW ? (
          <OverviewTab controlCenter={controlCenter} areas={hub.areas} />
        ) : tab === TABS.ACTIVITY ? (
          <AgentActivityTab />
        ) : tab === TABS.DISPATCH ? (
          <AutoDispatchPage embedded />
        ) : tab === TABS.TYPED ? (
          <TypedDecisionsReviewPage embedded />
        ) : tab === TABS.DRAFTS ? (
          <PendingDraftsTab embedded />
        ) : tab === TABS.SHADOW ? (
          <AgentShadowDraftsPage embedded />
        ) : tab === TABS.MODELS ? (
          <AgentModelsTab />
        ) : tab === TABS.QUEUE ? (
          <AgentQueueTab embedded />
        ) : (
          <DataHygienePage embedded />
        )}
      </div>
    </div>
  );
}
