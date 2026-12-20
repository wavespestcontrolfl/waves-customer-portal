// client/src/components/admin/CustomerIntelligenceTab.jsx
// Extracted from the retired V1 CustomersPage.jsx shared-utility module.
// Lazy-loaded by CustomersPageV2 for the AI Advisor view.
import { useState, useEffect, useRef } from "react";
import { formatETDate } from "../../lib/timezone";

const CURRENT_OUTREACH_WINDOW_MS = 30 * 86400000;

function selectCurrentOutreach(items, nowMs = Date.now()) {
  const list = Array.isArray(items) ? items : [];
  const cutoffMs = nowMs - CURRENT_OUTREACH_WINDOW_MS;
  const seen = new Set();
  const pendingOutreach = list
    .map((item) => {
      const date = item?.created_at;
      const ms = date instanceof Date ? date.getTime() : typeof date === "string" ? Date.parse(date) : NaN;
      return { item, ms };
    })
    .filter(({ ms }) => Number.isFinite(ms) && ms > cutoffMs && ms <= nowMs)
    .sort((a, b) => b.ms - a.ms)
    .filter(({ item }) => {
      const key = item.customer_id != null && item.customer_id !== "" ? `c:${item.customer_id}` : `r:${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ item }) => item);
  return { pendingOutreach, excludedOutreachCount: list.length - pendingOutreach.length };
}

function ExcludedOutreachNotice({ count }) {
  if (!count) return null;
  return (
    <p style={{ color: D.muted, fontSize: 14, margin: 0 }}>
      {count} older, duplicate, or undated pending {count === 1 ? "draft is" : "drafts are"} hidden. This list shows the latest draft per customer from the last 30 days.
    </p>
  );
}

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const D = {
  bg: "#F1F5F9",
  card: "#FFFFFF",
  border: "#E2E8F0",
  teal: "#0A7EC2",
  green: "#16A34A",
  amber: "#F0A500",
  red: "#C0392B",
  text: "#334155",
  muted: "#64748B",
  white: "#FFFFFF",
  heading: "#0F172A",
  inputBorder: "#CBD5E1",
};

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

// =============================================================================
// CUSTOMER INTELLIGENCE TAB
// =============================================================================
function currentOpportunities(result) {
  if (!Number.isFinite(result?.totalCustomers)) throw new Error("Incomplete intelligence summary");
  return { ...result, ...selectCurrentOutreach(result.pendingOutreach) };
}

function CustomerIntelligenceTab() {
  const [retryKey, setRetryKey] = useState(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const pendingRef = useRef(new Set());
  const refreshSeqRef = useRef(0);
  const uncertainSeqRef = useRef(0);
  const [pendingActions, setPendingActions] = useState({});
  const [uncertainApprovals, setUncertainApprovals] = useState({});
  const [scanNeedsRefresh, setScanNeedsRefresh] = useState(false);
  const [actionFeedback, setActionFeedback] = useState(null);
  let isAdmin;
  try {
    isAdmin = JSON.parse(localStorage.getItem("waves_admin_user") || "{}")?.role === "admin";
  } catch {
    isAdmin = false;
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    adminFetch("/admin/customers/intelligence")
      .then(currentOpportunities)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [retryKey]);

  const beginAction = (key, action) => {
    if (pendingRef.current.has(key)) return false;
    pendingRef.current.add(key);
    setPendingActions((current) => ({ ...current, [key]: action }));
    setActionFeedback(null);
    return true;
  };

  const finishAction = (key) => {
    pendingRef.current.delete(key);
    setPendingActions((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  };
  const showFeedback = (message, tone = "error", retryRefresh = false) =>
    setActionFeedback({ message, tone, retryRefresh });

  const refreshResults = async (message, tone = "success") => {
    const seq = ++refreshSeqRef.current;
    const uncertaintySnapshot = uncertainSeqRef.current;
    try {
      const result = currentOpportunities(await adminFetch("/admin/customers/intelligence"));
      if (seq !== refreshSeqRef.current) return true;
      setData(result);
      setUncertainApprovals((current) => Object.fromEntries(
        Object.entries(current).filter(([, generation]) => generation > uncertaintySnapshot),
      ));
      setScanNeedsRefresh(false);
      setActionFeedback(message ? { message, tone, retryRefresh: false } : null);
      return true;
    } catch {
      if (seq !== refreshSeqRef.current) return true;
      showFeedback(
        message
          ? `${message} Latest results could not be refreshed.`
          : "Latest results could not be refreshed. Try again.",
        message ? tone : "warning",
        true,
      );
      return false;
    }
  };

  const handleScan = async () => {
    const key = "scan";
    if (!beginAction(key, "scan")) return;
    try {
      await adminFetch("/admin/customers/intelligence/scan", {
        method: "POST",
        body: "{}",
      });
      const refreshed = await refreshResults("Customer intelligence scan completed.");
      if (!refreshed) setScanNeedsRefresh(true);
    } catch {
      showFeedback("Customer intelligence scan failed. Try again.");
    } finally {
      finishAction(key);
    }
  };

  const handleApprove = async (outreach) => {
    const key = `outreach:${outreach.id}`;
    if (!isAdmin || uncertainApprovals[outreach.id] || !beginAction(key, "approve")) return;
    try {
      const result = await adminFetch(
        `/admin/customers/intelligence/retention/${outreach.id}/approve`,
        { method: "PUT", body: JSON.stringify({ approvedBy: "admin" }) },
      );
      setData((current) => ({
        ...current,
        pendingOutreach: (current.pendingOutreach || []).filter(
          (item) => item.id !== outreach.id,
        ),
      }));
      const saved = result?.outreach || {};
      let message = "Retention approval recorded.";
      let tone = "success";
      if (outreach.outreach_type === "sms") {
        if (saved.status === "sent") message = "Retention SMS sent.";
        else if (saved.status === "blocked") {
          message = "Retention SMS was blocked and was not sent.";
          tone = "blocked";
        } else if (saved.status === "approved") {
          message = "Retention SMS approval is recorded; delivery is not confirmed.";
          tone = "warning";
        } else {
          message = `Retention SMS approval returned status ${saved.status || "unknown"}; delivery is not confirmed.`;
          tone = "warning";
        }
      } else if (saved.status === "approved") {
        message = "Call outreach approved for manual follow-up.";
      }
      await refreshResults(message, tone);
    } catch {
      const uncertaintyGeneration = ++uncertainSeqRef.current;
      setUncertainApprovals((current) => ({
        ...current,
        [outreach.id]: uncertaintyGeneration,
      }));
      showFeedback(
        "Approval could not be confirmed. Refresh current status before trying again.",
        "error",
        true,
      );
    } finally {
      finishAction(key);
    }
  };

  const handleStatusUpdate = async ({ key, action, path, body, collection, id, message, errorMessage }) => {
    if (!beginAction(key, action)) return;
    try {
      await adminFetch(path, { method: "PUT", body: JSON.stringify(body) });
      setData((current) => ({
        ...current,
        [collection]: (current[collection] || []).filter((item) => item.id !== id),
      }));
      await refreshResults(message);
    } catch {
      showFeedback(errorMessage);
    } finally {
      finishAction(key);
    }
  };

  const handleSkip = (outreachId) => {
    if (!isAdmin || uncertainApprovals[outreachId]) return;
    return handleStatusUpdate({
      key: `outreach:${outreachId}`,
      action: "skip",
      path: `/admin/customers/intelligence/retention/${outreachId}/skip`,
      body: {},
      collection: "pendingOutreach",
      id: outreachId,
      message: "Retention outreach skipped.",
      errorMessage: "Retention outreach could not be skipped. Try again.",
    });
  };

  const handleUpsellStatus = (upsellId, status) => {
    return handleStatusUpdate({
      key: `upsell:${upsellId}`,
      action: "upsell",
      path: `/admin/customers/intelligence/upsells/${upsellId}`,
      body: { status },
      collection: "upsells",
      id: upsellId,
      message: "Upsell marked as pitched.",
      errorMessage: "Upsell status could not be updated. Try again.",
    });
  };

  if (loading)
    return (
      <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
        Loading customer intelligence...
      </div>
    );
  if (!data)
    return (
      <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
        <p>Retention insights unavailable. The customer intelligence summary could not be loaded.</p>
        <button type="button" onClick={() => setRetryKey((key) => key + 1)} style={{ padding: "10px 16px", marginTop: 12, border: `1px solid ${D.border}`, borderRadius: 4, background: "#fff" }}>Retry retention insights</button>
      </div>
    );

  const { pendingOutreach = [], upsells = [] } = data;
  const MONO = "'JetBrains Mono', monospace";
  const scanPending = Boolean(pendingActions.scan);
  const feedbackColor = { error: D.red, blocked: D.red, warning: D.amber }[actionFeedback?.tone] || D.green;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        {" "}
        <div style={{ fontSize: 14, color: D.muted }}>
          Review prepared outreach and service opportunities.
        </div>{" "}
        <button
          onClick={
            scanNeedsRefresh
              ? () => void refreshResults("Latest results refreshed.")
              : handleScan
          }
          disabled={scanPending}
          style={{
            padding: "6px 14px",
            borderRadius: 6,
            border: `1px solid ${D.teal}`,
            background: "transparent",
            color: D.teal,
            fontSize: 14,
            cursor: "pointer",
            opacity: scanPending ? 0.5 : 1,
          }}
        >
          {scanPending
            ? "Scanning..."
            : scanNeedsRefresh
              ? "Retry scan results"
              : "Run Scan Now"}
        </button>{" "}
      </div>
      {actionFeedback && (
        <div
          role={actionFeedback.tone === "error" ? "alert" : "status"}
          style={{
            padding: "10px 12px",
            border: `1px solid ${D.border}`,
            borderRadius: 6,
            color: feedbackColor,
            fontSize: 14,
          }}
        >
          {actionFeedback.message}
          {actionFeedback.retryRefresh && (
            <button
              type="button"
              onClick={() => void refreshResults("Latest results refreshed.")}
              style={{ marginLeft: 10, color: D.teal, fontSize: 14 }}
            >
              Retry results
            </button>
          )}
        </div>
      )}
      {pendingOutreach.length + upsells.length === 0 && (
        <p style={{ color: D.muted, fontSize: 14 }}>No current outreach or upsell opportunities. Use Directory filters to find customers by health or past retention outcomes.</p>
      )}
      <ExcludedOutreachNotice count={data.excludedOutreachCount} />
      {/* Pending Outreach */}
      {pendingOutreach.length > 0 && (
        <div
          style={{
            background: D.card,
            border: `1px solid ${D.border}`,
            borderRadius: 12,
            padding: 24,
          }}
        >
          {" "}
          <div
            style={{
              fontSize: 16,
              fontWeight: 500,
              color: D.amber,
              marginBottom: 16,
            }}
          >
            Pending Retention Outreach ({pendingOutreach.length})
          </div>
          {pendingOutreach.map((o) => (
            <div
              key={o.id}
              style={{
                padding: "12px 14px",
                background: D.bg,
                borderRadius: 8,
                marginBottom: 8,
              }}
            >
              {" "}
              <div
                style={{
                  fontSize: 14,
                  fontWeight: 500,
                  color: D.heading,
                  marginBottom: 4,
                  overflowWrap: "anywhere",
                }}
              >
                {o.first_name} {o.last_name} — {o.outreach_type?.toUpperCase()}{" "}
                ({o.outreach_strategy?.replace(/_/g, " ")}) · {formatETDate(o.created_at, { month: "short", day: "numeric" })}
              </div>{" "}
              <div
                style={{
                  fontSize: 14,
                  color: D.text,
                  lineHeight: 1.6,
                  marginBottom: 8,
                  padding: "8px 10px",
                  background: D.card,
                  borderRadius: 6,
                  fontStyle: "italic",
                  overflowWrap: "anywhere",
                }}
              >
                "{o.message_content}"
              </div>{" "}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {" "}
                <button
                  onClick={() =>
                    uncertainApprovals[o.id]
                      ? void refreshResults("Latest results refreshed.")
                      : handleApprove(o)
                  }
                  disabled={!isAdmin || Boolean(pendingActions[`outreach:${o.id}`])}
                  style={{
                    padding: "5px 12px",
                    borderRadius: 5,
                    border: "none",
                    background: D.green,
                    color: "#fff",
                    fontSize: 14,
                    fontWeight: 500,
                    cursor: "pointer",
                    opacity:
                      !isAdmin || pendingActions[`outreach:${o.id}`] ? 0.5 : 1,
                  }}
                >
                  {uncertainApprovals[o.id]
                    ? "Check status"
                    : pendingActions[`outreach:${o.id}`] === "approve"
                      ? "Approving..."
                      : o.outreach_type === "sms"
                        ? "Yes Approve & Send"
                        : "Yes Approve & Call"}
                </button>{" "}
                <button
                  onClick={() => handleSkip(o.id)}
                  disabled={
                    !isAdmin ||
                    uncertainApprovals[o.id] ||
                    Boolean(pendingActions[`outreach:${o.id}`])
                  }
                  style={{
                    padding: "5px 12px",
                    borderRadius: 5,
                    border: `1px solid ${D.border}`,
                    background: "transparent",
                    color: D.muted,
                    fontSize: 14,
                    cursor: "pointer",
                    opacity:
                      !isAdmin ||
                      uncertainApprovals[o.id] ||
                      pendingActions[`outreach:${o.id}`]
                        ? 0.5
                        : 1,
                  }}
                >
                  {pendingActions[`outreach:${o.id}`] === "skip"
                    ? "Skipping..."
                    : "Skip"}
                </button>{" "}
              </div>{" "}
            </div>
          ))}
        </div>
      )}

      {/* Upsell Opportunities */}
      {upsells.length > 0 && (
        <div
          style={{
            background: D.card,
            border: `1px solid ${D.border}`,
            borderRadius: 12,
            padding: 24,
          }}
        >
          {" "}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 16,
            }}
          >
            {" "}
            <div style={{ fontSize: 16, fontWeight: 500, color: D.green }}>
              Upsell Opportunities ({upsells.length})
            </div>{" "}
            <div style={{ fontSize: 14, color: D.muted }}>
              Potential:{" "}
              <span style={{ color: D.green, fontFamily: MONO }}>
                ${data.upsellTotalMonthly}/mo
              </span>
            </div>{" "}
          </div>{" "}
          <div
            style={{
              overflowX: "auto",
              // Horizontal scroll-shadow affordance (see CustomerHealthTabs):
              // soft edge shadows reveal off-screen columns, fade at each end.
              background:
                "linear-gradient(to right,#fff 30%,rgba(255,255,255,0)) left center/36px 100% no-repeat local," +
                "linear-gradient(to left,#fff 30%,rgba(255,255,255,0)) right center/36px 100% no-repeat local," +
                "radial-gradient(farthest-side at 0 50%,rgba(0,0,0,0.14),rgba(0,0,0,0)) left center/14px 100% no-repeat scroll," +
                "radial-gradient(farthest-side at 100% 50%,rgba(0,0,0,0.14),rgba(0,0,0,0)) right center/14px 100% no-repeat scroll",
            }}
          >
            {" "}
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              {" "}
              <thead>
                {" "}
                <tr>
                  {" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "left",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    Customer
                  </th>{" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "left",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    Current
                  </th>{" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "left",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    Recommend
                  </th>{" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "right",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    +$/mo
                  </th>{" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "right",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    Conf
                  </th>{" "}
                  <th
                    style={{
                      padding: "8px 12px",
                      fontSize: 14,
                      color: D.muted,
                      textAlign: "center",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    Action
                  </th>{" "}
                </tr>{" "}
              </thead>{" "}
              <tbody>
                {upsells.slice(0, 15).map((u) => (
                  <tr key={u.id}>
                    {" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        fontSize: 14,
                        color: D.heading,
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      {u.first_name} {u.last_name}
                    </td>{" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        fontSize: 14,
                        color: D.muted,
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      {u.waveguard_tier}
                    </td>{" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        fontSize: 14,
                        color: D.teal,
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      {(u.recommended_service || "").replace(/_/g, " ")}
                    </td>{" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        fontSize: 14,
                        color: D.green,
                        textAlign: "right",
                        fontFamily: MONO,
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      +${parseFloat(u.estimated_monthly_value || 0).toFixed(0)}
                    </td>{" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        fontSize: 14,
                        color: D.muted,
                        textAlign: "right",
                        fontFamily: MONO,
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      {Math.round(parseFloat(u.confidence || 0) * 100)}%
                    </td>{" "}
                    <td
                      style={{
                        padding: "8px 12px",
                        textAlign: "center",
                        borderBottom: `1px solid ${D.border}`,
                      }}
                    >
                      {" "}
                      <button
                        onClick={() => handleUpsellStatus(u.id, "pitched")}
                        disabled={Boolean(pendingActions[`upsell:${u.id}`])}
                        style={{
                          padding: "3px 8px",
                          borderRadius: 4,
                          border: "none",
                          background: D.teal,
                          color: "#fff",
                          fontSize: 14,
                          cursor: "pointer",
                          opacity: pendingActions[`upsell:${u.id}`] ? 0.5 : 1,
                        }}
                      >
                        {pendingActions[`upsell:${u.id}`]
                          ? "Saving..."
                          : "Pitch"}
                      </button>{" "}
                    </td>{" "}
                  </tr>
                ))}
              </tbody>{" "}
            </table>{" "}
          </div>{" "}
        </div>
      )}

    </div>
  );
}

export { CustomerIntelligenceTab };
export default CustomerIntelligenceTab;
