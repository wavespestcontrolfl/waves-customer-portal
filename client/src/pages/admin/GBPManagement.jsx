import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Badge,
  Button,
  buttonStyles,
  Card,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
  Textarea,
} from "../../components/ui";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
// Photos and hours are saved as raw data. Show a photo count and plain hours; anything else as it came.
const gbpClock = (time) => {
  const [hours, minutes] = time.split(":").map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours % 24 >= 12 ? "PM" : "AM"}`;
};
const gbpDayHours = (day) => (/^\d\d:\d\d$/.test(day?.open) && /^\d\d:\d\d$/.test(day?.close) ? `${gbpClock(day.open)} to ${gbpClock(day.close)}` : null);
export function plainGbpValue(field, raw) {
  if (field !== "photos" && field !== "regular_hours") return raw;
  let data;
  try { data = JSON.parse(raw); } catch { return raw; }
  if (field === "photos") return Array.isArray(data) ? `${data.length} photo${data.length === 1 ? "" : "s"}` : raw;
  const days = Object.entries(data || {}).map(([day, value]) => [day, gbpDayHours(value)]);
  if (!days.length || days.some(([, hours]) => !hours)) return raw;
  return days.map(([day, hours]) => `${day.charAt(0).toUpperCase()}${day.slice(1, 3)} ${hours}`).join(", ");
}

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const text = await r.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        throw new Error("Unexpected non-JSON response from server");
      }
    }
    if (!r.ok) {
      throw new Error(
        data?.error ? `HTTP ${r.status}: ${data.error}` : `HTTP ${r.status}`,
      );
    }
    return data;
  });
}
function safeJsonParse(raw, fallback) {
  if (raw == null) return fallback;
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
  if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : fallback;
  if (fallback && typeof fallback === "object") {
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : fallback;
  }
  return parsed ?? fallback;
}
// Owner 2026-10-30 (audit RR-10/11/12, option A): the push to Google is
// retired. It called Google's deprecated v4 locations API and would have
// sent this page's stored snapshot, not the live listing.
const GOOGLE_EDITS_NOTE =
  "Edits here are saved in the portal only. To change the live listing, edit it in Google Business Profile.";
// With the Places fallback the stored profile was never read, so these
// editors start empty: a save would overwrite the stored values with blanks.
const PROFILE_UNREAD_NOTE =
  "The saved profile could not be loaded, so saving is off. Use Retry above.";
const DAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

// The 9 GBP sub-tabs are grouped into 4 parent sections with a leaf sub-row.
// `subTab` state still holds the LEAF key, so every {subTab === "..."} block
// below is unchanged.
const GBP_TAB_GROUPS = [
  {
    key: "overview",
    label: "Overview",
    tabs: ["overview"],
  },
  {
    key: "profile",
    label: "Profile",
    tabs: ["info", "hours", "services", "photos"],
  },
  {
    key: "updates",
    label: "Updates",
    tabs: ["updates", "history", "bulk"],
  },
  {
    key: "alerts",
    label: "Alerts",
    tabs: ["notifications"],
  },
];
// ══════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ══════════════════════════════════════════════════════════════
export default function GBPManagement() {
  const [locations, setLocations] = useState([]);
  // The selection is an id: the shown location always comes from the latest
  // read, so a save or sync refresh keeps the same location (with its fresh
  // data) and falls back to the first one only when that id is gone.
  const [selectedLocId, setSelectedLocId] = useState(null);
  // Why the locations read failed ("" = it worked). `degraded` = the Google
  // profile read failed and the list is the Places fallback.
  const [locationsError, setLocationsError] = useState("");
  const [degraded, setDegraded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState("overview");
  // History rows for the current filter. The Queue keeps its own pending
  // rows (null until read), so a History filter never decides what the
  // Queue shows. A failed read sets its error instead of an empty list.
  const [updates, setUpdates] = useState([]);
  const [updatesError, setUpdatesError] = useState("");
  const [pendingUpdates, setPendingUpdates] = useState(null);
  const [pendingError, setPendingError] = useState("");
  const [updatesFilter, setUpdatesFilter] = useState("pending");
  const updatesFilterRef = useRef(updatesFilter);
  updatesFilterRef.current = updatesFilter;
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState("");

  // Load locations
  const loadLocations = useCallback(async () => {
    try {
      const d = await adminFetch("/admin/gbp/locations");
      setLocations(d.locations || []);
      setLocationsError("");
      setDegraded(false);
    } catch (err) {
      /* fallback to Places API data */
      try {
        const d = await adminFetch("/admin/reviews/gbp-locations");
        // The Places rows name the Place ID `placeId`; the Google listing
        // links read `googlePlaceId`, as the profile rows name it.
        const locs = (d.locations || []).map((l) => ({
          ...l,
          googlePlaceId: l.placeId,
          gbp: null,
          hasCredentials: false,
          pendingUpdates: 0,
        }));
        setLocations(locs);
        setLocationsError(err.message || "Google profile read failed");
        setDegraded(true);
      } catch (fallbackErr) {
        // Both reads failed: keep any list already shown, and keep its
        // degraded mark (a kept Places list still has no stored profile).
        setLocationsError(fallbackErr.message || err.message || "Read failed");
      }
    }
    setLoading(false);
  }, []);
  const loadUpdates = useCallback(
    async (status) => {
      const asked = status ?? updatesFilter;
      try {
        const d = await adminFetch(
          `/admin/gbp/updates?status=${status || updatesFilter}&limit=100`,
        );
        if (asked === "pending") {
          setPendingUpdates(d.updates || []);
          setPendingError("");
        }
        // A reply for a filter the operator has since left is dropped.
        if (asked === updatesFilterRef.current) {
          setUpdates(d.updates || []);
          setUpdatesError("");
        }
      } catch (e) {
        const message = e.message || "Read failed";
        if (asked === "pending") setPendingError(message);
        if (asked === updatesFilterRef.current) setUpdatesError(message);
      }
    },
    [updatesFilter],
  );
  // Approve, reject and sync change both lists: the Queue's pending rows and
  // the History rows under the current filter.
  const refreshUpdates = async () => {
    await loadUpdates("pending");
    if (updatesFilter !== "pending") await loadUpdates();
  };
  useEffect(() => {
    loadLocations();
  }, [loadLocations]);
  useEffect(() => {
    // The last filter's rows never stand in for this one's: History reads
    // "Loading" (null) until this filter's reply lands.
    setUpdates(null);
    setUpdatesError("");
    loadUpdates(updatesFilter);
  }, [updatesFilter]);
  // Entering the Queue always reads the pending rows fresh.
  useEffect(() => {
    if (subTab === "updates") loadUpdates("pending");
  }, [subTab]);
  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3500);
  };
  const handleSync = async (locId) => {
    setSyncing(true);
    try {
      const d = await adminFetch(`/admin/gbp/locations/${locId}/sync`, {
        method: "POST",
      });
      showToast(`Synced ${locId}: ${d.changesDetected} change(s) detected`);
      await loadLocations();
      await refreshUpdates();
    } catch (e) {
      showToast(`Sync failed: ${e.message}`);
    }
    setSyncing(false);
  };
  const handleSyncAll = async () => {
    if (locations.length === 0) {
      showToast("No locations to sync");
      return;
    }
    setSyncing(true);
    const failed = [];
    for (const loc of locations) {
      try {
        await adminFetch(`/admin/gbp/locations/${loc.id}/sync`, {
          method: "POST",
        });
      } catch {
        failed.push(loc.name || loc.id);
      }
    }
    const synced = locations.length - failed.length;
    showToast(
      failed.length === 0
        ? `All ${synced} locations synced`
        : synced === 0
          ? `Sync failed for every location: ${failed.join(", ")}`
          : `Synced ${synced} of ${locations.length}. Failed: ${failed.join(", ")}`,
    );
    await loadLocations();
    await refreshUpdates();
    setSyncing(false);
  };
  const handleApprove = async (updateId) => {
    try {
      await adminFetch(`/admin/gbp/updates/${updateId}/approve`, {
        method: "POST",
      });
      showToast("Update approved");
      await refreshUpdates();
      await loadLocations();
      return true;
    } catch (e) {
      showToast(`Approve failed: ${e.message}`);
      return false;
    }
  };
  const handleReject = async (updateId) => {
    try {
      await adminFetch(`/admin/gbp/updates/${updateId}/reject`, {
        method: "POST",
      });
      showToast("Update rejected");
      await refreshUpdates();
      return true;
    } catch (e) {
      showToast(`Reject failed: ${e.message}`);
      return false;
    }
  };
  const handleBulkReject = async (ids) => {
    try {
      await adminFetch("/admin/gbp/updates/bulk-reject", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      showToast(`${ids.length} update(s) rejected`);
      await refreshUpdates();
      return true;
    } catch (e) {
      showToast(`Bulk reject failed: ${e.message}`);
      return false;
    }
  };
  const loc = locations.find((l) => l.id === selectedLocId) || locations[0];
  const gbp = loc?.gbp;
  const subTabs = [
    {
      key: "overview",
      label: "Overview",
    },
    {
      key: "info",
      label: "Info",
    },
    {
      key: "hours",
      label: "Hours",
    },
    {
      key: "services",
      label: "Services",
    },
    {
      key: "photos",
      label: "Photos",
    },
    {
      key: "updates",
      label: "Queue",
      badge: locations.reduce((s, l) => s + (l.pendingUpdates || 0), 0),
    },
    {
      key: "history",
      label: "History",
    },
    {
      key: "bulk",
      label: "Bulk",
    },
    {
      key: "notifications",
      label: "Alerts",
    },
  ];
  const subTabByKey = Object.fromEntries(subTabs.map((t) => [t.key, t]));
  const activeGroup =
    GBP_TAB_GROUPS.find((g) => g.tabs.includes(subTab)) || GBP_TAB_GROUPS[0];
  if (loading)
    return (
      <div className="text-ink-secondary p-[60px] text-center">
        Loading GBP data...
      </div>
    );
  return (
    <div>
      {/* Location Selector */}
      <div className="u-mobile-slider flex gap-[10px] mb-[20px] flex-wrap items-center">
        {locations.map((l) => (
          <Button
            key={l.id}
            onClick={() => {
              setSelectedLocId(l.id);
              setSubTab("overview");
            }} aria-pressed={loc?.id === l.id}
            className="min-w-[170px] text-left flex-col items-start"
          >
            {" "}
            <div className="text-ui-body font-medium">{l.name}</div>{" "}
            <div className="flex items-center gap-[6px] mt-[4px]">
              {l.rating && (
                <span className="text-ui-body font-medium">{l.rating}</span>
              )}
              <span className="text-ui-body">({l.totalReviews || 0})</span>
              {l.pendingUpdates > 0 && (
                <Badge tone="warn">{l.pendingUpdates} pending</Badge>
              )}
            </div>{" "}
            <div
              title={l.authError || ""}
              className={
                "text-ui-body mt-[4px] " +
                (loc?.id === l.id
                  ? "text-current"
                  : l.authError
                    ? "text-alert-fg"
                    : "text-ink-secondary")
              }
            >
              {l.hasCredentials
                ? "● API Connected"
                : l.authError
                  ? "● API auth error"
                  : "○ Places API only"}
            </div>{" "}
          </Button>
        ))}
        <Button onClick={handleSyncAll} disabled={syncing} variant="primary">
          {syncing ? "Syncing..." : "Sync All"}
        </Button>{" "}
      </div>
      {locationsError && (
        <Card
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-[8px] p-[12px] text-ui-body text-alert-fg"
        >
          <span>
            {degraded
              ? `The Google profile read failed (${locationsError}). Showing Places data only: profile fields and pending counts are not loaded.`
              : `Could not load locations: ${locationsError}`}
          </span>
          <Button onClick={loadLocations}>
            Retry
          </Button>
        </Card>
      )}
      {/* Sub-tabs: parent groups + leaf sub-row */}
      <div className="mb-2 u-mobile-slider flex flex-wrap justify-center max-md:justify-start gap-1">
        {GBP_TAB_GROUPS.map((g) => {
          const badge = g.tabs.reduce(
            (s, k) => s + (subTabByKey[k]?.badge || 0),
            0,
          );
          const isActive = activeGroup.key === g.key;
          return (
            <Button
              key={g.key}
              onClick={() => setSubTab(g.tabs[0])} aria-pressed={isActive}
            >
              {g.label}
              {badge > 0 && <span>{badge}</span>}
            </Button>
          );
        })}
      </div>
      {activeGroup.tabs.length > 1 && (
        <div className="mb-4 u-mobile-slider flex flex-wrap justify-center max-md:justify-start gap-1">
          {activeGroup.tabs.map((k) => {
            const t = subTabByKey[k];
            const isActive = subTab === k;
            return (
              <Button
                key={k}
                onClick={() => setSubTab(k)} aria-pressed={isActive}
              >
                {t.label}
                {t.badge > 0 && <span>{t.badge}</span>}
              </Button>
            );
          })}
        </div>
      )}
      {!loc ? (
        <Card className="mb-3 text-center p-[40px] text-ink-secondary">
          No locations to show
        </Card>
      ) : (
        <>
          {subTab === "overview" && (
            <OverviewTab
              loc={loc}
              gbp={gbp}
              onSync={() => handleSync(loc.id)}
              syncing={syncing}
            />
          )}
          {subTab === "info" && (
            <BusinessInfoTab
              loc={loc}
              gbp={gbp}
              unread={degraded}
              onSave={loadLocations}
              showToast={showToast}
            />
          )}
          {subTab === "hours" && (
            <HoursTab
              loc={loc}
              gbp={gbp}
              unread={degraded}
              onSave={loadLocations}
              showToast={showToast}
            />
          )}
          {subTab === "services" && (
            <ServicesTab
              loc={loc}
              gbp={gbp}
              unread={degraded}
              onSave={loadLocations}
              showToast={showToast}
            />
          )}
          {subTab === "photos" && <PhotosTab loc={loc} gbp={gbp} />}
          {subTab === "updates" && (
            <UpdateQueueTab
              updates={pendingUpdates}
              error={pendingError}
              onRetry={() => loadUpdates("pending")}
              locations={locations}
              onApprove={handleApprove}
              onReject={handleReject}
              onBulkReject={handleBulkReject}
            />
          )}
          {subTab === "history" && (
            <ChangeHistoryTab
              updates={updates}
              error={updatesError}
              locations={locations}
              filter={updatesFilter}
              setFilter={setUpdatesFilter}
              loadUpdates={loadUpdates}
            />
          )}
          {subTab === "bulk" && (
            <BulkEditTab
              locations={locations}
              unread={degraded}
              onSave={loadLocations}
              showToast={showToast}
            />
          )}
          {subTab === "notifications" && (
            <NotificationsTab showToast={showToast} />
          )}
        </>
      )}
      {/* Toast */}
      {toast && (
        <Card
          role="status"
          className="fixed bottom-5 right-5 z-[130] p-3 text-ui-body font-medium shadow-lg pointer-events-none"
        >
          {toast}
        </Card>
      )}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// OVERVIEW TAB
// ══════════════════════════════════════════════════════════════
function OverviewTab({ loc, gbp, onSync, syncing }) {
  const info = gbp || {};
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(280px,1fr)]">
      {/* Left — Profile Summary */}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[16px]">
          Profile Summary
        </div>
        {[
          {
            label: "Business Name",
            value: info.business_name || loc.name,
          },
          {
            label: "Address",
            value: info.address || loc.address,
          },
          {
            label: "Phone",
            value: info.phone || loc.phone,
          },
          {
            label: "Website",
            value: info.website_url,
            link: true,
          },
          {
            label: "Primary Category",
            value: info.primary_category || "pest_control",
          },
          {
            label: "Store Code",
            value: info.store_code || "—",
          },
          {
            label: "Place ID",
            value: loc.googlePlaceId,
          },
          {
            label: "Last Synced",
            value: info.last_synced_at
              ? new Date(info.last_synced_at).toLocaleString()
              : "Never",
          },
        ].map((f, i) => (
          <div
            key={i}
            className="flex justify-between items-start gap-3 py-2 border-b border-hairline border-zinc-200"
          >
            {" "}
            <span className="text-ui-body text-ink-secondary font-medium shrink-0">
              {f.label}
            </span>
            {f.link && f.value ? (
              <a
                href={f.value}
                target="_blank"
                rel="noopener noreferrer"
                className="text-ui-body text-zinc-900 text-right min-w-0 max-w-[280px] [overflow-wrap:anywhere]"
              >
                {f.value}
              </a>
            ) : (
              <span className="text-ui-body text-zinc-900 text-right min-w-0 max-w-[280px] [overflow-wrap:anywhere]">
                {f.value || "—"}
              </span>
            )}
          </div>
        ))}
      </Card>
      {/* Right — Rating + Actions */}
      <div className="flex flex-col gap-[16px]">
        {" "}
        <Card className="p-5 mb-3 text-center">
          {" "}
          <div className="text-[48px] font-medium text-zinc-900">
            {loc.rating || "—"}
          </div>{" "}
          <div className="text-ui-body text-ink-secondary mt-[4px]">
            {loc.totalReviews || 0} reviews on Google
          </div>{" "}
          <div className="flex gap-[8px] mt-[16px] justify-center flex-wrap">
            {loc.mapsUrl && (
              <a
                href={loc.mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonStyles({
                  variant: "primary",
                  density: "comfortable",
                })}
              >
                View on Maps
              </a>
            )}
            {loc.googleReviewUrl && (
              <a
                href={loc.googleReviewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonStyles({
                  variant: "secondary",
                  density: "comfortable",
                })}
              >
                Review Link
              </a>
            )}
          </div>{" "}
        </Card>{" "}
        <Card className="p-5 mb-3">
          {" "}
          <div className="text-ui-body font-medium text-zinc-900 mb-[12px]">
            Actions
          </div>{" "}
          <div className="flex flex-col gap-[8px]">
            {" "}
            <Button
              onClick={onSync}
              disabled={syncing}
              variant="primary"
              className="w-full"
            >
              {syncing ? "Syncing from Google..." : "Sync from Google"}
            </Button>{" "}
            <div className="text-ui-body text-ink-secondary">
              {GOOGLE_EDITS_NOTE}
            </div>
            {loc.googlePlaceId && (
              <>
                <a
                  href={`https://business.google.com/dashboard/l/${loc.googlePlaceId}`}
                  className={buttonStyles({
                    variant: "secondary",
                    density: "comfortable",
                    className: "text-center",
                  })}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open Google Business
                </a>{" "}
                <a
                  href={`https://business.google.com/posts/l/${loc.googlePlaceId}`}
                  className={buttonStyles({
                    variant: "secondary",
                    density: "comfortable",
                    className: "text-center",
                  })}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Create Google Post
                </a>{" "}
              </>
            )}
          </div>{" "}
        </Card>
        {/* SAB indicator */}
        {info.hide_address && (
          <Card className="p-5 mb-3">
            {" "}
            <div className="text-ui-body font-medium text-zinc-900 mb-[4px]">
              Service-Area Business
            </div>{" "}
            <div className="text-ui-body text-ink-secondary">
              Address is hidden on Google. This location serves customers at
              their premises.
            </div>
            {info.service_areas &&
              (() => {
                const areas = safeJsonParse(info.service_areas, []);
                return (
                  areas.length > 0 && (
                    <div className="text-ui-body text-zinc-900 mt-[8px]">
                      Areas: {areas.map((a) => a.name || a).join(", ")}
                    </div>
                  )
                );
              })()}
          </Card>
        )}
      </div>{" "}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// BUSINESS INFO TAB — editable fields
