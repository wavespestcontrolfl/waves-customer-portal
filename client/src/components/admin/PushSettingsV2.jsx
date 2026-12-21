// client/src/components/admin/PushSettingsV2.jsx
// Monochrome V2 of PushSettings (Notifications tab). Strict 1:1 on endpoints + behavior:
//   GET  /admin/push/preferences
//   PUT  /admin/push/preferences   { preferences }
// Plus device push enable/disable + test via shared helpers in lib/push-subscribe.
// alert-fg reserved for priority=urgent dot, push-error banner, and Disable button.
//
// Audit focus:
// - ensurePushSubscription: requests browser permission + registers
//   service worker + subscribes to VAPID push. Confirm graceful UX
//   when the user denies permission (no infinite loading, no error
//   eaten silently).
// - PUT preferences: optimistic UI on Switch toggles. If the PUT
//   fails (network drop / auth expired), the toggle should revert
//   to the server state — don't leave the user thinking quiet hours
//   are on when they aren't.
// - sendTestPush: useful for validation; rate-limit to prevent
//   abuse. A test push that fails to deliver should surface an
//   actionable error (browser denied / endpoint expired / VAPID
//   misconfig).
// - Per-admin scope: preferences are per-admin user, not global.
//   Confirm the GET/PUT both filter by the authenticated admin and
//   that one admin can't accidentally read or overwrite another's
//   preferences.
// - disablePush: must clean up the subscription server-side too,
//   not just locally. Otherwise we keep firing pushes to an
//   endpoint the browser has revoked.
import { useState, useEffect } from "react";
import { Button, Card, CardBody, Switch, UiSurface, cn } from "../../components/ui";
import {
  ensurePushSubscription,
  disablePush,
  isPushEnabled,
  sendTestPush,
} from "../../lib/push-subscribe.js";
import { isWavesAdminApp } from "../../native/platform";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...options,
  }).then((r) => {
    if (!r.ok) {
      const err = new Error(`HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  });
}

// Gateway/timeout statuses can arrive while the server's PUT transaction is
// still running (or after it committed), so treat them as unknown outcomes
// just like a dropped network connection.
const AMBIGUOUS_SAVE_STATUSES = new Set([408, 502, 503, 504]);

const PRIORITY_CLASS = {
  urgent: "bg-alert-fg",
  high: "bg-zinc-700",
  normal: "bg-zinc-500",
  low: "bg-zinc-300",
};

// Human labels for the bell-policy category overrides (keys come from
// GET /admin/push/preferences → bellCategories; unknown keys fall back to
// a title-cased version of the raw category).
const BELL_CATEGORY_LABELS = {
  payment: "Payment failures",
  billing: "Billing follow-ups",
  dispute: "Payment disputes",
  job_application: "Job applications",
  estimate_converted: "Estimate conversion follow-ups",
  estimate_measurement_review: "Estimate measurement challenges",
  estimate_hot_view: "Estimate hot views",
  estimate_change_request: "Estimate change requests",
  estimate_stuck: "Customers stuck or still deciding on an estimate",
  customer_landline_from_call: "Landline numbers from calls",
  visit_prep_photos: "Customer photos before a visit",
  truck_kit: "Truck check tool issues",
  truck_photo_check: "Truck photo check reviews",
  access_codes: "Gate codes for the office to review",
  alert: "Operational alerts",
  system: "System events",
  service: "Service events",
  lead: "Lead activity (non-new-lead)",
  estimate: "Estimate activity (views, expiries)",
  agents: "Agent runs",
  newsletter: "Newsletter",
  content: "Content engine",
  knowledge: "Knowledge base",
  review: "Reviews",
  credential: "Credential expiry",
  stale_visit_sweep: "Stale visit sweep",
  wdo_report_attention: "WDO report attention",
  schedule: "Schedule changes",
  schedule_conflict: "Schedule conflicts",
  email_digest: "Email digest",
  token_alert: "Token alerts",
  tax: "Tax",
  payroll: "Payroll payments (Mercury)",
  payout: "Payout deposits",
  call_pipeline_drift: "Call pipeline drift",
  social_compliance_rejected: "Social compliance rejections",
  customer: "Customer account events",
  eval_regression: "Eval regressions",
  "service-prefs": "Service preference changes",
  email_alert: "Email alerts (complaints, lead review)",
  email_rescue: "Email rescued from spam",
  email_rescue_review: "Spam rescue needs review",
  typed_decisions: "AI decision review list",
  llm_cost: "AI spend spikes",
  review_low_rating: "New Google reviews of 4 stars or fewer",
};

const bellCategoryLabel = (cat) =>
  BELL_CATEGORY_LABELS[cat] ||
  String(cat).replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

// Owner ruling 2026-12-01 ("build all", Control Tower): 1-click preset that
// silences push + sound for routine and office-handled call/system triggers
// while leaving bell rows intact for office staff and keeping urgent owner
// escalations (60-min lead reminders, failed payments, card spend, regulatory
// notices, Twilio failures, low reviews) pushing normally.
export const OWNER_QUIET_MUTED_PUSH_KEYS = new Set([
  "live_call_next_step",
  "call_commitment_overdue",
  "customer_missed_call",
  "unknown_missed_call",
  "customer_voicemail_callback",
  "sms_operational_followup",
  "payment_succeeded",
  "estimate_expired",
  "review_received",
  "low_inventory",
  "seo_sync_failed",
  "kb_audit_flagged",
  "dashboard_alert",
  "internal_admin_alert",
  "job_complete",
]);

export function applyOwnerQuietPreset(list) {
  return (list || []).map((pref) => (
    OWNER_QUIET_MUTED_PUSH_KEYS.has(pref.key)
      ? { ...pref, push_enabled: false, sound_enabled: false }
      : pref
  ));
}

function PreferenceSwitch({ name, ...props }) {
  return (
    <Switch
      aria-label={name}
      className="aria-checked:!bg-[var(--waves-ocean)] aria-checked:[&>span]:!bg-[var(--surface-primary)]"
      {...props}
    />
  );
}

export default function PushSettingsV2() {
  const [pushOn, setPushOn] = useState(false);
  const [prefs, setPrefs] = useState([]);
  const [catPrefs, setCatPrefs] = useState([]);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState("");
  const [pushError, setPushError] = useState("");
  const [prefsLoading, setPrefsLoading] = useState(true);
  const [prefsFailed, setPrefsFailed] = useState(false);
  const [prefsVersion, setPrefsVersion] = useState(null);

  const loadPreferences = async ({ clearError = false } = {}) => {
    setPrefsLoading(true);
    setPrefsFailed(false);
    try {
      const r = await adminFetch("/admin/push/preferences");
      setPrefs(r.preferences || []);
      setCatPrefs(r.bellCategories || []);
      setPrefsVersion(r.version || null);
      if (clearError) setPushError("");
      return true;
    } catch {
      setPrefsFailed(true);
      return false;
    } finally {
      setPrefsLoading(false);
    }
  };

  useEffect(() => {
    isPushEnabled({ apiBase: API_BASE, verifyServer: true }).then(setPushOn);
    void loadPreferences();
  }, []);

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2500);
  };

  const togglePush = async () => {
    setBusy(true);
    setPushError("");
    try {
      if (pushOn) {
        await disablePush({ apiBase: API_BASE });
        setPushOn(false);
        showToast("Push disabled on this device");
      } else {
        await ensurePushSubscription({ apiBase: API_BASE });
        setPushOn(true);
        showToast("Push enabled on this device");
      }
    } catch (e) {
      setPushError(e.message || "Failed to enable push notifications");
    } finally {
      setBusy(false);
    }
  };

  const controlsDisabled = saving || prefsLoading || prefsFailed;

  const updatePref = (key, field, value) => {
    if (controlsDisabled) return;
    setPrefs((cur) =>
      cur.map((p) => (p.key === key ? { ...p, [field]: value } : p)),
    );
  };

  const save = async () => {
    if (controlsDisabled) return;
    setSaving(true);
    setPushError("");
    try {
      const saved = await adminFetch("/admin/push/preferences", {
        method: "PUT",
        body: JSON.stringify({
          preferences: [...prefs, ...catPrefs],
          ...(prefsVersion ? { expectedVersion: prefsVersion } : {}),
        }),
      });
      if (saved?.version) setPrefsVersion(saved.version);
      showToast("Preferences saved");
    } catch (e) {
      // Distinguish confirmed HTTP rejections (4xx/500 where the server
      // finished and rolled back — including 409 VERSION_CONFLICT if an
      // earlier timed-out save committed late) from unknown outcomes (dropped
      // connections, timeouts, or 408/502/503/504 gateway responses where the
      // PUT transaction may still be running). For unknown outcomes, keep
      // controls locked until the user explicitly reloads via Try again; any
      // subsequent save carries expectedVersion so a late commit rejects stale
      // overwrites with 409.
      const confirmedRejection = Boolean(e?.status && !AMBIGUOUS_SAVE_STATUSES.has(e.status));
      if (confirmedRejection) {
        const reloaded = await loadPreferences();
        setPushError(
          e.status === 409
            ? (reloaded
              ? "Your notification settings changed on the server. Reloaded the latest settings."
              : "Your notification settings changed on the server, and reloading them failed. Try again before saving.")
            : (reloaded
              ? `Couldn't save notification preferences (${e.message}). Reloaded saved settings from the server.`
              : `Couldn't save notification preferences (${e.message}), and reloading saved settings failed. Try again before saving.`),
        );
      } else {
        setPrefsFailed(true);
        setPushError(
          `Couldn't confirm saving notification preferences (${e?.message || "network error"}). Try again once connected to reload saved settings before making changes.`,
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setPushError("");
    try {
      const result = await sendTestPush({ apiBase: API_BASE });
      showToast(
        result.sent
          ? "Test notification sent"
          : "No active device subscription",
      );
    } catch (e) {
      setPushError(e.message || "Couldn't send test notification");
    }
  };

  const groups = prefs.reduce((acc, p) => {
    (acc[p.group] = acc[p.group] || []).push(p);
    return acc;
  }, {});

  return (
    <UiSurface as={Card} id="notifications" density="touch">
      {" "}
      <CardBody>
        {/* Header */}
        <div className="flex justify-between items-start mb-4 gap-3 flex-wrap">
          {" "}
          <div>
            {" "}
            <div className="text-18 font-semibold text-ink-primary">
              Notifications
            </div>{" "}
          </div>{" "}
          <div className="flex gap-2 u-mobile-slider w-full sm:w-auto [&>button]:flex-1 [&>button]:!min-h-12 sm:[&>button]:flex-none">
            {" "}
            {prefs.some((p) => p.ownerOnly) && (
              <Button
                size="sm"
                disabled={controlsDisabled}
                onClick={() => {
                  setPrefs((cur) => applyOwnerQuietPreset(cur));
                  showToast("Quiet owner preset applied — click Save to keep");
                }}
              >
                Quiet owner preset
              </Button>
            )}{" "}
            <Button size="sm" onClick={test}>
              Send test
            </Button>{" "}
            <Button
              variant="primary"
              size="sm"
              onClick={save}
              disabled={saving || prefsLoading || prefsFailed}
            >
              {saving ? "Saving…" : "Save"}
            </Button>{" "}
          </div>{" "}
        </div>
        {/* Device push card. Waves Admin (the iOS staff app) registers its own
            iPhone notifications at sign-in; web push cannot run there. */}
        {isWavesAdminApp() ? (
          <div className="p-3 mb-4 bg-[var(--surface-hover)] border-hairline border-[color:var(--border-default)] rounded-md">
            <div className="text-14 font-medium text-ink-primary">
              Push notifications on this iPhone
            </div>
            <div className="text-14 text-ink-secondary mt-1">
              The Waves Admin app delivers them. To turn them off, open iPhone
              Settings, then Waves Admin, then Notifications.
            </div>
          </div>
        ) : (
        <div className="p-3 mb-4 bg-[var(--surface-hover)] border-hairline border-[color:var(--border-default)] rounded-md flex items-center justify-between gap-3 flex-wrap">
          {" "}
          <div>
            {" "}
            <div className="text-14 font-medium text-ink-primary">
              Push notifications on this device
            </div>{" "}
            <div className="text-14 text-ink-secondary mt-1">
              {pushOn
                ? "Active. You'll receive native OS notifications when this tab is closed."
                : "Not enabled. Click to allow notifications in your browser."}
            </div>{" "}
          </div>{" "}
          <Button
            variant={pushOn ? "ghost" : "primary"}
            size="sm"
            onClick={togglePush}
            disabled={busy}
            className="min-w-[96px]"
          >
            {busy ? "…" : pushOn ? "Disable" : "Enable"}
          </Button>{" "}
        </div>
        )}
        {/* Push / save error */}
        {pushError && (
          <div role="alert" className="p-3 mb-4 bg-alert-bg border-hairline border-alert-fg rounded-md flex items-start gap-2.5">
            {" "}
            <div className="flex-1 text-14 text-alert-fg leading-relaxed">
              {pushError}
            </div>{" "}
            <Button
              variant="ghost"
              onClick={() => setPushError("")}
              className="w-12 shrink-0 text-18"
              aria-label="Dismiss"
            >
              ×
            </Button>{" "}
          </div>
        )}

        {prefsLoading && <p role="status" className="mb-4 text-14 text-ink-secondary">Loading preferences…</p>}
        {prefsFailed && (
          <div role="alert" className="p-3 mb-4 bg-alert-bg border-hairline border-alert-fg rounded-md text-14 text-alert-fg">
            <p className="mb-2">Notification preferences couldn&apos;t be loaded. Try again before saving.</p>
            <Button size="sm" onClick={() => loadPreferences({ clearError: true })}>Try again</Button>
          </div>
        )}

        {/* Column headers */}
        <div className="hidden min-[440px]:grid grid-cols-[minmax(0,1fr)_48px_48px_48px] md:grid-cols-[1fr_60px_60px_60px] gap-2 md:gap-3 px-3 py-2 text-14 text-ink-secondary">
          {" "}
          <div>Event</div> <div className="text-center">Push</div>{" "}
          <div className="text-center">Bell</div>{" "}
          <div className="text-center">Sound</div>{" "}
        </div>
        {Object.entries(groups).map(([group, list]) => (
          <div key={group} className="mb-3">
            {" "}
            <div className="px-3 py-1.5 text-14 text-ink-secondary font-medium">
              {group}
            </div>{" "}
            <div className="bg-[var(--surface-primary)] border-hairline border-[color:var(--border-default)] rounded-md overflow-hidden">
              {list.map((p, i) => (
                <div
                  key={p.key}
                  className={cn(
                    "grid grid-cols-3 min-[440px]:grid-cols-[minmax(0,1fr)_48px_48px_48px] md:grid-cols-[1fr_60px_60px_60px] gap-2 md:gap-3 p-3 items-center min-h-[44px]",
                    i > 0 && "border-t border-[color:var(--border-default)]",
                  )}
                >
                  {" "}
                  <div className="col-span-3 min-[440px]:col-span-1 flex items-center gap-2">
                    {" "}
                    <span
                      className={cn(
                        "w-1.5 h-1.5 rounded-full flex-shrink-0",
                        PRIORITY_CLASS[p.priority] || "bg-zinc-400",
                      )}
                    />{" "}
                    <span className="text-14 text-ink-primary [overflow-wrap:anywhere]">
                      {p.label}
                    </span>{" "}
                  </div>{" "}
                  <div className="flex flex-col items-center gap-3 pb-1 min-[440px]:pb-0">
                    <span className="text-14 text-ink-secondary min-[440px]:hidden">Push</span>
                    <PreferenceSwitch name={`Push for ${p.label}`}
                      checked={!!p.push_enabled}
                      disabled={controlsDisabled}
                      onChange={(v) => updatePref(p.key, "push_enabled", v)}
                    />{" "}
                  </div>{" "}
                  <div className="flex flex-col items-center gap-3 pb-1 min-[440px]:pb-0">
                    <span className="text-14 text-ink-secondary min-[440px]:hidden">Bell</span>
                    <PreferenceSwitch name={`Bell for ${p.label}`}
                      checked={!!p.bell_enabled}
                      disabled={controlsDisabled}
                      onChange={(v) => updatePref(p.key, "bell_enabled", v)}
                    />{" "}
                  </div>{" "}
                  <div className="flex flex-col items-center gap-3 pb-1 min-[440px]:pb-0">
                    <span className="text-14 text-ink-secondary min-[440px]:hidden">Sound</span>
                    <PreferenceSwitch name={`Sound for ${p.label}`}
                      checked={!!p.sound_enabled}
                      disabled={controlsDisabled}
                      onChange={(v) => updatePref(p.key, "sound_enabled", v)}
                    />{" "}
                  </div>{" "}
                </div>
              ))}
            </div>{" "}
          </div>
        ))}

        {/* Bell categories — admin bell policy overrides */}
        {catPrefs.length > 0 && (
          <div className="mb-3">
            {" "}
            <div className="px-3 py-1.5 text-14 text-ink-secondary font-medium">
              Bell + push categories
            </div>{" "}
            <div className="px-3 pb-2 text-14 text-ink-secondary">
              These category overrides apply while the admin bell policy is
              active. Customer communication (texts, emails, calls, voicemails,
              new leads) and specific exceptions (such as failed payments and
              retired alerts like refunds) follow their own rules regardless of
              the category toggle here. For other categories below, any saved on
              choice permits eligible alerts on the shared admin bell (items
              routed to Claude&apos;s queue, such as the AI decision review
              list, still go there instead), and a saved off choice silences the
              category when no active administrator has saved it on. Each toggle
              controls that category&apos;s bell (and phone banner, for
              categories that send push notifications).
            </div>{" "}
            <div className="bg-[var(--surface-primary)] border-hairline border-[color:var(--border-default)] rounded-md overflow-hidden">
              {catPrefs.map((c, i) => (
                <div
                  key={c.key}
                  className={cn(
                    "flex items-center justify-between gap-3 p-3 min-h-[44px]",
                    i > 0 && "border-t border-[color:var(--border-default)]",
                  )}
                >
                  {" "}
                  <span className="text-14 text-ink-primary [overflow-wrap:anywhere]">
                    {bellCategoryLabel(c.category)}
                  </span>{" "}
                  <PreferenceSwitch name={`Bell for ${bellCategoryLabel(c.category)}`}
                    checked={!!c.bell_enabled}
                    disabled={controlsDisabled}
                    onChange={(v) => {
                      if (controlsDisabled) return;
                      setCatPrefs((cur) =>
                        cur.map((p) =>
                          p.key === c.key ? { ...p, bell_enabled: v } : p,
                        ),
                      );
                    }}
                  />{" "}
                </div>
              ))}
            </div>{" "}
          </div>
        )}

        {toast && (
          <div role="status" className="fixed bottom-[var(--admin-float-bottom,140px)] right-4 max-w-[calc(100vw-2rem)] px-4 py-2.5 bg-[var(--text-primary)] text-[color:var(--surface-primary)] rounded-md text-14 font-medium shadow-lg z-[300]">
            {toast}
          </div>
        )}
      </CardBody>{" "}
    </UiSurface>
  );
}
