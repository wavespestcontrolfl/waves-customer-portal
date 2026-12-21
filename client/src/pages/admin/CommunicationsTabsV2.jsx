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
import { Trash2 } from "lucide-react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Input,
  Select,
  Switch,
  Textarea,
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

function variantDraftFrom(variant = {}) {
  return {
    variantKey: variant.variant_key || "",
    name: variant.name || variant.variant_key || "",
    body: variant.body || "",
    weight: variant.weight ?? 1,
    status: variant.status || "active",
    isControl: !!variant.is_control,
  };
}

function variantDraftId(templateKey, variantKey) {
  return `${templateKey}:${variantKey || "__new__"}`;
}

function issueMetadata(issue = {}) {
  const value = issue.metadata || {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function issueTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// ── SMS Templates Tab ───────────────────────────────────────────────

export function SmsTemplatesTabV2() {
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  // Open editors by template id, so opening a second one keeps the first one's text.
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
  const [filter, setFilter] = useState("all");
  const [highlightKey, setHighlightKey] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [issuesError, setIssuesError] = useState(false);
  const [issuesAttempt, setIssuesAttempt] = useState(0);
  const [togglingIds, setTogglingIds] = useState({});
  const [toggleError, setToggleError] = useState("");
  const [variantLoadErrors, setVariantLoadErrors] = useState({});
  const hashApplied = useRef(false);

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
    setFilter("all");
    setHighlightKey(key);
    window.setTimeout(() => {
      document.getElementById(`sms-template-row-${key}`)?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
    }, 80);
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
      setTogglingIds((prev) => {
        const next = { ...prev };
        delete next[t.id];
        return next;
      });
    }
  };

  const retryTemplates = () => {
    setLoading(!templates.length);
    setLoadAttempt((n) => n + 1);
  };

  const jumpToTemplate = (templateKey) => {
    if (!templateKey) return;
    setFilter("all");
    setHighlightKey(templateKey);
    window.setTimeout(() => {
      document.getElementById(`sms-template-row-${templateKey}`)?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
    }, 80);
  };

  const categories = [...new Set(templates.map((t) => t.category))];
  const filtered =
    filter === "all"
      ? templates
      : templates.filter((t) => t.category === filter);

  if (loading)
    return (
      <div className="p-10 text-center text-ink-tertiary text-13">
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
      <div className="flex items-center justify-between gap-3 flex-wrap">
        {" "}
        <div className="text-13 text-ink-secondary">
          {" "}
          <span className="font-mono u-nums text-ink-primary">
            {filtered.length}
          </span>
          SMS Templates
        </div>{" "}
        <div className="flex gap-1.5 flex-wrap">
          {" "}
          <button
            type="button"
            onClick={() => setFilter("all")}
            aria-pressed={filter === "all"}
            className="ui-btn-secondary min-h-[44px] md:min-h-0 md:h-7 px-3 py-2 md:py-0 inline-flex items-center rounded-xs text-14 normal-case tracking-normal border-hairline transition-colors"
          >
            All
          </button>
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setFilter(c)}
              aria-pressed={filter === c}
              className="ui-btn-secondary min-h-[44px] md:min-h-0 md:h-7 px-3 py-2 md:py-0 inline-flex items-center rounded-xs text-14 normal-case tracking-normal border-hairline transition-colors capitalize"
            >
              {c}
            </button>
          ))}
        </div>{" "}
      </div>{" "}
      {issuesError ? (
        <ActionFeedback error onRetry={() => setIssuesAttempt((n) => n + 1)}>
          Recent template issues are unavailable.
        </ActionFeedback>
      ) : null}
      {templateIssues.length ? (
        <Card>
          <CardBody>
            <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
              <div className="text-13 font-medium text-ink-primary">
                Recent template issues
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => adminFetch("/admin/sms-templates/issues?limit=10")
                  .then((d) => {
                    setTemplateIssues(d.issues || []);
                    setIssuesError(false);
                  })
                  .catch(() => setIssuesError(true))}
              >
                Refresh
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {templateIssues.map((issue) => {
                const meta = issueMetadata(issue);
                return (
                  <button
                    key={issue.id || `${meta.template_key}-${issue.created_at}`}
                    type="button"
                    onClick={() => jumpToTemplate(meta.template_key)}
                    className="w-full text-left rounded-xs border-hairline border-zinc-200 bg-zinc-50 hover:bg-zinc-100 transition-colors p-2"
                  >
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <span className="text-12 font-mono text-ink-primary">
                        {meta.template_key || "unknown_template"}
                      </span>
                      <span className="text-11 text-ink-tertiary">
                        {issueTime(issue.created_at)}
                      </span>
                    </div>
                    <div className="mt-1 text-12 text-ink-secondary">
                      {meta.event_type || "render_issue"}: {meta.reason || "Template could not render"}
                    </div>
                    {(meta.workflow || meta.entity_id) ? (
                      <div className="mt-1 text-11 text-ink-tertiary">
                        {[meta.workflow, meta.entity_type, meta.entity_id].filter(Boolean).join(" · ")}
                      </div>
                    ) : null}
                    {meta.unresolved_placeholders?.length ? (
                      <div className="mt-1 text-11 text-alert-fg">
                        {meta.unresolved_placeholders.map((key) => `{${key}}`).join(", ")}
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </CardBody>
        </Card>
      ) : null}
      <div className="flex flex-col gap-2">
        {filtered.map((t) => (
          <Card
            key={t.id}
            id={`sms-template-row-${t.template_key}`}
            className={cn(
              "transition-shadow",
              highlightKey === t.template_key && "ring-2 ring-zinc-900 ring-offset-2",
            )}
          >
            {" "}
            <CardBody>
              {" "}
              <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
                {" "}
                <div className="flex items-center gap-2 flex-wrap">
                  {" "}
                  <span className="text-13 font-medium text-ink-primary">
                    {t.name}
                  </span>{" "}
                  <Badge tone="neutral" className="capitalize">
                    {t.category}
                  </Badge>
                  {t.is_internal && <Badge tone="neutral">Internal</Badge>}
                </div>{" "}
                <div className="flex items-center gap-2">
                  {" "}
                  <Switch
                    aria-label={`${t.is_active ? 'Disable' : 'Enable'} ${t.name}`}
                    checked={t.is_active}
                    disabled={!!togglingIds[t.id]}
                    onChange={() => toggleActive(t)}
                  />
                  {drafts[t.id] !== undefined ? (
                    <>
                      {" "}
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => handleSave(t.id)}
                        disabled={Boolean(saving)}
                      >
                        {saving === t.id ? "…" : "Save"}
                      </Button>{" "}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setDraft(t.id, undefined)}
                      >
                        Cancel
                      </Button>{" "}
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setDraft(t.id, t.body);
                        setSaveError(t.id, "");
                        loadVariants(t.template_key);
                      }}
                    >
                      Edit
                    </Button>
                  )}
                  {canDeleteSmsTemplate(t) ? (
                    <Button
                      variant="ghost" size="sm" className="px-2"
                      aria-label={`Delete ${t.name}`}
                      onClick={() => handleDelete(t)}
                      disabled={deleting === t.id}
                    >
                      <Trash2 size={14} />
                    </Button>
                  ) : null}
                </div>{" "}
              </div>
              {drafts[t.id] !== undefined ? (
                <div className="flex flex-col gap-2">
                  <Textarea
                    aria-label={`${t.name} text`}
                    value={drafts[t.id]}
                    onChange={(e) => {
                      setDraft(t.id, e.target.value);
                      setSaveError(t.id, "");
                    }}
                    rows={4}
                  />
                  {saveErrors[t.id] ? (
                    <div className="text-12 text-alert-fg">{saveErrors[t.id]}</div>
                  ) : null}
                  <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
                    <div className="flex items-center justify-between gap-3 mb-2">
                      <div className="text-11 uppercase tracking-label text-ink-tertiary">
                        Variants
                      </div>
                      <div className="flex items-center gap-2">
                        {loadingVariants === t.template_key ? (
                          <div className="text-11 text-ink-tertiary">Loading...</div>
                        ) : null}
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => startNewVariant(t.template_key)}
                        >
                          Add Variant
                        </Button>
                      </div>
                    </div>
                    {variantEditing[variantDraftId(t.template_key)] ? (
                      <fieldset disabled={Boolean(variantSaving)} className="m-0 mb-2 min-w-0 rounded-xs border-hairline border-zinc-200 bg-white p-2">
                        <div className="grid gap-2 md:grid-cols-4">
                          <Input
                            value={variantDrafts[variantDraftId(t.template_key)]?.variantKey || ""}
                            onChange={(e) => setVariantDraftField(variantDraftId(t.template_key), "variantKey", e.target.value)}
                            placeholder="variant_key"
                          />
                          <Input
                            value={variantDrafts[variantDraftId(t.template_key)]?.name || ""}
                            onChange={(e) => setVariantDraftField(variantDraftId(t.template_key), "name", e.target.value)}
                            placeholder="Name"
                          />
                          <Input
                            type="number"
                            min="0"
                            step="0.1"
                            value={variantDrafts[variantDraftId(t.template_key)]?.weight}
                            onChange={(e) => setVariantDraftField(variantDraftId(t.template_key), "weight", e.target.value)}
                          />
                          <Select
                            value={variantDrafts[variantDraftId(t.template_key)]?.status || "active"}
                            onChange={(e) => setVariantDraftField(variantDraftId(t.template_key), "status", e.target.value)}
                          >
                            <option value="active">Active</option>
                            <option value="draft">Draft</option>
                            <option value="paused">Paused</option>
                          </Select>
                        </div>
                        <Textarea
                          className="mt-2"
                          value={variantDrafts[variantDraftId(t.template_key)]?.body || ""}
                          onChange={(e) => setVariantDraftField(variantDraftId(t.template_key), "body", e.target.value)}
                          rows={3}
                          placeholder="Variant body"
                        />
                        <div className="mt-2 flex items-center justify-between gap-3 flex-wrap">
                          <label className="flex items-center gap-2 text-12 text-ink-secondary">
                            <Switch
                              checked={!!variantDrafts[variantDraftId(t.template_key)]?.isControl}
                              onChange={() => setVariantDraftField(
                                variantDraftId(t.template_key),
                                "isControl",
                                !variantDrafts[variantDraftId(t.template_key)]?.isControl,
                              )}
                            />
                            Control
                          </label>
                          <div className="flex items-center gap-2">
                            {variantErrors[variantDraftId(t.template_key)] ? (
                              <div className="text-12 text-alert-fg">
                                {variantErrors[variantDraftId(t.template_key)]}
                              </div>
                            ) : null}
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={() => saveVariant(t.template_key)}
                            >
                              Save Variant
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => cancelVariantEdit(variantDraftId(t.template_key))}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      </fieldset>
                    ) : null}
                    {variantLoadErrors[t.template_key] ? (
                      <ActionFeedback error onRetry={() => loadVariants(t.template_key)}>
                        Variants could not load: {variantLoadErrors[t.template_key]}
                      </ActionFeedback>
                    ) : (variantsByKey[t.template_key] || []).length ? (
                      <div className="flex flex-col gap-2">
                        {variantsByKey[t.template_key].map((variant) => (
                          <div
                            key={variant.id || variant.variant_key}
                            className="flex flex-wrap items-start justify-between gap-3 rounded-xs border-hairline border-zinc-200 bg-white p-2"
                          >
                            {variantEditing[variantDraftId(t.template_key, variant.variant_key)] ? (
                              <fieldset disabled={Boolean(variantSaving)} className="m-0 min-w-0 flex-1 border-0 p-0">
                                <div className="grid gap-2 md:grid-cols-4">
                                  <Input
                                    value={variant.variant_key}
                                    disabled
                                  />
                                  <Input
                                    value={variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.name || ""}
                                    onChange={(e) => setVariantDraftField(variantDraftId(t.template_key, variant.variant_key), "name", e.target.value)}
                                    placeholder="Name"
                                  />
                                  <Input
                                    type="number"
                                    min="0"
                                    step="0.1"
                                    value={variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.weight}
                                    onChange={(e) => setVariantDraftField(variantDraftId(t.template_key, variant.variant_key), "weight", e.target.value)}
                                  />
                                  <Select
                                    value={variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.status || "active"}
                                    onChange={(e) => setVariantDraftField(variantDraftId(t.template_key, variant.variant_key), "status", e.target.value)}
                                  >
                                    <option value="active">Active</option>
                                    <option value="draft">Draft</option>
                                    <option value="paused">Paused</option>
                                  </Select>
                                </div>
                                <Textarea
                                  className="mt-2"
                                  value={variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.body || ""}
                                  onChange={(e) => setVariantDraftField(variantDraftId(t.template_key, variant.variant_key), "body", e.target.value)}
                                  rows={3}
                                />
                                <div className="mt-2 flex items-center justify-between gap-3 flex-wrap">
                                  <label className="flex items-center gap-2 text-12 text-ink-secondary">
                                    <Switch
                                      checked={!!variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.isControl}
                                      onChange={() => setVariantDraftField(
                                        variantDraftId(t.template_key, variant.variant_key),
                                        "isControl",
                                        !variantDrafts[variantDraftId(t.template_key, variant.variant_key)]?.isControl,
                                      )}
                                    />
                                    Control
                                  </label>
                                  <div className="flex items-center gap-2">
                                    <Button
                                      variant="primary"
                                      size="sm"
                                      onClick={() => saveVariant(t.template_key, variant.variant_key)}
                                    >
                                      Save Variant
                                    </Button>
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => cancelVariantEdit(variantDraftId(t.template_key, variant.variant_key))}
                                    >
                                      Cancel
                                    </Button>
                                  </div>
                                </div>
                              </fieldset>
                            ) : (
                              <>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-12 font-medium text-ink-primary">
                                      {variant.name || variant.variant_key}
                                    </span>
                                    <Badge tone={variant.status === "active" ? "strong" : "neutral"}>
                                      {variant.status || "draft"}
                                    </Badge>
                                    {variant.is_control ? <Badge tone="neutral">Control</Badge> : null}
                                  </div>
                                  <div className="mt-1 text-12 text-ink-secondary whitespace-pre-wrap">
                                    {variant.body}
                                  </div>
                                </div>
                                <div className="shrink-0 flex items-center gap-2">
                                  <div className="text-11 font-mono u-nums text-ink-tertiary">
                                    w{variant.weight ?? 1}
                                  </div>
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => startEditVariant(t.template_key, variant)}
                                  >
                                    Edit
                                  </Button>
                                  <Button
                                    variant="ghost" size="sm" className="px-2"
                                    aria-label={`Delete ${variant.name || variant.variant_key}`}
                                    onClick={() => deleteVariant(t.template_key, variant)}
                                    disabled={Boolean(variantSaving)}
                                  >
                                    <Trash2 size={14} />
                                  </Button>
                                </div>
                              </>
                            )}
                            {variantErrors[variantDraftId(t.template_key, variant.variant_key)] ? (
                              <div role="alert" className="w-full text-12 text-alert-fg">
                                {variantErrors[variantDraftId(t.template_key, variant.variant_key)]}
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-12 text-ink-tertiary">
                        No active SMS variants configured for this template.
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="text-12 text-ink-secondary leading-relaxed whitespace-pre-wrap">
                  {t.body}
                </div>
              )}
              {(() => {
                const vars = (() => {
                  if (!t.variables) return [];
                  if (Array.isArray(t.variables)) return t.variables;
                  if (typeof t.variables !== "string") return [];
                  try {
                    const parsed = JSON.parse(t.variables);
                    return Array.isArray(parsed) ? parsed : [];
                  } catch {
                    return [];
                  }
                })();
                return vars.length > 0 ? (
                  <div className="mt-2 flex gap-1 flex-wrap">
                    {vars.map((v) => (
                      <span
                        key={v}
                        className="text-11 px-1.5 py-0.5 rounded-xs bg-zinc-50 text-ink-tertiary border-hairline font-mono"
                      >
                        {`{${v}}`}
                      </span>
                    ))}
                  </div>
                ) : null;
              })()}
            </CardBody>{" "}
          </Card>
        ))}
      </div>{" "}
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
              variant="secondary"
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
                        isCsr ? "bg-alert-fg" : "bg-zinc-400",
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
                variant="secondary"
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