// ══════════════════════════════════════════════════════════════
function BusinessInfoTab({ loc, gbp, unread, onSave, showToast }) {
  const [form, setForm] = useState({
    business_name: "",
    description: "",
    phone: "",
    website_url: "",
    primary_category: "",
    store_code: "",
    hide_address: false,
  });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setForm({
      business_name: gbp?.business_name || loc?.name || "",
      description: gbp?.description || "",
      phone: gbp?.phone || loc?.phone || "",
      website_url: gbp?.website_url || "",
      primary_category: gbp?.primary_category || "",
      store_code: gbp?.store_code || "",
      hide_address: Boolean(gbp?.hide_address),
    });
  }, [gbp, loc]);
  const handleSave = async () => {
    setSaving(true);
    try {
      await adminFetch(`/admin/gbp/locations/${loc.id}`, {
        method: "PUT",
        body: JSON.stringify(form),
      });
      showToast("Profile updated");
      onSave();
    } catch (e) {
      showToast(`Save failed: ${e.message}`);
    }
    setSaving(false);
  };
  return (
    <div className="max-w-[700px]">
      {" "}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[16px]">
          Edit Business Information
        </div>{" "}
        <FieldGroup>
          {" "}
          <Field label="Business Name">
            <Input
              value={form.business_name}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  business_name: e.target.value,
                }))
              }
            />
          </Field>{" "}
          <Field label="Phone">
            <Input
              value={form.phone}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  phone: e.target.value,
                }))
              }
            />
          </Field>{" "}
        </FieldGroup>{" "}
        <Field label="Website URL">
          <Input
            value={form.website_url}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                website_url: e.target.value,
              }))
            }
          />
        </Field>{" "}
        <Field label="Primary Category">
          <Input
            value={form.primary_category}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                primary_category: e.target.value,
              }))
            }
            placeholder="e.g. pest_control_service"
          />
        </Field>{" "}
        <Field label="Store Code">
          <Input
            value={form.store_code}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                store_code: e.target.value,
              }))
            }
            placeholder="Optional identifier"
          />
        </Field>{" "}
        <Field label="Description">
          <Textarea
            value={form.description}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                description: e.target.value,
              }))
            }
            rows={4}
            placeholder="Business description shown on Google..."
            className="resize-y"
          />
        </Field>{" "}
        <label className="flex items-center gap-[10px] cursor-pointer text-ui-body text-zinc-900 mb-[16px]">
          {" "}
          <Checkbox
            checked={form.hide_address}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                hide_address: e.target.checked,
              }))
            }
          />
          Service-Area Business (hide address)
        </label>{" "}
        <div className="flex gap-[8px]">
          {" "}
          <Button onClick={handleSave} disabled={saving || unread} variant="primary">
            {saving ? "Saving..." : "Save Changes"}
          </Button>{" "}
          {unread && (
            <span role="status" className="text-ui-body text-ink-secondary">
              {PROFILE_UNREAD_NOTE}
            </span>
          )}
        </div>{" "}
        <div className="text-ui-body text-ink-secondary mt-[8px]">
          {GOOGLE_EDITS_NOTE}
        </div>{" "}
      </Card>{" "}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// HOURS TAB
