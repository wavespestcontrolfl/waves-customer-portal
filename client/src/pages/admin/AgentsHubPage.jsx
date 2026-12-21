// admin-ui-standard: v1
/**
 * <AgentsHubPage> — unified agent oversight surface at /admin/agents.
 * Visible everyday tabs:
 *   - "Overview" — AgentControlCenterTab (the areas board, then lane cards)
 *   - "Runs"     — AgentActivityTab (?tab=activity)
 *   - "Models"   — AgentModelsTab (?tab=models; back in the row, owner 2026-12-20)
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
import { useSearchParams } from "react-router-dom";
import { Bot } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { Button, UiSurface } from "../../components/ui";
import AgentShadowDraftsPage from "./AgentShadowDraftsPage";
import PendingDraftsTab from "./PendingDraftsTab";
import AgentActivityTab from "./AgentActivityTab";
import AgentModelsTab from "./AgentModelsTab";
import AgentControlCenterTab from "./agents/AgentControlCenterTab";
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
  // Models — which model every AI lane runs on today, and the Railway env
  // change that moves it (server/services/model-switchboard.js).
  { key: TABS.MODELS, label: "Models" },
];
// Visible everyday tabs on Agents: Overview and Runs (owner 2026-12-01), plus
// Models (owner 2026-12-20). Drafts (inline in Messages; non-SMS alerts keep
// ?tab=drafts), Shadow (SMS patch/rule alerts), and admin-only Dispatch stay
// reachable via direct links; Typed, Hygiene, and Queue are retired to terminal.
const VISIBLE_AGENT_TABS = new Set([TABS.OVERVIEW, TABS.ACTIVITY, TABS.MODELS]);
const VISIBLE_TABS = TAB_LIST.filter((t) => VISIBLE_AGENT_TABS.has(t.key));
const VALID_TABS = TAB_LIST.map((t) => t.key);
// Literal classes so Tailwind keeps them: one column per visible tab.
const XL_COLS = { 2: "xl:grid-cols-2", 3: "xl:grid-cols-3", 5: "xl:grid-cols-5" };
// Tabs that read ?area= get the product-area strip under the tab row
// (AdminCommandHeader's secondary row).
const AREA_TABS = new Set([TABS.OVERVIEW, TABS.MODELS]);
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

// Overview is the Control center. It waits for the hub probe, because it
// checks a deep link's ?area= against the product areas before its first read.
function OverviewTab({ hub, onRetry }) {
  if (hub.areas) return <AgentControlCenterTab areas={hub.areas} />;
  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 px-3 pb-6 md:px-0">
      {hub.failed ? (
        <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
          <span>Failed to load Agents</span>
          <Button onClick={onRetry}>Retry</Button>
        </div>
      ) : (
        <div className="py-6 text-14 text-ink-secondary" role="status">
          Loading…
        </div>
      )}
    </UiSurface>
  );
}

export default function AgentsHubPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { area, set: setHubParams } = useHubParams();
  // One probe: the product areas the strip filters by
  // (GET /admin/agents/control/hub). `areas` is null until it answers; a
  // failed probe leaves the other tabs without the strip and Overview on Retry.
  const [hub, setHub] = useState({ areas: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    adminFetch("/admin/agents/control/hub")
      .then((d) => { if (!disposed) setHub({ areas: Array.isArray(d?.areas) ? d.areas : [], failed: false }); })
      .catch(() => { if (!disposed) setHub({ areas: null, failed: true }); });
    return () => { disposed = true; };
  }, [attempt]);
  const retryHub = () => {
    setHub({ areas: null, failed: false });
    setAttempt((n) => n + 1);
  };
  const areas = hub.areas || [];
  // Auto-Dispatch is autonomous. Its diagnostic deep links remain admin-only,
  // but it is no longer a section in the everyday navigation.
  const paramTab = searchParams.get(TAB_KEY);
  const diagnosticDispatch = paramTab === TABS.DISPATCH && getAdminUser()?.role === "admin";
  const tab = diagnosticDispatch || VALID_TABS.includes(paramTab) ? paramTab : TABS.OVERVIEW;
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

  const showAreas = AREA_TABS.has(tab) && areas.length > 0;
  const areaSections = showAreas ? [{ key: ALL_AREAS, label: "All" }, ...areas.map((a) => ({ key: a.key, label: areaLabel(a) }))] : [];
  const activeArea = areas.some((a) => a.key === area) ? area : ALL_AREAS;

  return (
    <div className="flex flex-col bg-surface-page min-h-[calc(100vh-64px)] max-w-[1300px] mx-auto">
      <AdminCommandHeader
        title="Agents"
        icon={Bot}
        sections={VISIBLE_TABS}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Agents section"
        navGridClassName={`grid-cols-3 md:grid-cols-3 ${XL_COLS[VISIBLE_TABS.length] || "xl:grid-cols-2"}`}
        secondarySections={areaSections}
        secondaryActiveKey={activeArea}
        onSecondaryChange={(key) => setHubParams({ area: key === ALL_AREAS ? null : key })}
        secondaryAriaLabel="Product area"
        secondaryNavGridClassName="grid-cols-2 md:grid-cols-4 lg:grid-cols-7"
      />
      <div aria-label="Agents content" className="flex-1 min-h-0 flex flex-col">
        {tab === TABS.ACTIVITY ? (
          <AgentActivityTab />
        ) : tab === TABS.DISPATCH ? (
          <AutoDispatchPage embedded />
        ) : tab === TABS.DRAFTS ? (
          <PendingDraftsTab embedded />
        ) : tab === TABS.SHADOW ? (
          <AgentShadowDraftsPage embedded />
        ) : tab === TABS.MODELS ? (
          <AgentModelsTab />
        ) : (
          <OverviewTab hub={hub} onRetry={retryHub} />
        )}
      </div>
    </div>
  );
}
