// admin-ui-standard: v1
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActionFeedback, Button, Card, CardBody, SearchInput, cn } from "../../ui";
import useKeptRead from "../../../hooks/useKeptRead";
import KeptRows from "../KeptRows";
import { AdminMobileAction } from "../AdminMobileActionSlot";
import { handleAdminUnauthorized } from "../../../lib/adminAuth";
import IntegrationCard from "./IntegrationCard";
import IntegrationDetailSheet from "./IntegrationDetailSheet";
import {
  INTEGRATION_CATEGORIES,
  buildHubItems,
  filterHubItems,
  normalizeCategoryKey,
  summarizeHubCounts,
} from "./integrationsHubCatalog";
import { requestReason } from "../../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const NoIcon = () => null;

function fetchAdminJson(path, options = {}) {
  const sentToken = localStorage.getItem("waves_admin_token");
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${sentToken}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  }).then(async (response) => {
    if (response.status === 401) {
      handleAdminUnauthorized(sentToken || "");
      throw Object.assign(new Error("Session expired"), { status: 401 });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(requestReason(data?.error, response.status, options.method)), { status: response.status });
    return data;
  });
}

function readOAuthReturnBanner() {
  if (typeof window === "undefined") {
    return { gbpConnected: null, gbpFailed: false, linkedinConnected: false, linkedinFailed: false };
  }
  const params = new URLSearchParams(window.location.search);
  const gbp = params.get("gbpOAuth");
  const linkedin = params.get("linkedinOAuth");
  return {
    gbpConnected: gbp === "success" ? params.get("location") : null,
    gbpFailed: gbp === "error",
    linkedinConnected: linkedin === "success",
    linkedinFailed: linkedin === "error",
  };
}