// ══════════════════════════════════════════════════════════════
function HoursTab({ loc, gbp, unread, onSave, showToast }) {
  const [hours, setHours] = useState({});
  const [specialHours, setSpecialHours] = useState([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setHours(safeJsonParse(gbp?.regular_hours, {}));
    setSpecialHours(safeJsonParse(gbp?.special_hours, []));
  }, [gbp, loc?.id]);
  const updateDay = (day, field, value) => {
    setHours((prev) => ({
      ...prev,
      [day]: {
        ...(prev[day] || {}),
        [field]: value,
      },
    }));
  };
  const addSpecialHour = () => {
    setSpecialHours((prev) => [
      ...prev,
      {
        date: "",
        open: "08:00",
        close: "17:00",
        closed: false,
      },
    ]);
  };
  const updateSpecial = (idx, field, value) => {
    setSpecialHours((prev) =>
      prev.map((s, i) =>
        i === idx
          ? {
              ...s,
              [field]: value,
            }
          : s,
      ),
    );
  };
  const removeSpecial = (idx) => {
    setSpecialHours((prev) => prev.filter((_, i) => i !== idx));
  };
  const handleSave = async () => {
    setSaving(true);
    try {
      await adminFetch(`/admin/gbp/locations/${loc.id}/hours`, {
        method: "PUT",
        body: JSON.stringify({ hours }),
      });
      // Always saved, an empty list included, so removing the last entry
      // sticks.
      await adminFetch(`/admin/gbp/locations/${loc.id}/special-hours`, {
        method: "PUT",
        body: JSON.stringify({ specialHours }),
      });
      showToast("Hours updated");
      onSave();
    } catch (e) {
      showToast(`Save failed: ${e.message}`);
    }
    setSaving(false);
  };
  const isToday = (day) =>
    DAYS[new Date().getDay() === 0 ? 6 : new Date().getDay() - 1] === day;
  return (
    <div className="max-w-[600px]">
      {" "}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[16px]">
          Regular Hours
        </div>
        {DAYS.map((day) => {
          const h = hours[day] || {};
          const today = isToday(day);
          return (
            <div
              key={day}
              className={`flex items-center gap-3 rounded-md mb-1 border border-hairline px-3 py-2 ${today ? "border-zinc-400 bg-zinc-50" : "border-zinc-200"}`}
            >
              {" "}
              <span className="text-ui-body w-[100px]">{day}</span>{" "}
              <Input
                type="time"
                value={h.open || "08:00"}
                onChange={(e) => updateDay(day, "open", e.target.value)}
                className="w-[120px]"
              />{" "}
              <span className="text-ink-secondary text-ui-body">to</span>{" "}
              <Input
                type="time"
                value={h.close || "17:00"}
                onChange={(e) => updateDay(day, "close", e.target.value)}
                className="w-[120px]"
              />{" "}
            </div>
          );
        })}
      </Card>{" "}
      <Card className="p-5 mb-3">
        {" "}
        <div className="flex justify-between items-center mb-[16px]">
          {" "}
          <div className="text-ui-body font-medium text-zinc-900">
            Special Hours
          </div>{" "}
          <Button onClick={addSpecialHour} variant="primary">
            + Add
          </Button>{" "}
        </div>
        {specialHours.length === 0 ? (
          <div className="text-ink-secondary text-ui-body text-center p-[20px]">
            No special hours set. Add holidays, seasonal hours, etc.
          </div>
        ) : (
          specialHours.map((sh, i) => (
            <div
              key={i}
              className="flex items-center gap-[8px] mb-[8px] p-[10px] bg-white rounded-md"
            >
              {" "}
              <Input
                type="date"
                value={sh.date}
                onChange={(e) => updateSpecial(i, "date", e.target.value)}
                className="w-[150px]"
              />{" "}
              <label className="flex items-center gap-[4px] text-ui-body text-ink-secondary cursor-pointer">
                {" "}
                <Checkbox
                  checked={sh.closed}
                  onChange={(e) => updateSpecial(i, "closed", e.target.checked)}
                />
                Closed
              </label>
              {!sh.closed && (
                <>
                  {" "}
                  <Input
                    type="time"
                    value={sh.open}
                    onChange={(e) => updateSpecial(i, "open", e.target.value)}
                    className="w-[110px]"
                  />{" "}
                  <span className="text-ink-secondary text-ui-body">to</span>{" "}
                  <Input
                    type="time"
                    value={sh.close}
                    onChange={(e) => updateSpecial(i, "close", e.target.value)}
                    className="w-[110px]"
                  />{" "}
                </>
              )}
              <Button onClick={() => removeSpecial(i)} variant="ghost">
                ×
              </Button>{" "}
            </div>
          ))
        )}
      </Card>{" "}
      {unread && (
        <div role="status" className="text-ui-body text-ink-secondary mb-[8px]">
          {PROFILE_UNREAD_NOTE}
        </div>
      )}
      <Button onClick={handleSave} disabled={saving || unread} variant="primary">
        {saving ? "Saving..." : "Save Hours"}
      </Button>{" "}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// SERVICES TAB
// ══════════════════════════════════════════════════════════════
function ServicesTab({ loc, gbp, unread, onSave, showToast }) {
  const [services, setServices] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [newService, setNewService] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadingSugg, setLoadingSugg] = useState(false);
  useEffect(() => {
    setServices(safeJsonParse(gbp?.services, []));
    setNewService("");
  }, [gbp, loc?.id]);
  const loadSuggestions = async () => {
    setLoadingSugg(true);
    try {
      const d = await adminFetch(
        `/admin/gbp/services/suggestions?category=${encodeURIComponent(gbp?.primary_category || "pest_control")}`,
      );
      setSuggestions(d.services || []);
    } catch {
      setSuggestions([]);
    }
    setLoadingSugg(false);
  };
  useEffect(() => {
    loadSuggestions();
  }, [gbp?.primary_category]);
  const addService = (name) => {
    if (!name.trim() || services.includes(name.trim())) return;
    setServices((prev) => [...prev, name.trim()]);
    setNewService("");
  };
  const removeService = (idx) => {
    setServices((prev) => prev.filter((_, i) => i !== idx));
  };
  const handleSave = async () => {
    setSaving(true);
    try {
      await adminFetch(`/admin/gbp/locations/${loc.id}/services`, {
        method: "PUT",
        body: JSON.stringify({ services }),
      });
      showToast("Services updated");
      onSave();
    } catch (e) {
      showToast(`Save failed: ${e.message}`);
    }
    setSaving(false);
  };
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-[16px]">
      {/* Current services */}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[16px]">
          Current Services ({services.length})
        </div>{" "}
        <div className="flex gap-[8px] mb-[16px]">
          {" "}
          <Input
            value={newService}
            onChange={(e) => setNewService(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addService(newService)}
            placeholder="Add a service..."
            className="flex-[1]"
          />{" "}
          <Button onClick={() => addService(newService)} variant="primary">
            Add
          </Button>{" "}
        </div>
        {services.length === 0 ? (
          <div className="text-ink-secondary text-ui-body text-center p-[20px]">
            No services listed yet
          </div>
        ) : (
          <div className="flex flex-col gap-[4px]">
            {services.map((s, i) => (
              <div
                key={i}
                className="flex justify-between items-center bg-white rounded-md text-ui-body text-zinc-900"
              >
                {s}
                <Button onClick={() => removeService(i)} variant="ghost">
                  ×
                </Button>{" "}
              </div>
            ))}
          </div>
        )}
        {unread && (
          <div role="status" className="text-ui-body text-ink-secondary mt-[16px]">
            {PROFILE_UNREAD_NOTE}
          </div>
        )}
        <Button
          onClick={handleSave}
          disabled={saving || unread}
          variant="primary"
          className="mt-[16px]"
        >
          {saving ? "Saving..." : "Save Services"}
        </Button>{" "}
      </Card>
      {/* Suggested services */}
      <Card className="p-5 mb-3">
        {" "}
        <div className="flex justify-between items-center mb-[16px]">
          {" "}
          <div className="text-ui-body font-medium text-zinc-900">
            Google Suggestions
          </div>{" "}
          <Button
            onClick={loadSuggestions}
            disabled={loadingSugg}
          >
            {loadingSugg ? "Loading..." : "Refresh"}
          </Button>{" "}
        </div>{" "}
        <div className="text-ui-body text-ink-secondary mb-[12px]">
          Click to add to your profile
        </div>{" "}
        <div className="flex flex-wrap gap-[6px]">
          {suggestions
            .filter((s) => !services.includes(s))
            .map((s, i) => (
              <Button key={i} onClick={() => addService(s)}>
                {s}
              </Button>
            ))}
          {suggestions.length === 0 && (
            <div className="text-ink-secondary text-ui-body">
              No suggestions available
            </div>
          )}
        </div>{" "}
      </Card>{" "}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// PHOTOS TAB
// ══════════════════════════════════════════════════════════════
function PhotosTab({ loc, gbp }) {
  const photos = useMemo(() => {
    if (!gbp?.photos) return loc.photos || [];
    const p = safeJsonParse(gbp.photos, []);
    return p.length > 0 ? p : loc.photos || [];
  }, [gbp, loc]);
  return (
    <div>
      {" "}
      <div className="flex justify-between items-center mb-[16px]">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900">
          {loc.name} Photos ({photos.length})
        </div>{" "}
        {loc.googlePlaceId && (
          <a
            href={`https://business.google.com/photos/l/${loc.googlePlaceId}`}
            className={buttonStyles({
              variant: "secondary",
              density: "comfortable",
            })}
            target="_blank"
            rel="noopener noreferrer"
          >
            Manage on Google
          </a>
        )}{" "}
      </div>
      {photos.length === 0 ? (
        <Card className="mb-3 text-center p-[40px] text-ink-secondary">
          No photos found
        </Card>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-[12px]">
          {photos.map((photo, i) => (
            <div
              key={i}
              className="rounded-md overflow-hidden border-hairline border-zinc-200 bg-white"
            >
              {" "}
              <img
                src={photo.url || photo.name}
                alt={`${loc.name} photo ${i + 1}`}
                loading="lazy"
                onError={(e) => {
                  e.target.style.display = "none";
                }}
                className="w-full h-[180px] block object-cover"
              />{" "}
              <div className="text-ui-body text-ink-secondary">
                {photo.widthPx || photo.width}x{photo.heightPx || photo.height}
              </div>{" "}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// UPDATE QUEUE TAB
// ══════════════════════════════════════════════════════════════
function UpdateQueueTab({
  updates,
  error,
  onRetry,
  locations,
  onApprove,
  onReject,
  onBulkReject,
}) {
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [busyById, setBusyById] = useState({});
  const busyIdsRef = useRef(new Set());
  const [bulkRejecting, setBulkRejecting] = useState(false);
  const bulkRejectingRef = useRef(false);
  const toggleSel = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const runItemAction = async (id, kind, fn) => {
    if (busyIdsRef.current.has(id) || bulkRejectingRef.current) return;
    busyIdsRef.current.add(id);
    setBusyById((prev) => ({ ...prev, [id]: kind }));
    try {
      const ok = await fn(id);
      if (ok !== false) {
        setSelectedIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    } finally {
      busyIdsRef.current.delete(id);
      setBusyById((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };
  const runBulkReject = async () => {
    if (bulkRejectingRef.current || selectedIds.size === 0) return;
    bulkRejectingRef.current = true;
    setBulkRejecting(true);
    try {
      const ok = await onBulkReject([...selectedIds]);
      if (ok !== false) setSelectedIds(new Set());
    } finally {
      bulkRejectingRef.current = false;
      setBulkRejecting(false);
    }
  };
  const locName = (id) => locations.find((l) => l.id === id)?.name || id;
  const fieldLabel = (f) =>
    f.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return (
    <div>
      {" "}
      <div className="flex justify-between items-center mb-[16px]">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900">
          Pending Updates{updates ? ` (${updates.length})` : ""}
        </div>
        {selectedIds.size > 0 && (
          <Button
            onClick={runBulkReject}
            disabled={bulkRejecting}
            variant="ghost"
          >
            {bulkRejecting
              ? "Rejecting..."
              : `Reject Selected (${selectedIds.size})`}
          </Button>
        )}
      </div>
      {error && (
        <Card
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-[8px] p-[12px] text-ui-body text-alert-fg"
        >
          <span>Could not load pending updates: {error}</span>
          <Button onClick={onRetry}>
            Retry
          </Button>
        </Card>
      )}
      {!updates ? (
        !error && (
          <Card className="mb-3 text-center p-[40px] text-ink-secondary">
            Loading pending updates...
          </Card>
        )
      ) : updates.length === 0 ? (
        !error && (
          <Card className="mb-3 text-center p-[40px] text-ink-secondary">
            {" "}
            <div className="text-[24px] mb-[8px]"></div>{" "}
            <div className="text-ui-body">No pending updates</div>{" "}
            <div className="text-ui-body mt-[4px]">
              All changes have been reviewed
            </div>{" "}
          </Card>
        )
      ) : (
        <div className="grid gap-[8px]">
          {updates.map((u) => (
            <Card key={u.id} className="p-5 flex flex-wrap items-start gap-[12px]">
              {" "}
              <Checkbox
                checked={selectedIds.has(u.id)}
                onChange={() => toggleSel(u.id)}
                className="mt-[4px] cursor-pointer"
              />{" "}
              <div className="flex-[1] min-w-0">
                {" "}
                <div className="flex flex-wrap justify-between items-center gap-[6px] mb-[6px]">
                  {" "}
                  <div className="flex flex-wrap items-center gap-[8px]">
                    {" "}
                    <span className="text-ui-body font-medium text-zinc-900">
                      {fieldLabel(u.field_name)}
                    </span>{" "}
                    <Badge tone="neutral">{locName(u.location_id)}</Badge>{" "}
                    <Badge tone="neutral">{u.source}</Badge>{" "}
                  </div>{" "}
                  <span className="text-ui-body text-ink-secondary">
                    {new Date(u.detected_at).toLocaleString()}
                  </span>{" "}
                </div>{" "}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-[8px] text-ui-body">
                  {" "}
                  <div className="p-[10px] rounded-md border-hairline border-zinc-200">
                    {" "}
                    <div className="text-ui-body text-ink-secondary font-medium mb-[4px]">
                      OLD VALUE
                    </div>{" "}
                    <div className="text-ink-secondary max-h-[60px] overflow-hidden break-all">
                      {plainGbpValue(u.field_name, u.old_value) || "(empty)"}
                    </div>{" "}
                  </div>{" "}
                  <div className="p-[10px] rounded-md border-hairline border-zinc-200">
                    {" "}
                    <div className="text-ui-body text-zinc-900 font-medium mb-[4px]">
                      NEW VALUE
                    </div>{" "}
                    <div className="text-zinc-900 max-h-[60px] overflow-hidden break-all">
                      {plainGbpValue(u.field_name, u.new_value) || "(empty)"}
                    </div>{" "}
                  </div>{" "}
                </div>{" "}
              </div>{" "}
              <div className="flex w-full gap-[6px] sm:w-auto sm:flex-col">
                {" "}
                <Button
                  onClick={() => runItemAction(u.id, "approve", onApprove)}
                  disabled={Boolean(busyById[u.id]) || bulkRejecting}
                  variant="primary"
                >
                  {busyById[u.id] === "approve" ? "Approving..." : "Approve"}
                </Button>{" "}
                <Button
                  onClick={() => runItemAction(u.id, "reject", onReject)}
                  disabled={Boolean(busyById[u.id]) || bulkRejecting}
                  variant="ghost"
                >
                  {busyById[u.id] === "reject" ? "Rejecting..." : "Reject"}
                </Button>{" "}
              </div>{" "}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// CHANGE HISTORY TAB
// ══════════════════════════════════════════════════════════════
function ChangeHistoryTab({
  updates,
  error,
  locations,
  filter,
  setFilter,
  loadUpdates,
}) {
  const locName = (id) => locations.find((l) => l.id === id)?.name || id;
  const fieldLabel = (f) =>
    f.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  // Main colored pending amber, approved green, rejected red; approved
  // (done) gets strong, pending gets warn, rejected keeps the genuine-alert
  // tone.
  const statusTone = (status) =>
    status === "approved"
      ? "strong"
      : status === "rejected"
        ? "alert"
        : status === "pending"
          ? "warn"
          : "neutral";
  useEffect(() => {
    loadUpdates(filter);
  }, [filter, loadUpdates]);
  return (
    <div>
      {" "}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-[16px]">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900">
          Change History
        </div>{" "}
        <div className="u-mobile-slider flex flex-wrap gap-[4px]">
          {["all", "pending", "approved", "rejected"].map((f) => (
            <Button
              key={f}
              onClick={() => {
                setFilter(f === "all" ? "" : f);
              }} aria-pressed={(filter || "") === (f === "all" ? "" : f)}
            >
              {f}
            </Button>
          ))}
        </div>{" "}
      </div>{" "}
      {error && (
        <Card
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-[8px] p-[12px] text-ui-body text-alert-fg"
        >
          <span>Could not load the change history: {error}</span>
          <Button onClick={() => loadUpdates(filter)}>
            Retry
          </Button>
        </Card>
      )}
      <div className="overflow-x-auto">
        <Table className="w-full">
          <THead>
            <TR>
              {[
                "Location",
                "Field",
                "Source",
                "Status",
                "Old → New",
                "Date",
              ].map((h) => (
                <TH key={h} className="text-ink-secondary text-left">
                  {h}
                </TH>
              ))}
            </TR>
          </THead>
          <TBody>
            {(updates || []).map((u) => (
              <TR key={u.id}>
                <TD>{locName(u.location_id)}</TD>
                <TD className="text-zinc-900">{fieldLabel(u.field_name)}</TD>
                <TD>
                  <Badge tone="neutral">{u.source}</Badge>
                </TD>
                <TD>
                  <Badge tone={statusTone(u.status)}>{u.status}</Badge>
                </TD>
                <TD className="text-ink-secondary max-w-[250px] overflow-hidden whitespace-nowrap">
                  {(u.old_value || "").substring(0, 30)} →{" "}
                  {(u.new_value || "").substring(0, 30)}
                </TD>
                <TD className="text-ink-secondary">
                  {new Date(u.detected_at).toLocaleDateString()}
                </TD>
              </TR>
            ))}
            {updates?.length === 0 && !error && (
              <TR>
                <TD
                  colSpan={6}
                  className="p-[30px] text-center text-ink-secondary"
                >
                  No changes found
                </TD>
              </TR>
            )}
            {!updates && !error && (
              <TR>
                <TD
                  colSpan={6}
                  className="p-[30px] text-center text-ink-secondary"
                >
                  Loading changes...
                </TD>
              </TR>
            )}
          </TBody>
        </Table>
      </div>{" "}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// BULK EDIT TAB
// ══════════════════════════════════════════════════════════════
const BULK_EDIT_FIELDS = [
  { value: "description", label: "Description" },
  { value: "phone", label: "Phone" },
  { value: "website_url", label: "Website URL" },
  { value: "services", label: "Services (JSON)" },
  { value: "hide_address", label: "Hide Address" },
];

function formatBulkPreview(field, value) {
  if (field === "hide_address") {
    return value === "true" ? "Hide Address (SAB)" : "Show Address";
  }
  return value ? value : "(empty — will clear existing values)";
}

function BulkEditTab({ locations, unread, onSave, showToast }) {
  const [selectedLocs, setSelectedLocs] = useState(new Set());
  const [field, setField] = useState("description");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const toggleLoc = (id) => {
    setSelectedLocs((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };
  const selectAll = () => {
    if (selectedLocs.size === locations.length) setSelectedLocs(new Set());
    else setSelectedLocs(new Set(locations.map((l) => l.id)));
  };
  const handleFieldChange = (nextField) => {
    setField(nextField);
    setValue(nextField === "hide_address" ? "false" : "");
  };
  const requestApply = () => {
    if (unread || savingRef.current) return;
    if (selectedLocs.size === 0) {
      showToast("Select at least one location");
      return;
    }
    if (field === "services") {
      try {
        const parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) {
          showToast('Services must be a JSON array (e.g. ["Pest Control"])');
          return;
        }
      } catch {
        showToast('Services must be valid JSON (e.g. ["Pest Control"])');
        return;
      }
    }
    setConfirmOpen(true);
  };
  const handleApply = async () => {
    if (unread || savingRef.current) return;
    if (selectedLocs.size === 0) {
      showToast("Select at least one location");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      let parsedValue = value;
      if (field === "services") parsedValue = JSON.parse(value);
      if (field === "hide_address") parsedValue = value === "true";
      await adminFetch("/admin/gbp/locations/bulk-edit", {
        method: "POST",
        body: JSON.stringify({
          locationIds: [...selectedLocs],
          field,
          value: parsedValue,
        }),
      });
      showToast(`Updated "${field}" for ${selectedLocs.size} location(s)`);
      setConfirmOpen(false);
      onSave();
    } catch (e) {
      showToast(`Bulk edit failed: ${e.message}`);
      setConfirmOpen(false);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const activeFieldLabel =
    BULK_EDIT_FIELDS.find((f) => f.value === field)?.label || field;
  const selectedNames = locations
    .filter((l) => selectedLocs.has(l.id))
    .map((l) => l.name || l.id);
  return (
    <div className="max-w-[700px]">
      {" "}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[16px]">
          Bulk Edit Locations
        </div>{" "}
        <div className="mb-[16px]">
          {" "}
          <span>Select Locations</span>{" "}
          <div className="flex gap-[8px] flex-wrap mt-[4px]">
            {" "}
            <Button onClick={selectAll} aria-pressed={selectedLocs.size === locations.length}>
              {selectedLocs.size === locations.length
                ? "Deselect All"
                : "Select All"}
            </Button>
            {locations.map((l) => (
              <label
                key={l.id}
                className="flex items-center gap-[6px] cursor-pointer text-ui-body rounded-md border-hairline border-zinc-200"
              >
                {" "}
                <Checkbox
                  checked={selectedLocs.has(l.id)}
                  onChange={() => toggleLoc(l.id)}
                />
                {l.name}
              </label>
            ))}
          </div>{" "}
        </div>{" "}
        <FieldGroup>
          {" "}
          <Field label="Field to Edit">
            <Select
              value={field}
              onChange={(e) => handleFieldChange(e.target.value)}
            >
              {BULK_EDIT_FIELDS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </Select>
          </Field>{" "}
        </FieldGroup>{" "}
        <Field label="New Value">
          {field === "description" ? (
            <Textarea
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={4}
              placeholder="Enter the value to apply to all selected locations..."
              className="resize-y"
            />
          ) : field === "hide_address" ? (
            <Select value={value} onChange={(e) => setValue(e.target.value)}>
              <option value="false">Show Address</option>
              <option value="true">Hide Address (SAB)</option>
            </Select>
          ) : (
            <Input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Enter value..."
            />
          )}
        </Field>{" "}
        {unread && (
          <div role="status" className="text-ui-body text-ink-secondary mb-[8px]">
            {PROFILE_UNREAD_NOTE}
          </div>
        )}
        <Button
          onClick={requestApply}
          disabled={saving || unread || selectedLocs.size === 0}
          variant="primary"
        >
          {saving ? "Applying..." : `Apply to ${selectedLocs.size} Location(s)`}
        </Button>{" "}
      </Card>{" "}
      <Dialog
        open={confirmOpen}
        onClose={() => {
          if (!saving) setConfirmOpen(false);
        }}
        size="sm"
        className="admin-shell-v2 font-sans"
      >
        <DialogHeader>
          <DialogTitle>Confirm bulk edit</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="text-ui-body text-zinc-900 mb-[8px]">
            Overwrite <strong>{activeFieldLabel}</strong> across{" "}
            <strong>
              {selectedLocs.size} location{selectedLocs.size === 1 ? "" : "s"}
            </strong>{" "}
            ({selectedNames.join(", ")})?
          </p>
          <Card className="p-[10px] text-ui-body text-zinc-900 whitespace-pre-wrap mb-[8px]">
            {formatBulkPreview(field, value)}
          </Card>
          <p className="text-ui-body text-ink-secondary">{GOOGLE_EDITS_NOTE}</p>
        </DialogBody>
        <DialogFooter>
          <Button
            onClick={() => setConfirmOpen(false)}
            disabled={saving}
            variant="ghost"
          >
            Cancel
          </Button>
          <Button onClick={handleApply} disabled={saving} variant="primary">
            {saving ? "Applying..." : "Confirm Bulk Edit"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// NOTIFICATIONS TAB
// ══════════════════════════════════════════════════════════════
function NotificationsTab({ showToast }) {
  const [prefs, setPrefs] = useState({
    frequency: "daily",
    field_filters: [],
    enabled: true,
  });
  const [saving, setSaving] = useState(false);
  // Save stays off until the saved preferences were read, so a failed read
  // can never overwrite them with the defaults above.
  const [readState, setReadState] = useState("loading"); // loading | loaded | failed
  const [readError, setReadError] = useState("");
  const loadPrefs = useCallback(() => {
    setReadState("loading");
    adminFetch("/admin/gbp/notifications?email=admin@wavespestcontrol.com")
      .then((d) => {
        if (d.preferences) {
          setPrefs({
            ...d.preferences,
            field_filters: safeJsonParse(d.preferences.field_filters, []),
          });
        }
        setReadState("loaded");
      })
      .catch((e) => {
        setReadError(e.message || "Read failed");
        setReadState("failed");
      });
  }, []);
  useEffect(() => {
    loadPrefs();
  }, [loadPrefs]);
  const handleSave = async () => {
    setSaving(true);
    try {
      await adminFetch("/admin/gbp/notifications", {
        method: "PUT",
        body: JSON.stringify({
          email: "admin@wavespestcontrol.com",
          ...prefs,
          field_filters: prefs.field_filters || [],
        }),
      });
      showToast("Notification preferences saved");
    } catch (e) {
      showToast(`Save failed: ${e.message}`);
    }
    setSaving(false);
  };
  const fieldOptions = [
    "business_name",
    "phone",
    "address",
    "website_url",
    "regular_hours",
    "description",
    "primary_category",
    "photos",
    "services",
    "attributes",
  ];
  const toggleField = (f) => {
    const filters = prefs.field_filters || [];
    if (filters.includes(f))
      setPrefs((p) => ({
        ...p,
        field_filters: filters.filter((x) => x !== f),
      }));
    else
      setPrefs((p) => ({
        ...p,
        field_filters: [...filters, f],
      }));
  };
  return (
    <div className="max-w-[600px]">
      {" "}
      <Card className="p-5 mb-3">
        {" "}
        <div className="text-ui-body font-medium text-zinc-900 mb-[12px]">
          GBP Change Alerts
        </div>{" "}
        <div
          role="note"
          className="mb-[16px] rounded-md border-hairline border-zinc-200 p-[12px] text-ui-body text-ink-secondary"
        >
          Preferences only: these GBP profile-change email alert settings are
          saved for your account, but automatic email delivery is not yet
          active.
        </div>
        {readState === "failed" && (
          <div
            role="alert"
            className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] text-ui-body text-alert-fg"
          >
            <span>Could not load the saved preferences: {readError}</span>
            <Button onClick={loadPrefs}>
              Retry
            </Button>
          </div>
        )}
        <label className="flex items-center gap-[10px] cursor-pointer text-ui-body text-zinc-900 mb-[16px]">
          {" "}
          <Checkbox
            checked={prefs.enabled}
            onChange={(e) =>
              setPrefs((p) => ({
                ...p,
                enabled: e.target.checked,
              }))
            }
            className="w-[18px] h-[18px]"
          />
          Enable notifications
        </label>{" "}
        <Field label="Frequency">
          <Select
            value={prefs.frequency}
            onChange={(e) =>
              setPrefs((p) => ({
                ...p,
                frequency: e.target.value,
              }))
            }
          >
            <option value="realtime">Real-time (every change)</option>
            <option value="daily">Daily digest</option>
            <option value="weekly">Weekly digest</option>
            <option value="monthly">Monthly digest</option>
          </Select>
        </Field>{" "}
        <div className="mb-[16px]">
          {" "}
          <span>
            Alert on these fields only (leave empty = all fields)
          </span>{" "}
          <div className="flex flex-wrap gap-[6px] mt-[8px]">
            {fieldOptions.map((f) => {
              const active = (prefs.field_filters || []).includes(f);
              return (
                <Button
                  key={f}
                  onClick={() => toggleField(f)} aria-pressed={active}
                >
                  {f.replace(/_/g, " ")}
                </Button>
              );
            })}
          </div>{" "}
        </div>{" "}
        <Button
          onClick={handleSave}
          disabled={saving || readState !== "loaded"}
          variant="primary"
        >
          {saving
            ? "Saving..."
            : readState === "loading"
              ? "Loading..."
              : "Save Preferences"}
        </Button>{" "}
      </Card>{" "}
    </div>
  );
}

// ── Shared layout helpers ──
function FieldGroup({ children }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">{children}</div>
  );
}
