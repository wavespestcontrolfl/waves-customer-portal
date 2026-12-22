// admin-ui-standard: v1
// client/src/pages/admin/CommunicationsTabsV2.jsx
// Monochrome V2 of the Templates and CSR Coach tabs used inside CommunicationsPageV2.
// Strict 1:1 with V1 on endpoints, state, and behavior — chrome only.
//
// Endpoints preserved:
//   GET  /admin/sms-templates
//   PUT  /admin/sms-templates/:id
//   GET  /admin/csr/overview?days=30
//   GET  /admin/csr/follow-up-tasks
//   PUT  /admin/csr/follow-up-tasks/:id
//   GET  /admin/csr/weekly-recommendation
//   GET  /admin/csr/leaderboard
//   GET  /admin/csr/lead-quality?days=30
//
// Dual exports: SmsTemplatesTabV2 (Templates tab) +
// CSRCoachTabV2 (CSR Coach tab). Both consumed by CommunicationsPageV2.
//
// Audit focus:
// - SmsTemplates PUT: editing a template that's referenced by an
//   active automation sequence — confirm the change applies to
//   future sends only (no retroactive rewrite of already-sent SMS
//   bodies in the log).
// - is_active toggle: turning off a template that an automation
//   relies on — does the automation gracefully skip, or does it
//   error? Either is OK; silent skip without operator notice is not.
// - Follow-up tasks PUT: marking a task complete is the operator's
//   primary action. Confirm optimistic UI rolls back on PUT failure
//   instead of leaving a lie in the queue.
// - CSR leaderboard PII: surfaces individual CSR call/SMS counts.
//   Should be operator-only (Waves + management); confirm no
//   tech-portal leak.
// - Weekly recommendation: AI-generated coaching summary. Cache it
//   so refresh doesn't re-run Claude; confirm there's a cache key
//   tied to the week boundary (not just a per-render call).
// - Lead-quality breakdown: at scale, /lead-quality?days=30 may
//   return many records. Confirm reasonable bounded response size.
import { useRowDialogs } from "../../hooks/useRowDialogs";
import { useState, useEffect, useRef } from "react";
import { SmsTemplateEditor } from "./SmsTemplateEditor";
import { SmsTemplateIssues, SmsTemplateList } from "./SmsTemplateList";
import { variantDraftId } from "./SmsTemplateVariants";
import { isTextUnsaved, useReportUnsavedSms, variantDraftFrom } from "./unsavedSmsEdits";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
  cn,
} from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const unknown = data?.unknown_placeholders?.length
        ? `: ${data.unknown_placeholders.map((key) => `{${key}}`).join(", ")}`
        : "";
      throw new Error(`${data?.error || `HTTP ${r.status}`}${unknown}`);
    }
    return data;
  });
}

function canDeleteSmsTemplate(template) {
  if (template?.can_delete !== undefined) return template.can_delete === true;
  return template?.category === "custom";
}

// ── SMS Templates Tab ───────────────────────────────────────────────

// Scrolls the list to a template's row once the list is back on screen.
// One pending scroll at a time, and none after the page has closed.
function useRowScroll() {
  const timer = useRef();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (key) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => document.getElementById(`sms-template-row-${key}`)?.scrollIntoView({ block: "center", behavior: "instant" }), 80);
  };
}

