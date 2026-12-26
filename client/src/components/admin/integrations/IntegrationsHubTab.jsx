// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionFeedback, Button, Card, CardBody, SearchInput } from "../../ui";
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
      throw new Error("Session expired");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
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

function useIntegrationsData() {
  const [integrations, setIntegrations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [gbpLocations, setGbpLocations] = useState(null);
  const [gbpError, setGbpError] = useState(null);
  const [linkedinStatus, setLinkedinStatus] = useState(null);
  const [linkedinError, setLinkedinError] = useState(null);
  const [extraTokens, setExtraTokens] = useState([]);
  const [tokensError, setTokensError] = useState(null);

  const loadHealth = useCallback(() => {
    setLoadError(null);
    return fetchAdminJson("/admin/integrations/health")
      .then((data) => setIntegrations(data?.integrations || []))
      .catch((err) => setLoadError(err.message || "Request failed."))
      .finally(() => setLoading(false));
  }, []);

  const loadGbp = useCallback(() => {
    setGbpError(null);
    return fetchAdminJson("/admin/gbp/locations")
      .then((data) => setGbpLocations(data?.locations || []))
      .catch((err) => {
        setGbpLocations([]);
        setGbpError(`Could not load the Google Business Profile locations. ${err.message || "Request failed."}`);
      });
  }, []);

  const loadLinkedin = useCallback(() => {
    setLinkedinError(null);
    return fetchAdminJson("/admin/settings/linkedin/status")
      .then((data) => setLinkedinStatus(data))
      .catch((err) => {
        setLinkedinStatus(null);
        setLinkedinError(`Could not load the LinkedIn connection status. ${err.message || "Request failed."}`);
      });
  }, []);

  const loadTokens = useCallback(() => {
    setTokensError(null);
    return fetchAdminJson("/admin/kb/tokens/status")
      .then((data) => setExtraTokens(data?.tokens || []))
      .catch((err) => {
        setExtraTokens([]);
        setTokensError(`Could not load additional token checks. ${err.message || "Request failed."}`);
      });
  }, []);

  useEffect(() => {
    loadHealth();
    loadGbp();
    loadLinkedin();
    loadTokens();
  }, [loadHealth, loadGbp, loadLinkedin, loadTokens]);

  const retryHealth = () => {
    setLoading(true);
    loadHealth();
  };

  return {
    integrations, loading, loadError, retryHealth, loadHealth,
    gbpLocations, gbpError, loadGbp,
    linkedinStatus, linkedinError, loadLinkedin,
    extraTokens, tokensError, loadTokens,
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
        <ActionFeedback>
          Connected {banner.gbpConnected}. Status below may take a moment to refresh.
        </ActionFeedback>
      )}
      {banner.gbpFailed && (
        <ActionFeedback error>
          Google Business Profile connection didn&apos;t complete. Please try again.
        </ActionFeedback>
      )}
      {banner.linkedinConnected && (
        <ActionFeedback>
          LinkedIn connected. Status below may take a moment to refresh.
        </ActionFeedback>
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

function HubContent({ loading, loadError, retryHealth, visibleItems, activeCategory, query, onClearQuery, onOpen }) {
  if (loading) return <ActionFeedback className="min-h-20">Loading integrations...</ActionFeedback>;
  if (loadError) {
    return (
      <ActionFeedback error onRetry={retryHealth} className="min-h-20">
        Failed to load integrations: {loadError}
      </ActionFeedback>
    );
  }
  if (visibleItems.length === 0) {
    const emptyText = activeCategory === "needs_attention" && !query.trim()
      ? "Nothing needs attention."
      : "No integrations match your search.";
    return (
      <Card>
        <CardBody className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-ui-body text-ink-secondary">{emptyText}</p>
          {query.trim() && (
            <Button variant="ghost" onClick={onClearQuery}>Clear</Button>
          )}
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

function HubToolbar({ summaryText, query, onQueryChange, mobileActionTarget, checking, onCheckAll }) {
  const checkLabel = checking ? "Checking..." : "Check all";
  return (
    <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:justify-between">
      <div className="order-2 text-ui-body text-ink-secondary u-nums md:order-1">
        {summaryText}
      </div>
      <div className="order-1 flex flex-col gap-2.5 md:order-2 md:flex-row md:items-center">
        <SearchInput
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          aria-label="Search integrations"
          className="w-full md:w-72"
        />
        <AdminMobileAction
          target={mobileActionTarget}
          label={checkLabel}
          icon={NoIcon}
          onClick={onCheckAll}
          disabled={checking}
        >
          <Button variant="primary" loading={checking} onClick={onCheckAll}>
            {checkLabel}
          </Button>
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
  const attentionWord = counts.needsAttention === 1 ? "needs" : "need";
  const summaryText = !data.loading && !data.loadError
    ? `${counts.connected} connected. ${counts.needsAttention} ${attentionWord} attention.`
    : "Checking integrations...";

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
        summaryText={summaryText}
        query={query}
        onQueryChange={setQuery}
        mobileActionTarget={mobileActionTarget}
        checking={actions.checking}
        onCheckAll={actions.runCheckAll}
      />
      <HubContent
        loading={data.loading}
        loadError={data.loadError}
        retryHealth={data.retryHealth}
        visibleItems={visibleItems}
        activeCategory={activeCategory}
        query={query}
        onClearQuery={() => setQuery("")}
        onOpen={openDetail}
      />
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
