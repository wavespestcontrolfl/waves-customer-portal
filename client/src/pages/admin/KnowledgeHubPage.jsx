// admin-ui-standard: v1
import { getAdminUser } from "../../lib/adminAuth";
import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useOutletContext, useSearchParams } from "react-router-dom";
import { Library, MessageSquare, Plus } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import {
  ActionFeedback,
  Dialog,
  DialogHeader,
  DialogTitle,
  UiSurface,
  useConfirmDialog,
} from "../../components/ui";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import BrowseTab from "./knowledge-base/BrowseTab";
import CompanyFactsTab from "./knowledge-base/company-facts/CompanyFactsTab";
import { FACT_STATES } from "./knowledge-base/company-facts/factCopy";
import { ARTICLE_VIEWS, LEAVE_UNSAVED } from "./knowledge-base/config";
import CreateTab from "./knowledge-base/CreateTab";
import KnowledgeQuestionDialog from "./knowledge/KnowledgeQuestionDialog";
import { HealthCheck } from "./knowledge/KnowledgeReader";

const ALL_TABS = [
  { key: "articles", label: "Articles" },
  { key: "company-facts", label: "Facts" },
  { key: "health", label: "Health" },
];

const OWNER_ONLY_TABS = new Set(["company-facts", "health"]);

function readCachedRole() {
  return getAdminUser()?.role || null;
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

// Actions come first. The section row shows only when there is more than one section. For the office, two
// sections bring a creation action and a second row: the collections of Articles, the states of Company facts.
function KnowledgeHeader({ tabs, tab, onTab, office, view, onView, factState, factsRef, onAsk, onCreate }) {
  const ask = { label: "Ask a question", icon: MessageSquare, onClick: onAsk };
  const own = office && {
    articles: { lead: { label: "Article", "aria-label": "New article", icon: Plus, onClick: onCreate }, rows: ARTICLE_VIEWS, active: view, onChange: onView, name: "Article collection" },
    "company-facts": { lead: { label: "Draft", "aria-label": "Add draft", icon: Plus, onClick: () => factsRef.current?.add() }, rows: FACT_STATES, active: factState, onChange: (key) => factsRef.current?.choose(key), name: "Fact state" },
  }[tab];
  return (
    <AdminCommandHeader
      variant="workspace"
      title="Knowledge"
      swipe
      icon={Library}
      actions={own ? [own.lead, ask] : [ask]}
      sections={tabs.length > 1 ? tabs : []}
      activeKey={tab}
      onSectionChange={onTab}
      ariaLabel="Knowledge sections"
      secondarySections={own?.rows}
      secondaryActiveKey={own?.active}
      onSecondaryChange={own?.onChange}
      secondaryAriaLabel={own?.name}
    />
  );
}

// Once something is typed, Escape, a tap outside and leaving the page ask before they drop it. Cancel is the plain way out.
function CreateArticleDialog({ isMobile, showFeedback, onClose, onCreated }) {
  const [typed, setTyped] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  useUnsavedLeaveGuard(typed);
  const leave = async () => {
    if (!typed || (await confirm(...LEAVE_UNSAVED))) onClose();
  };
  return (
    <>
      <Dialog open onClose={leave} size="lg">
        <DialogHeader>
          <DialogTitle>New article</DialogTitle>
        </DialogHeader>
        <CreateTab isMobile={isMobile} showFeedback={showFeedback} onTyped={() => setTyped(true)} onCancel={onClose} onCreated={onCreated} />
      </Dialog>
      {confirmDialog}
    </>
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
  const [articleView, setArticleView] = useState(initialArticleView);
  // The Company facts tab: the state its list shows, and its own header moves ({ add, choose }).
  const [factState, setFactState] = useState("draft");
  const factsRef = useRef(null);
  // The open tab's question about unsaved typing (Articles, Company facts), asked before another section or collection replaces it.
  const leaveRef = useRef(null);
  const leaveTab = (move) => (leaveRef.current ? leaveRef.current(move) : move());

  const showTab = (nextTab, open = NO_ARTICLE) => {
    setArticleToOpen(open);
    setArticleView(open.collection || "written");
    setFactState("draft");
    const next = new URLSearchParams(searchParams);
    next.delete("area");
    next.delete("kbTab");
    next.delete("wikiTab");
    if (nextTab === "articles") next.delete("tab");
    else next.set("tab", nextTab);
    setSearchParams(next, { replace: true });
  };
  // The opener takes focus first, so it gets it back when the popup closes.
  const opening = (show) => (event) => {
    event.currentTarget.focus({ preventScroll: true });
    show(true);
  };

  if (wantsTokensRedirect) {
    return <Navigate to="/admin/settings?tab=integrations" replace />;
  }

  return (
    <UiSurface
      density="comfortable"
      className="mx-auto max-w-[1300px] text-ui-body text-ink-primary"
    >
      {showQA && <KnowledgeQuestionDialog open onClose={() => setShowQA(false)} />}

      {isAdminRole && showCreate && (
        <CreateArticleDialog
          isMobile={isMobile}
          showFeedback={showFeedback}
          onClose={() => setShowCreate(false)}
          onCreated={() => { setShowCreate(false); setRefreshToken((n) => n + 1); }}
        />
      )}

      <KnowledgeHeader
        tabs={tabs}
        tab={tab}
        onTab={(nextTab) => leaveTab(() => showTab(nextTab))}
        office={isAdminRole}
        view={articleView}
        onView={(key) => leaveTab(() => setArticleView(key))}
        factState={factState}
        factsRef={factsRef}
        onAsk={opening(setShowQA)}
        onCreate={opening(setShowCreate)}
      />

      {feedback && (
        // At the top: the phone's tab bar and Safari cover the bottom of the screen.
        <div className="pointer-events-none fixed right-[calc(20px+env(safe-area-inset-right,0px))] top-[calc(20px+env(safe-area-inset-top,0px))] z-[300] max-w-[calc(100vw-40px)] rounded-md border-hairline border-zinc-200 bg-white px-4 py-3 shadow-lg">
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
          view={articleView}
          openId={articleToOpen.id}
          refreshToken={refreshToken}
          leaveGuardRef={leaveRef}
        />
      )}

      {tab === "company-facts" && isAdminRole && (
        <CompanyFactsTab showFeedback={showFeedback} status={factState} onStatus={setFactState} headerRef={factsRef} leaveGuardRef={leaveRef} />
      )}

      {tab === "health" && isAdminRole && <HealthCheck onOpenArticle={(issue) => showTab("articles", issue)} />}
    </UiSurface>
  );
}
