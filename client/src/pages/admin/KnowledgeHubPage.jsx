import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useOutletContext, useSearchParams } from "react-router-dom";
import { Activity, BookOpen, Library, ListChecks, MessageSquare } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import {
  ActionFeedback,
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  UiSurface,
} from "../../components/ui";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { adminFetch } from "../../utils/admin-fetch";
import BrowseTab from "./knowledge-base/BrowseTab";
import CompanyFactsTab from "./knowledge-base/company-facts/CompanyFactsTab";
import CreateTab from "./knowledge-base/CreateTab";
import KnowledgeBaseStats from "./knowledge-base/KnowledgeBaseStats";
import KnowledgeQuestionDialog from "./knowledge/KnowledgeQuestionDialog";
import { HealthCheck } from "./knowledge/KnowledgeReader";

const ALL_TABS = [
  { key: "articles", label: "Articles", Icon: BookOpen },
  { key: "company-facts", label: "Company facts", Icon: ListChecks },
  { key: "health", label: "Health & Gaps", Icon: Activity },
];

const OWNER_ONLY_TABS = new Set(["company-facts", "health"]);

function readCachedRole() {
  try {
    return JSON.parse(localStorage.getItem("waves_admin_user") || "null")?.role || null;
  } catch {
    return null;
  }
}

function resolveTab(searchParams, isAdminRole) {
  const direct = searchParams.get("tab");
  const kbTab = searchParams.get("kbTab");
  const wikiTab = searchParams.get("wikiTab");
  let requested = "articles";
  if (direct === "company-facts" || kbTab === "company-facts") requested = "company-facts";
  else if (direct === "health" || direct === "audit" || kbTab === "audit" || wikiTab === "health") requested = "health";
  return !isAdminRole && OWNER_ONLY_TABS.has(requested) ? "articles" : requested;
}

function resolveWorkspaceState(searchParams, outletContext) {
  const role = outletContext?.user?.role || readCachedRole();
  const isAdminRole = role === "admin";
  const isTokensLink = searchParams.get("tab") === "tokens" || searchParams.get("kbTab") === "tokens";
  const wantsTokensRedirect = isAdminRole && isTokensLink;
  const tab = resolveTab(searchParams, isAdminRole);
  const tabs = isAdminRole ? ALL_TABS : ALL_TABS.filter(({ key }) => !OWNER_ONLY_TABS.has(key));
  const initialArticleView = isAdminRole && searchParams.get("kbTab") === "field" ? "lawn-archive" : "written";
  const openCreateOnMount = isAdminRole && searchParams.get("kbTab") === "create";
  return { isAdminRole, wantsTokensRedirect, tab, tabs, initialArticleView, openCreateOnMount };
}

function useIsMobile(breakpoint = 768) {
  const [isMobile, setIsMobile] = useState(
    typeof window !== "undefined" && window.innerWidth < breakpoint,
  );

  useEffect(() => {
    const media = window.matchMedia?.(`(max-width: ${breakpoint - 1}px)`);
    if (!media) return undefined;
    const handleChange = (event) => setIsMobile(event.matches);
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [breakpoint]);

  return isMobile;
}

function CreateArticleDialog({ open, isMobile, showFeedback, onClose, onCreated }) {
  if (!open) return null;
  return (
    <Dialog open onClose={onClose} size="lg">
      <DialogHeader>
        <DialogTitle>New knowledge article</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <CreateTab
          embedded
          isMobile={isMobile}
          showFeedback={showFeedback}
          onCancel={onClose}
          onCreated={onCreated}
        />
      </DialogBody>
    </Dialog>
  );
}

export default function KnowledgeHubPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const outletContext = useOutletContext();
  const isMobile = useIsMobile();
  const {
    isAdminRole,
    wantsTokensRedirect,
    tab,
    tabs,
    initialArticleView,
    openCreateOnMount,
  } = resolveWorkspaceState(searchParams, outletContext);

  useRenderedTabBeacon("/admin/knowledge", wantsTokensRedirect ? null : tab, [searchParams]);

  const [stats, setStats] = useState(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState("");
  const [feedback, setFeedback] = useState(null);
  const [showQA, setShowQA] = useState(false);
  const [showCreate, setShowCreate] = useState(openCreateOnMount);
  const [refreshToken, setRefreshToken] = useState(0);
  const feedbackTimer = useRef(null);

  const setTab = (nextTab) => {
    const next = new URLSearchParams(searchParams);
    next.delete("area");
    next.delete("kbTab");
    next.delete("wikiTab");
    if (nextTab === "articles") next.delete("tab");
    else next.set("tab", nextTab);
    setSearchParams(next, { replace: true });
  };

  const loadStats = useCallback(async () => {
    setStatsLoading(true);
    setStatsError("");
    try {
      setStats(await adminFetch("/admin/kb/stats"));
    } catch {
      setStats(null);
      setStatsError("Knowledge base totals could not be loaded.");
    } finally {
      setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (wantsTokensRedirect || tab !== "articles") return;
    loadStats();
  }, [loadStats, tab, wantsTokensRedirect]);

  useEffect(() => () => clearTimeout(feedbackTimer.current), []);

  const showFeedback = useCallback((message, error = false) => {
    clearTimeout(feedbackTimer.current);
    setFeedback({ message, error });
    feedbackTimer.current = setTimeout(() => setFeedback(null), 3500);
  }, []);

  if (wantsTokensRedirect) {
    return <Navigate to="/admin/settings?tab=integrations" replace />;
  }

  return (
    <UiSurface
      density="comfortable"
      className="mx-auto max-w-[1300px] text-ui-body text-ink-primary"
    >
      {showQA && (
        <KnowledgeQuestionDialog
          open
          onClose={() => setShowQA(false)}
          canFileBack={isAdminRole}
        />
      )}

      <CreateArticleDialog
        open={isAdminRole && showCreate}
        isMobile={isMobile}
        showFeedback={showFeedback}
        onClose={() => setShowCreate(false)}
        onCreated={() => {
          setShowCreate(false);
          loadStats();
          setRefreshToken((n) => n + 1);
        }}
      />

      <AdminCommandHeader hideSectionPicker
        variant="workspace"
        title="Knowledge"
        icon={Library}
        sections={tabs}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Knowledge sections"
        action={{
          label: "Ask a question",
          icon: MessageSquare,
          onClick: (event) => {
            event.currentTarget.focus({ preventScroll: true });
            setShowQA(true);
          },
        }}
        navGridClassName={tabs.length > 1 ? "grid-cols-3" : "grid-cols-1"}
      />

      {feedback && (
        <div className="pointer-events-none fixed bottom-5 right-5 z-[300] max-w-sm rounded-md border-hairline border-zinc-200 bg-white px-4 py-3 shadow-lg">
          <ActionFeedback error={feedback.error}>{feedback.message}</ActionFeedback>
        </div>
      )}

      {tab === "articles" && (
        <BrowseTab
          showFeedback={showFeedback}
          onRefresh={loadStats}
          isMobile={isMobile}
          canEdit={isAdminRole}
          initialView={initialArticleView}
          onOpenCreate={isAdminRole ? () => setShowCreate(true) : undefined}
          refreshToken={refreshToken}
          statsNode={(
            <KnowledgeBaseStats
              stats={stats}
              loading={statsLoading}
              error={statsError}
              onRetry={loadStats}
            />
          )}
        />
      )}

      {tab === "company-facts" && isAdminRole && (
        <CompanyFactsTab showFeedback={showFeedback} />
      )}

      {tab === "health" && isAdminRole && <HealthCheck />}
    </UiSurface>
  );
}