export function SmsTemplatesTabV2({ onUnsaved }) {
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  // Unsaved text by template id, so opening another template keeps it.
  const [drafts, setDrafts] = useState({});
  const setDraft = (id, body) => setDrafts((prev) => ({ ...prev, [id]: body }));
  const [saving, setSaving] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [saveErrors, setSaveErrors] = useState({});
  const setSaveError = (id, message) => setSaveErrors((prev) => ({ ...prev, [id]: message }));
  const [variantsByKey, setVariantsByKey] = useState({});
  const { ask, dialog } = useRowDialogs(templates.flatMap((t) => [t, ...(variantsByKey[t.template_key] || [])]));
  const [loadingVariants, setLoadingVariants] = useState(null);
  const [variantDrafts, setVariantDrafts] = useState({});
  const [variantEditing, setVariantEditing] = useState({});
  const [variantErrors, setVariantErrors] = useState({});
  const [variantSaving, setVariantSaving] = useState(null);
  const [templateIssues, setTemplateIssues] = useState([]);
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [issuesError, setIssuesError] = useState(false);
  const [issuesAttempt, setIssuesAttempt] = useState(0);
  const [togglingIds, setTogglingIds] = useState({});
  const [toggleError, setToggleError] = useState("");
  const [variantLoadErrors, setVariantLoadErrors] = useState({});
  const hashApplied = useRef(false);
  const showRow = useRowScroll();
  useReportUnsavedSms({ templates, drafts, variantsByKey, variantDrafts, variantEditing }, onUnsaved);

  useEffect(() => {
    adminFetch("/admin/sms-templates")
      .then((d) => {
        setTemplates(d.templates || []);
        setLoadError(false);
        setLoading(false);
      })
      .catch(() => {
        setLoadError(true);
        setLoading(false);
      });
  }, [loadAttempt]);

  useEffect(() => {
    adminFetch("/admin/sms-templates/issues?limit=10")
      .then((d) => {
        setTemplateIssues(d.issues || []);
        setIssuesError(false);
      })
      .catch(() => setIssuesError(true));
  }, [issuesAttempt]);

  useEffect(() => {
    if (hashApplied.current || !templates.length) return;
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    if (params.get("tab") !== "templates") return;
    const key = params.get("key");
    if (!key) return;
    const match = templates.find((t) => t.template_key === key);
    if (!match) return;
    hashApplied.current = true;
    jumpToTemplate(key);
  }, [templates]);

  const handleSave = async (id) => {
    const body = drafts[id];
    setSaving(id);
    setSaveError(id, "");
    try {
      await adminFetch(`/admin/sms-templates/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ body }),
      });
      setTemplates((prev) => prev.map((t) => (t.id === id ? { ...t, body } : t)));
      // Text typed while the save ran stays open.
      setDrafts((prev) => (prev[id] === body ? { ...prev, [id]: undefined } : prev));
    } catch (err) {
      setSaveError(id, err.message || "Save failed");
    }
    setSaving(null);
  };

  const loadVariants = async (templateKey) => {
    // After a failed load the cache holds at most the variants saved since
    // (Add Variant), never the full list: a retry fetches it.
    if (!templateKey || (variantsByKey[templateKey] && !variantLoadErrors[templateKey])) return;
    setLoadingVariants(templateKey);
    try {
      const data = await adminFetch(`/admin/sms-templates/${encodeURIComponent(templateKey)}/variants`);
      setVariantsByKey((prev) => ({
        ...prev,
        [templateKey]: data.variants || [],
      }));
      setVariantLoadErrors((prev) => ({ ...prev, [templateKey]: "" }));
    } catch (err) {
      setVariantLoadErrors((prev) => ({
        ...prev,
        [templateKey]: err.message || "Request failed",
      }));
    }
    setLoadingVariants(null);
  };

  const setVariantDraftField = (draftId, field, value) => {
    setVariantDrafts((prev) => ({
      ...prev,
      [draftId]: {
        ...prev[draftId],
        [field]: value,
      },
    }));
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
  };

  const startNewVariant = (templateKey) => {
    const draftId = variantDraftId(templateKey);
    setVariantDrafts((prev) => ({
      ...prev,
      [draftId]: variantDraftFrom(),
    }));
    setVariantEditing((prev) => ({ ...prev, [draftId]: true }));
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
  };

  const startEditVariant = (templateKey, variant) => {
    const draftId = variantDraftId(templateKey, variant.variant_key);
    setVariantDrafts((prev) => ({
      ...prev,
      [draftId]: variantDraftFrom(variant),
    }));
    setVariantEditing((prev) => ({ ...prev, [draftId]: true }));
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
  };

  const cancelVariantEdit = (draftId) => {
    setVariantEditing((prev) => ({ ...prev, [draftId]: false }));
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
  };

  const saveVariant = async (templateKey, variantKey = null) => {
    const draftId = variantDraftId(templateKey, variantKey);
    const draft = variantDrafts[draftId] || variantDraftFrom();
    const cleanVariantKey = String(draft.variantKey || "").trim();
    if (!variantKey && !cleanVariantKey) {
      setVariantErrors((prev) => ({ ...prev, [draftId]: "Variant key required" }));
      return;
    }
    if (!String(draft.body || "").trim()) {
      setVariantErrors((prev) => ({ ...prev, [draftId]: "Body required" }));
      return;
    }

    setVariantSaving(draftId);
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
    try {
      const payload = {
        variantKey: cleanVariantKey,
        name: draft.name || cleanVariantKey,
        body: draft.body,
        weight: Number(draft.weight || 0),
        status: draft.status || "active",
        isControl: !!draft.isControl,
      };
      const encodedTemplateKey = encodeURIComponent(templateKey);
      const data = await adminFetch(
        variantKey
          ? `/admin/sms-templates/${encodedTemplateKey}/variants/${encodeURIComponent(variantKey)}`
          : `/admin/sms-templates/${encodedTemplateKey}/variants`,
        {
          method: variantKey ? "PUT" : "POST",
          body: JSON.stringify(payload),
        },
      );
      const saved = data.variant;
      setVariantsByKey((prev) => {
        const current = prev[templateKey] || [];
        const next = current.some((v) => v.variant_key === saved.variant_key)
          ? current.map((v) => (v.variant_key === saved.variant_key ? saved : v))
          : [...current, saved];
        return { ...prev, [templateKey]: next };
      });
      setVariantEditing((prev) => ({ ...prev, [draftId]: false }));
      if (!variantKey) {
        setVariantDrafts((prev) => ({
          ...prev,
          [draftId]: variantDraftFrom(),
        }));
      }
    } catch (err) {
      setVariantErrors((prev) => ({ ...prev, [draftId]: err.message || "Variant save failed" }));
    }
    setVariantSaving(null);
  };

  const deleteVariant = async (templateKey, variant) => {
    const variantKey = variant.variant_key;
    if (!(await ask(variant, "Delete this SMS variant? This can't be undone.", { confirmLabel: "Delete variant" }))) return;
    const draftId = variantDraftId(templateKey, variantKey);
    setVariantSaving(draftId);
    setVariantErrors((prev) => ({ ...prev, [draftId]: "" }));
    try {
      await adminFetch(
        `/admin/sms-templates/${encodeURIComponent(templateKey)}/variants/${encodeURIComponent(variantKey)}`,
        {
          method: "DELETE",
        },
      );
      setVariantsByKey((prev) => ({
        ...prev,
        [templateKey]: (prev[templateKey] || []).filter((v) => v.variant_key !== variantKey),
      }));
    } catch (err) {
      setVariantErrors((prev) => ({ ...prev, [draftId]: err.message || "Variant delete failed" }));
    }
    setVariantSaving(null);
  };

  const variantState = {
    byKey: variantsByKey, loadErrors: variantLoadErrors, loadingKey: loadingVariants,
    drafts: variantDrafts, editing: variantEditing, errors: variantErrors, saving: variantSaving,
  };
  const variantActions = {
    load: loadVariants, setField: setVariantDraftField, add: startNewVariant, edit: startEditVariant,
    cancel: cancelVariantEdit, save: saveVariant, remove: deleteVariant,
  };

  const handleDelete = async (template) => {
    const { id, name } = template;
    if (!(await ask(template, "Delete this SMS template? This can't be undone.", { confirmLabel: "Delete template" }))) return;
    setDeleting(id);
    setToggleError("");
    try {
      await adminFetch(`/admin/sms-templates/${encodeURIComponent(id)}`, { method: "DELETE" });
      setTemplates((prev) => prev.filter((t) => t.id !== id));
    } catch (err) {
      setToggleError(`Could not delete ${name}: ${err.message || "Request failed"}`);
    }
    setDeleting(null);
  };

  const toggleActive = async (t) => {
    if (togglingIds[t.id]) return;
    setTogglingIds((prev) => ({ ...prev, [t.id]: true }));
    setToggleError("");
    try {
      await adminFetch(`/admin/sms-templates/${encodeURIComponent(t.id)}`, {
        method: "PUT",
        body: JSON.stringify({ is_active: !t.is_active }),
      });
      setTemplates((prev) =>
        prev.map((x) => (x.id === t.id ? { ...x, is_active: !t.is_active } : x)),
      );
    } catch (err) {
      setToggleError(`Could not update ${t.name}: ${err.message || "Request failed"}`);
    } finally {
      setTogglingIds((prev) => ({ ...prev, [t.id]: false }));
    }
  };

  const retryTemplates = () => {
    setLoading(!templates.length);
    setLoadAttempt((n) => n + 1);
  };

  const openTemplate = (template) => {
    setSelectedId(template.id);
    loadVariants(template.template_key);
  };
  const jumpToTemplate = (templateKey) => {
    const match = templates.find((t) => t.template_key === templateKey);
    if (!match) return;
    setSearch("");
    openTemplate(match);
    showRow(templateKey);
  };
  const selected = templates.find((t) => t.id === selectedId);
  const backToList = () => {
    setSelectedId(null);
    showRow(selected.template_key);
  };

  if (loading)
    return (
      <div className="p-10 text-center text-ink-tertiary text-14">
        Loading templates…
      </div>
    );

  if (loadError && !templates.length)
    return (
      <ActionFeedback error onRetry={retryTemplates}>
        SMS templates could not load.
      </ActionFeedback>
    );

  return (
    <div className="flex flex-col gap-4">
      {dialog}
      {loadError ? (
        <ActionFeedback error onRetry={retryTemplates}>
          SMS templates could not refresh. Showing the last loaded list.
        </ActionFeedback>
      ) : null}
      {toggleError ? <ActionFeedback error>{toggleError}</ActionFeedback> : null}
      {issuesError ? (
        <ActionFeedback error onRetry={() => setIssuesAttempt((n) => n + 1)}>
          Recent template issues are unavailable.
        </ActionFeedback>
      ) : null}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(280px,2fr)_minmax(0,3fr)]">
        {/* A phone or tablet shows the list or the open template; a desktop shows both. */}
        <div className={cn("flex min-w-0 flex-col gap-4", selected && "max-lg:hidden")}>
          {templateIssues.length ? (
            <SmsTemplateIssues issues={templateIssues} onOpen={jumpToTemplate} onRefresh={() => setIssuesAttempt((n) => n + 1)} />
          ) : null}
          <SmsTemplateList
            templates={templates}
            search={search}
            onSearch={setSearch}
            selectedId={selectedId}
            isUnsaved={(t) => isTextUnsaved(t, drafts)}
            togglingIds={togglingIds}
            onSelect={openTemplate}
            onToggle={toggleActive}
          />
        </div>
        {selected ? (
          <div className="flex min-w-0 flex-col items-start gap-2 lg:sticky lg:top-40 lg:max-h-[calc(100vh-11rem)] lg:overflow-y-auto [&>*]:w-full">
            {/* Below desktop width, focus brings the top of the opened template into view. */}
            <Button autoFocus variant="ghost" className="!w-auto scroll-mt-20 md:scroll-mt-40 lg:!hidden" onClick={backToList}>Back to text templates</Button>
            <SmsTemplateEditor
              template={selected}
              draft={drafts[selected.id]}
              error={saveErrors[selected.id]}
              saving={Boolean(saving)}
              deleting={deleting === selected.id}
              onDraft={(body) => {
                setDraft(selected.id, body);
                setSaveError(selected.id, "");
              }}
              onSave={() => handleSave(selected.id)}
              onDelete={canDeleteSmsTemplate(selected) ? () => handleDelete(selected) : undefined}
              variants={{ state: variantState, actions: variantActions }}
            />
          </div>
        ) : (
          <div className="text-14 text-ink-secondary max-lg:hidden">Choose a template to read or change its text.</div>
        )}
      </div>
    </div>
  );
}

// ── CSR Coach Tab ───────────────────────────────────────────────────

const COACH_SECTIONS = ["overview", "tasks", "weeklyRec", "leaderboard", "leadQuality"];
const OPEN_TASK_STATUSES = ["pending", "in_progress"];

// The last 7 days' new-customer calls and how they ended (server/services/csr/weekly-call-outcomes.js): seven ET dates
// ending now, not a calendar week (the Friday tip reports the seven completed days instead).
function WeeklyCallOutcomes({ overview }) {
  const outcomes = overview?.weeklyCallOutcomes;
  if (!outcomes?.text) return null;
  return (
    <div className="text-13 text-ink-secondary mb-3">
      <span className="font-medium text-ink-primary">Last 7 days: </span>
      {outcomes.text}
    </div>
  );
}

export function CSRCoachTabV2() {
  const [overview, setOverview] = useState(null);
  const [tasks, setTasks] = useState(null);
  const [weeklyRec, setWeeklyRec] = useState(null);
  const [leaderboard, setLeaderboard] = useState(null);
  const [leadQuality, setLeadQuality] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sectionErrors, setSectionErrors] = useState({});
  const [reload, setReload] = useState({ n: 0, keys: null });
  const [busyTasks, setBusyTasks] = useState({});
  const [taskError, setTaskError] = useState("");
  const [showAllTasks, setShowAllTasks] = useState(false);

  useEffect(() => {
    // First run loads every section; a retry reloads only the failed ones.
    const wants = (key) => !reload.keys || reload.keys.includes(key);
    const setters = {
      overview: setOverview,
      tasks: setTasks,
      weeklyRec: setWeeklyRec,
      leaderboard: setLeaderboard,
      leadQuality: setLeadQuality,
    };
    Promise.allSettled([
      wants("overview") && adminFetch("/admin/csr/overview?days=30"),
      wants("tasks") && adminFetch("/admin/csr/follow-up-tasks"),
      wants("weeklyRec") && adminFetch("/admin/csr/weekly-recommendation"),
      wants("leaderboard") && adminFetch("/admin/csr/leaderboard"),
      wants("leadQuality") && adminFetch("/admin/csr/lead-quality?days=30"),
    ]).then((results) => {
      const errors = {};
      COACH_SECTIONS.forEach((key, i) => {
        if (!wants(key)) return;
        errors[key] = results[i].status === "rejected";
        if (!errors[key]) setters[key](results[i].value);
      });
      setSectionErrors((prev) => ({ ...prev, ...errors }));
      setLoading(false);
    });
  }, [reload]);

  const retryFailedSections = () =>
    setReload((r) => ({ n: r.n + 1, keys: COACH_SECTIONS.filter((k) => sectionErrors[k]) }));

  const handleTaskUpdate = async (taskId, status) => {
    setBusyTasks((prev) => ({ ...prev, [taskId]: true }));
    setTaskError("");
    try {
      const { task } = await adminFetch(`/admin/csr/follow-up-tasks/${taskId}`, {
        method: "PUT",
        body: JSON.stringify({ status }),
      });
      // Show the saved task right away; the server list below replaces it.
      setTasks((prev) => ({
        ...prev,
        tasks: (prev.tasks || [])
          .map((t) => (t.id === taskId ? { ...t, ...task } : t))
          .filter((t) => OPEN_TASK_STATUSES.includes(t.status)),
      }));
      try {
        setTasks(await adminFetch("/admin/csr/follow-up-tasks"));
        setSectionErrors((prev) => ({ ...prev, tasks: false }));
      } catch {
        // The counts stay the server's last answer; the notice says so.
        setSectionErrors((prev) => ({ ...prev, tasks: true }));
      }
    } catch (err) {
      setTaskError(`Could not update the task: ${err.message || "Request failed"}`);
    }
    setBusyTasks((prev) => ({ ...prev, [taskId]: false }));
  };

  const sectionNotice = (key, label) =>
    sectionErrors[key] ? (
      <Card>
        <CardBody>
          <ActionFeedback error onRetry={retryFailedSections}>
            {label} could not load.
          </ActionFeedback>
        </CardBody>
      </Card>
    ) : null;

  if (loading)
    return (
      <div className="p-10 text-center text-ink-tertiary text-13">
        Loading CSR Coach…
      </div>
    );

  const csrs = overview?.csrStats || [];
  const rateAlert = (r) => r < 40;
  const scoreAlert = (s) => s < 9;

  return (
    <div className="flex flex-col gap-4">
      {/* Team Overview */}
      {sectionNotice("overview", "Team overview")}
      {overview || !sectionErrors.overview ? (
        <Card>
          {" "}
          <CardBody>
            {" "}
            <div className="text-13 font-medium text-ink-primary mb-3">
              Team Overview (Last 30 Days)
            </div>{" "}
            <WeeklyCallOutcomes overview={overview} />
            <div className="overflow-x-auto">
              {" "}
              <Table>
                {" "}
                <THead>
                  {" "}
                  <TR>
                    {" "}
                    <TH>CSR</TH> <TH className="text-right">Calls</TH>{" "}
                    <TH className="text-right">1st-Call Book %</TH>{" "}
                    <TH className="text-right">Avg Score</TH>{" "}
                    <TH className="text-right">Follow-Up %</TH>{" "}
                  </TR>{" "}
                </THead>{" "}
                <TBody>
                  {csrs.map((c) => (
                    <TR key={c.name}>
                      {" "}
                      <TD>{c.name}</TD>{" "}
                      <TD className="text-right font-mono u-nums">{c.calls}</TD>{" "}
                      <TD
                        className={cn(
                          "text-right font-mono u-nums",
                          rateAlert(c.firstCallBookingRate) && "text-alert-fg",
                        )}
                      >
                        {c.firstCallBookingRate}%
                      </TD>{" "}
                      <TD
                        className={cn(
                          "text-right font-mono u-nums",
                          scoreAlert(c.avgScore) && "text-alert-fg",
                        )}
                      >
                        {c.avgScore}/16
                      </TD>{" "}
                      <TD
                        className={cn(
                          "text-right font-mono u-nums",
                          rateAlert(c.followUpRate) && "text-alert-fg",
                        )}
                      >
                        {c.followUpRate}%
                      </TD>{" "}
                    </TR>
                  ))}
                  {overview?.teamTotals && (
                    <TR className="border-t-2 border-zinc-300">
                      {" "}
                      <TD className="font-medium">Team</TD>{" "}
                      <TD className="text-right font-mono u-nums font-medium">
                        {overview.teamTotals.calls}
                      </TD>{" "}
                      <TD className="text-right font-mono u-nums font-medium">
                        {overview.teamTotals.bookingRate}%
                      </TD>{" "}
                      <TD className="text-right font-mono u-nums font-medium">
                        {overview.teamTotals.avgScore}/16
                      </TD>{" "}
                      <TD className="text-right text-ink-tertiary">—</TD>{" "}
                    </TR>
                  )}
                </TBody>{" "}
              </Table>{" "}
            </div>{" "}
          </CardBody>{" "}
        </Card>
      ) : null}
      {/* Weekly Team Focus */}
      {sectionNotice("weeklyRec", "This week's team focus")}
      {weeklyRec?.recommendation && (
        <Card>
          {" "}
          <CardBody>
            {" "}
            <div className="text-13 font-medium text-ink-primary mb-2">
              This week's team focus
            </div>{" "}
            <div className="p-3 bg-zinc-50 rounded-md mb-3 border-l-[3px] border-l-zinc-900">
              {" "}
              <div className="text-13 text-ink-primary leading-relaxed mb-1.5">
                {weeklyRec.recommendation}
              </div>
              {weeklyRec.dataPoint && (
                <div className="text-12 text-ink-tertiary mb-0.5">
                  {weeklyRec.dataPoint}
                </div>
              )}
              {weeklyRec.estimatedImpact && (
                <div className="text-12 text-ink-secondary">
                  {weeklyRec.estimatedImpact}
                </div>
              )}
            </div>{" "}
            <Button
              variant="primary"
              size="sm"
              onClick={() =>
                navigator.clipboard?.writeText(weeklyRec.recommendation)
              }
            >
              Copy to Group Chat
            </Button>{" "}
          </CardBody>{" "}
        </Card>
      )}

      {/* Lead Quality */}
      {sectionNotice("leadQuality", "Lead quality")}
      {leadQuality && (
        <Card>
          {" "}
          <CardBody>
            {" "}
            <div className="text-13 font-medium text-ink-primary mb-1">
              Lead quality vs CSR performance
            </div>{" "}
            <div className="text-12 text-ink-tertiary mb-3">
              Lost calls breakdown (last 30 days):
            </div>
            {(leadQuality.lossReasons || []).map((r, i) => {
              const reasonLabels = {
                bad_lead: "Bad leads (CSR couldn't save)",
                csr_missed_script: "CSR missed script",
                pricing: "Price objection unhandled",
                no_availability: "No availability",
                customer_shopping: "Customer shopping",
                after_hours: "After hours",
                no_answer: "No answer",
              };
              const isCsr =
                r.reason === "csr_missed_script" || r.reason === "pricing";
              return (
                <div key={i} className="flex items-center gap-3 mb-1.5">
                  {" "}
                  <div className="flex-1 h-4 bg-zinc-100 rounded-xs overflow-hidden">
                    {" "}
                    <div
                      className={cn(
                        "h-full rounded-xs",
                        isCsr ? "bg-zinc-900" : "bg-zinc-400",
                      )}
                      style={{
                        width: `${r.pct}%`,
                        minWidth: r.pct > 0 ? 4 : 0,
                      }}
                    />{" "}
                  </div>{" "}
                  <span
                    className={cn(
                      "text-12 w-[250px] text-right",
                      isCsr ? "text-alert-fg" : "text-ink-secondary",
                    )}
                  >
                    {reasonLabels[r.reason] || r.reason}
                  </span>{" "}
                  <span className="text-12 font-mono u-nums text-ink-tertiary w-9 text-right">
                    {r.pct}%
                  </span>{" "}
                </div>
              );
            })}
            {overview?.fixableLossCount > 0 && (
              <div className="mt-3 p-3 bg-alert-bg rounded-md border-l-[3px] border-l-alert-fg">
                {" "}
                <span className="text-13 text-alert-fg font-medium">
                  {overview.fixableLossCount} fixable CSR errors = ~$
                  {overview.fixableRevenue?.toLocaleString()}/mo in lost
                  bookings
                </span>{" "}
              </div>
            )}
          </CardBody>{" "}
        </Card>
      )}

      {/* Follow-Up Tasks */}
      <Card>
        {" "}
        <CardBody>
          {" "}
          <div className="flex items-center justify-between mb-3 gap-3 flex-wrap">
            {" "}
            <div className="text-13 font-medium text-ink-primary">
              Follow-up tasks
            </div>{" "}
            {tasks ? (
              <div className="text-12 text-ink-tertiary">
                Pending:{" "}
                <span className="font-mono u-nums text-ink-secondary">
                  {tasks.pending}
                </span>{" "}
                <span className="mx-2">·</span>Overdue:{" "}
                <span
                  className={cn(
                    "font-mono u-nums",
                    tasks.overdue > 0 ? "text-alert-fg" : "text-ink-tertiary",
                  )}
                >
                  {tasks.overdue}
                </span>{" "}
              </div>
            ) : null}
          </div>
          {sectionErrors.tasks ? (
            <ActionFeedback error onRetry={retryFailedSections} className="mb-3">
              {tasks
                ? "The task list could not refresh. The pending and overdue counts may be out of date."
                : "Follow-up tasks could not load."}
            </ActionFeedback>
          ) : null}
          {taskError ? (
            <ActionFeedback error className="mb-3">
              {taskError}
            </ActionFeedback>
          ) : null}
          {!tasks ? null : (tasks.tasks || []).length === 0 ? (
            <div className="p-5 text-center text-ink-tertiary text-13">
              No pending follow-up tasks
            </div>
          ) : (
            (tasks.tasks || []).slice(0, showAllTasks ? undefined : 10).map((t) => {
              const isOverdue =
                t.status === "pending" && new Date(t.deadline) < new Date();
              return (
                <div
                  key={t.id}
                  className={cn(
                    "p-3 bg-zinc-50 rounded-md mb-2 border-l-[3px]",
                    isOverdue ? "border-l-alert-fg" : "border-l-zinc-400",
                  )}
                >
                  {" "}
                  <div className="flex justify-between items-start mb-1 gap-2 flex-wrap">
                    {" "}
                    <div
                      className={cn(
                        "text-13 font-medium",
                        isOverdue ? "text-alert-fg" : "text-ink-primary",
                      )}
                    >
                      {isOverdue ? "OVERDUE" : "DUE"}: {t.assigned_to} —{" "}
                      {t.task_type?.replace(/_/g, " ")}
                      {t.first_name && ` ${t.first_name} ${t.last_name || ""}`}
                    </div>{" "}
                    <span className="text-11 text-ink-tertiary font-mono u-nums">
                      {new Date(t.deadline).toLocaleString([], {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </span>{" "}
                  </div>{" "}
                  <div className="text-12 text-ink-secondary mb-2 leading-relaxed">
                    {t.recommended_action}
                  </div>{" "}
                  <div className="flex gap-1.5">
                    {" "}
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busyTasks[t.id]}
                      onClick={() => handleTaskUpdate(t.id, "completed")}
                    >
                      Mark Done
                    </Button>{" "}
                  </div>{" "}
                </div>
              );
            })
          )}
          {!showAllTasks && (tasks?.tasks || []).length > 10 && (
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-14 text-ink-secondary">
                Showing 10 of {tasks.tasks.length}
              </span>
              <Button
                variant="primary"
                size="sm"
                onClick={() => setShowAllTasks(true)}
              >
                Show all
              </Button>
            </div>
          )}
        </CardBody>{" "}
      </Card>
      {/* Bonus Leaderboard */}
      {sectionNotice("leaderboard", "The bonus leaderboard")}
      {leaderboard && (
        <Card>
          {" "}
          <CardBody>
            {" "}
            <div className="text-13 font-medium text-ink-primary mb-0.5">
              Bonus leaderboard
            </div>{" "}
            <div className="text-12 text-ink-tertiary mb-3">
              Period: {leaderboard.periodLabel}
            </div>
            {(leaderboard.categories || []).map((cat, i) => (
              <div
                key={i}
                className="flex items-center gap-3 p-3 bg-zinc-50 rounded-md mb-1.5"
              >
                {" "}
                <div className="flex-1">
                  {" "}
                  <div className="text-13 text-ink-primary font-medium">
                    {cat.category}: {cat.winner || "TBD"}
                  </div>{" "}
                  <div className="text-12 text-ink-secondary">
                    {cat.value}
                  </div>{" "}
                </div>{" "}
                <div className="text-14 font-medium font-mono u-nums text-ink-primary">
                  ${cat.bonus}
                </div>{" "}
              </div>
            ))}
          </CardBody>{" "}
        </Card>
      )}
    </div>
  );
}
