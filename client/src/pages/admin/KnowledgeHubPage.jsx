import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useOutletContext, useSearchParams } from "react-router-dom";
import { Library, MessageSquare } from "lucide-react";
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
import BrowseTab from "./knowledge-base/BrowseTab";
import CompanyFactsTab from "./knowledge-base/company-facts/CompanyFactsTab";
import CreateTab from "./knowledge-base/CreateTab";
import KnowledgeQuestionDialog from "./knowledge/KnowledgeQuestionDialog";
import { HealthCheck } from "./knowledge/KnowledgeReader";

const ALL_TABS = [
  { key: "articles", label: "Articles" },
  { key: "company-facts", label: "Company facts" },
  { key: "health", label: "Health & Gaps" },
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

// The "saved" / "could not save" message: shown for a few seconds, the newest one wins.
function useFeedback() {
  const [feedback, setFeedback] = useState(null);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const showFeedback = useCallback((message, error = false) => {
    clearTimeout(timer.current);
    setFeedback({ message, error });
    timer.current = setTimeout(() => setFeedback(null), 3500);
  }, []);
  return [feedback, showFeedback];
}

// No Health issue asked for an article.
const NO_ARTICLE = {};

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

  const [feedback, showFeedback] = useFeedback();
  const [showQA, setShowQA] = useState(false);
  const [showCreate, setShowCreate] = useState(openCreateOnMount);
  const [refreshToken, setRefreshToken] = useState(0);
  // The article a Health issue asked for: { id, collection }.
  const [articleToOpen, setArticleToOpen] = useState(NO_ARTICLE);
  // The Articles tab's question about unsaved typing, asked before another section replaces it.
  const leaveArticlesRef = useRef(null);

  const showTab = (nextTab, open = NO_ARTICLE) => {
    setArticleToOpen(open);
    const next = new URLSearchParams(searchParams);
    next.delete("area");
    next.delete("kbTab");
    next.delete("wikiTab");
    if (nextTab === "articles") next.delete("tab");
    else next.set("tab", nextTab);
    setSearchParams(next, { replace: true });
  };
  const setTab = (nextTab) => (leaveArticlesRef.current ? leaveArticlesRef.current(() => showTab(nextTab)) : showTab(nextTab));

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
        />
      )}

      <CreateArticleDialog
        open={isAdminRole && showCreate}
        isMobile={isMobile}
        showFeedback={showFeedback}
        onClose={() => setShowCreate(false)}
        onCreated={() => {
          setShowCreate(false);
          setRefreshToken((n) => n + 1);
        }}
      />

      <AdminCommandHeader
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
          // A role change starts the list over: no article or editor is carried across.
          key={isAdminRole ? "admin" : "technician"}
          showFeedback={showFeedback}
          isMobile={isMobile}
          canEdit={isAdminRole}
          initialView={articleToOpen.collection || initialArticleView}
          openId={articleToOpen.id}
          onOpenCreate={isAdminRole ? () => setShowCreate(true) : undefined}
          refreshToken={refreshToken}
          leaveGuardRef={leaveArticlesRef}
        />
      )}

      {tab === "company-facts" && isAdminRole && (
        <CompanyFactsTab showFeedback={showFeedback} />
      )}

      {tab === "health" && isAdminRole && <HealthCheck onOpenArticle={(issue) => showTab("articles", issue)} />}
    </UiSurface>
  );
}