function stripOAuthParams() {
  if (typeof window === "undefined" || !window.history?.replaceState || !window.location?.href) return;
  let url;
  try {
    url = new URL(window.location.href);
  } catch {
    return;
  }
  let changed = false;
  for (const key of ["gbpOAuth", "location", "linkedinOAuth"]) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

const ANY_WIDTH = { anyWidth: true };
const readHealth = async () => (await fetchAdminJson("/admin/integrations/health"))?.integrations || [];
const readGbp = async () => (await fetchAdminJson("/admin/gbp/locations"))?.locations || [];
const readTokens = async () => (await fetchAdminJson("/admin/kb/tokens/status"))?.tokens || [];
const saysWhy = (read, what) => (read.error ? `Could not load ${what}. ${read.error.message || "Request failed."}` : null);
const NONE = [];

// Four reads, drawn together: a card that came late would push the others down. A read that fails says so by itself, and
// its cards never repeat what they said last time.
function useIntegrationsData() {
  const health = useKeptRead("settings:integrations", readHealth, ANY_WIDTH);
  const gbp = useKeptRead("settings:gbp", readGbp, ANY_WIDTH);
  const linkedin = useKeptRead("settings:linkedin", () => fetchAdminJson("/admin/settings/linkedin/status"), ANY_WIDTH);
  const tokens = useKeptRead("settings:tokens", readTokens, ANY_WIDTH);
  const all = [health, gbp, linkedin, tokens];
  return {
    integrations: health.value || NONE,
    health: { ...health, value: all.every((read) => read.answered) ? health.value : undefined },
    held: all.some((read) => !read.known && !read.error),
    loadError: health.error?.message || null, retryHealth: health.reread, loadHealth: health.reread,
    gbpLocations: gbp.error ? NONE : gbp.value || null,
    gbpError: saysWhy(gbp, "the Google Business Profile locations"), loadGbp: gbp.reread,
    linkedinStatus: linkedin.error ? null : linkedin.value || null,
    linkedinError: saysWhy(linkedin, "the LinkedIn connection status"), loadLinkedin: linkedin.reread,
    extraTokens: tokens.error ? NONE : tokens.value || NONE,
    tokensError: saysWhy(tokens, "additional token checks"), loadTokens: tokens.reread,
  };
}

function useIntegrationActions({ loadHealth, loadGbp, loadLinkedin, loadTokens }) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(null);
  const checkingRef = useRef(false);
  const [busyGbpId, setBusyGbpId] = useState(null);
  const [busyLinkedin, setBusyLinkedin] = useState(false);
  const [busyGmail, setBusyGmail] = useState(false);
  const [busyBouncie, setBusyBouncie] = useState(false);
  const [connectError, setConnectError] = useState(null);

  const runCheckAll = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    setCheckError(null);
    try {
      await fetchAdminJson("/admin/token-health/check", { method: "POST" });
      await fetchAdminJson("/admin/kb/tokens/check", { method: "POST" });
      await Promise.all([loadHealth(), loadGbp(), loadLinkedin(), loadTokens()]);
    } catch (err) {
      setCheckError(err.message || "Request failed.");
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };

  const startOAuth = async (url, fallbackError, setBusy) => {
    setBusy(true);
    setConnectError(null);
    try {
      const data = await fetchAdminJson(url);
      if (data?.url) {
        window.location.href = data.url;
        return;
      }
      setConnectError(data?.error || fallbackError);
    } catch (err) {
      setConnectError(`Connect failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const connectGbp = (locationId) => startOAuth(
    `/admin/settings/google/auth-url?location=${encodeURIComponent(locationId)}`,
    "Could not start Google connection.",
    (busy) => setBusyGbpId(busy ? locationId : null),
  );

  const connectLinkedin = () => startOAuth(
    "/admin/settings/linkedin/auth-url",
    "Could not start LinkedIn connection.",
    setBusyLinkedin,
  );

  const connectGmail = () => startOAuth(
    "/admin/email/oauth/auth-url",
    "Could not start Gmail connection.",
    setBusyGmail,
  );

  const connectBouncie = () => startOAuth(
    "/bouncie/auth?format=json",
    "Could not start Bouncie connection.",
    setBusyBouncie,
  );

  return {
    checking, checkError, runCheckAll,
    busyGbpId, busyLinkedin, busyGmail, busyBouncie, connectError, setConnectError,
    connectGbp, connectLinkedin, connectGmail, connectBouncie,
  };
}

function OAuthReturnBanners({ banner }) {
  return (
    <>
      {banner.gbpConnected && (
        <ActionFeedback>Connected {banner.gbpConnected}.</ActionFeedback>
      )}
      {banner.gbpFailed && (
        <ActionFeedback error>
          Google Business Profile connection didn&apos;t complete. Please try again.
        </ActionFeedback>
      )}
      {banner.linkedinConnected && (
        <ActionFeedback>LinkedIn connected.</ActionFeedback>
      )}
      {banner.linkedinFailed && (
        <ActionFeedback error>
          LinkedIn connection didn&apos;t complete. Please try again as an admin of the Waves company page.
        </ActionFeedback>
      )}
    </>
  );
}

function InlineCategoryRow({ activeKey, onChange }) {
  return (
    <nav aria-label="Integration category" className="ui-workspace-nav ui-workspace-subnav">
      {INTEGRATION_CATEGORIES.map((cat) => (
        <button
          key={cat.key}
          type="button"
          aria-current={cat.key === activeKey ? "page" : undefined}
          onClick={() => onChange(cat.key)}
          className="ui-workspace-nav-action u-focus-ring"
        >
          {cat.label}
        </button>
      ))}
    </nav>
  );
}

function HubContent({ visibleItems, query, onClearQuery, onOpen }) {
  if (visibleItems.length === 0) {
    // An empty tab shows nothing. A search with no match says so.
    if (!query.trim()) return null;
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-ui-body text-ink-secondary">No integrations match your search.</p>
          <Button variant="ghost" onClick={onClearQuery}>Clear</Button>
        </CardBody>
      </Card>
    );
  }
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {visibleItems.map((item) => (
        <IntegrationCard key={item.id} item={item} onOpen={onOpen} />
      ))}
    </div>
  );
}

function HubToolbar({ counts, query, onQueryChange, mobileActionTarget, checking, onCheckAll }) {
  // A count of zero is left out. There are no counts while the list loads or fails: the list itself says so.
  const summaryText = counts && [
    counts.connected > 0 && `${counts.connected} connected.`,
    counts.needsAttention > 0 && `${counts.needsAttention} ${counts.needsAttention === 1 ? "needs" : "need"} attention.`,
  ].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:justify-between">
      <div className={cn("order-2 text-ui-body text-ink-secondary u-nums md:order-1", counts ? "empty:hidden" : "min-h-[1.5em]")}>
        {summaryText}
      </div>
      <div className="order-1 flex flex-col gap-2.5 md:order-2 md:ml-auto md:flex-row md:items-center">
        <SearchInput
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          aria-label="Search integrations"
          className="w-full md:w-72"
        />
        {/* The phone header button has no spinner, so its word says a check is running. */}
        <AdminMobileAction
          target={mobileActionTarget}
          label={checking ? "Checking..." : "Check all"}
          icon={NoIcon}
          onClick={onCheckAll}
          disabled={checking}
        >
          <Button variant="primary" loading={checking} onClick={onCheckAll}>Check all</Button>
        </AdminMobileAction>
      </div>
    </div>
  );
}

export default function IntegrationsHubTab({
  category,
  onCategoryChange,
  hideInlineCategoryNav = false,
  mobileActionTarget = null,
} = {}) {
  // OAuth return feedback and URL cleanup run before any sheet logic.
  const [oauthBanner] = useState(readOAuthReturnBanner);
  useEffect(() => { stripOAuthParams(); }, []);

  const [localCategory, setLocalCategory] = useState("all");
  const activeCategory = normalizeCategoryKey(category ?? localCategory);
  const handleCategoryChange = (nextKey) => {
    const clean = normalizeCategoryKey(nextKey);
    if (onCategoryChange) onCategoryChange(clean);
    else setLocalCategory(clean);
  };

  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const data = useIntegrationsData();
  const actions = useIntegrationActions(data);

  const allItems = useMemo(
    () => buildHubItems(data),
    [data.integrations, data.gbpLocations, data.gbpError, data.linkedinStatus, data.linkedinError, data.extraTokens],
  );
  const visibleItems = useMemo(
    () => filterHubItems(allItems, activeCategory, query),
    [allItems, activeCategory, query],
  );
  const counts = useMemo(() => summarizeHubCounts(allItems), [allItems]);
  const selectedItem = allItems.find((item) => item.id === selectedId) || null;

  const openDetail = (id) => {
    actions.setConnectError(null);
    setSelectedId(id);
  };

  return (
    <div className="space-y-4">
      <OAuthReturnBanners banner={oauthBanner} />
      {actions.checkError && <ActionFeedback error>Failed to refresh checks: {actions.checkError}</ActionFeedback>}
      {data.gbpError && <ActionFeedback error onRetry={data.loadGbp}>{data.gbpError}</ActionFeedback>}
      {data.linkedinError && <ActionFeedback error onRetry={data.loadLinkedin}>{data.linkedinError}</ActionFeedback>}
      {data.tokensError && <ActionFeedback error onRetry={data.loadTokens}>{data.tokensError}</ActionFeedback>}
      {!hideInlineCategoryNav && (
        <InlineCategoryRow activeKey={activeCategory} onChange={handleCategoryChange} />
      )}
      <HubToolbar
        counts={data.health.value && !data.loadError ? counts : null}
        query={query}
        onQueryChange={setQuery}
        mobileActionTarget={mobileActionTarget}
        checking={actions.checking}
        onCheckAll={actions.runCheckAll}
      />
      <KeptRows
        read={data.health}
        what="integrations"
        held={data.held}
        failed={(message, retry) => <ActionFeedback error onRetry={retry} className="min-h-20">Failed to load integrations: {message}</ActionFeedback>}
      >
        <HubContent visibleItems={visibleItems} query={query} onClearQuery={() => setQuery("")} onOpen={openDetail} />
      </KeptRows>
      <IntegrationDetailSheet
        item={selectedItem} onClose={() => setSelectedId(null)}
        checking={actions.checking} checkError={actions.checkError}
        healthLoadError={data.loadError} onRetryHealth={data.retryHealth} onCheckAll={actions.runCheckAll}
        busyGbpId={actions.busyGbpId} busyLinkedin={actions.busyLinkedin}
        busyGmail={actions.busyGmail} busyBouncie={actions.busyBouncie}
        connectError={actions.connectError}
        onConnectGbp={actions.connectGbp} onConnectLinkedin={actions.connectLinkedin}
        onConnectGmail={actions.connectGmail} onConnectBouncie={actions.connectBouncie}
        onRetryGbp={data.loadGbp} onRetryLinkedin={data.loadLinkedin}
      />
    </div>
  );
}
