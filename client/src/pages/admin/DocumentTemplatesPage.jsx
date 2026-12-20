// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import { ActionFeedback, Badge, Button, Card, SearchInput, UiSurface, cn } from "../../components/ui";
import { AdminMobileAction } from "../../components/admin/AdminMobileActionSlot";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import ContractSendPanel from "./ContractSendPanel";
import ContractTemplateEditor from "./ContractTemplateEditor";
import { extractTemplateVariables, filterAndSortTemplates } from "./contractSendFields";

const EMPTY_TEMPLATE = {
  templateKey: "",
  name: "",
  category: "service_agreement",
  documentType: "service_agreement",
  status: "active",
  description: "",
  requiresSignature: true,
  variables: [],
  tags: [],
  defaultDeliveryChannel: "email",
  reminderScheduleDays: [1, 3, -1],
  expireAfterDays: 14,
};

const EMPTY_VERSION = {
  title: "",
  body: "",
  signerDisclosure: "I agree to receive and sign this document electronically.",
  requiredFields: ["initials", "signedName"],
};

const DEFAULT_PREVIEW_CONTEXT = {
  customer: {
    name: "Jordan Customer",
    address: "123 Gulf Breeze Ave, Bradenton FL 34211",
    email: "customer@example.com",
    phone: "(941) 555-0100",
  },
  service: {
    name: "Quarterly Pest Control",
    date: "2026-06-10",
  },
  agreement: {
    start_date: "2026-06-10",
  },
  inspection: {
    date: "2026-06-10",
  },
};

function api(path, options = {}) {
  return rawAdminFetch(path, options).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const missing = body.unresolvedVariables?.length ? ` Missing: ${body.unresolvedVariables.join(", ")}.` : "";
      throw new Error(`${body.error || `HTTP ${res.status}`}${missing}`);
    }
    return body;
  });
}

function safeJsonParse(text, fallback = {}) {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return fallback;
  }
}

function templateFromApi(template) {
  return {
    ...EMPTY_TEMPLATE,
    ...template,
    variables: template?.variables || [],
    tags: template?.tags || [],
  };
}

function versionFromApi(version, template) {
  return {
    ...EMPTY_VERSION,
    title: version?.title || template?.name || "",
    body: version?.body || "",
    signerDisclosure: version?.signerDisclosure || EMPTY_VERSION.signerDisclosure,
    requiredFields: version?.requiredFields?.length ? version.requiredFields : EMPTY_VERSION.requiredFields,
  };
}

function draftsFromDetail(data) {
  return {
    template: templateFromApi(data.template),
    version: versionFromApi(data.template?.activeVersion || data.versions?.[0], data.template),
  };
}

// Saving one part of a template reloads both; unsaved edits on the other part survive.
function keepUnsavedEdits(saved, draft, next) {
  const merged = { ...next };
  for (const key of Object.keys(draft)) {
    if (JSON.stringify(draft[key]) !== JSON.stringify(saved[key])) merged[key] = draft[key];
  }
  return merged;
}

const CATEGORY_DOCUMENT_TYPES = {
  service_agreement: "service_agreement",
  treatment_outline: "treatment_outline",
  wdo: "wdo_notice",
  prep_form: "prep_form",
  notice: "notice",
  marketing: "customer_guide",
  general: "other",
};

export function applyTemplateFieldUpdate(prev, key, value, { isNew = false } = {}) {
  if (key !== "category") return { ...prev, [key]: value };
  const next = {
    ...prev,
    category: value,
    documentType: CATEGORY_DOCUMENT_TYPES[value] || "other",
  };
  if (value === "treatment_outline" || value === "marketing") {
    next.requiresSignature = false;
    next.reminderScheduleDays = [];
  } else if (prev.category === "treatment_outline" || prev.category === "marketing" || isNew) {
    next.requiresSignature = true;
    if (!Array.isArray(prev.reminderScheduleDays) || prev.reminderScheduleDays.length === 0) {
      next.reminderScheduleDays = EMPTY_TEMPLATE.reminderScheduleDays;
    }
  }
  return next;
}

export default function DocumentTemplatesPage({ mobileActionTarget }) {
  const [search, setSearch] = useState("");
  const [templates, setTemplates] = useState([]);
  const [thirdPartyEnabled, setThirdPartyEnabled] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [mode, setMode] = useState("send"); // "send" | "edit"
  const [newMode, setNewMode] = useState(false);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [templateDraft, setTemplateDraft] = useState(EMPTY_TEMPLATE);
  const [versionDraft, setVersionDraft] = useState(EMPTY_VERSION);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [previewContext, setPreviewContext] = useState(JSON.stringify(DEFAULT_PREVIEW_CONTEXT, null, 2));
  const [preview, setPreview] = useState(null);
  const [confirmBulkSend, setConfirmBulkSend] = useState(false);
  const [bulkAudience, setBulkAudience] = useState("active_pest");
  const [bulkGuideType, setBulkGuideType] = useState("pest");
  const [bulkChannel, setBulkChannel] = useState("sms");
  const [bulkSearch, setBulkSearch] = useState("");
  const [bulkCity, setBulkCity] = useState("");
  const [bulkDays, setBulkDays] = useState(30);
  const [bulkLimit, setBulkLimit] = useState(100);
  const [bulkSkipRecentDays, setBulkSkipRecentDays] = useState(14);
  const [bulkPreview, setBulkPreview] = useState(null);
  const [bulkResult, setBulkResult] = useState(null);
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkPreviewLoading, setBulkPreviewLoading] = useState(false);

  const listRequestRef = useRef(0);
  const listPendingRef = useRef(null);
  const detailRequestRef = useRef(0);
  const bulkPreviewRequestRef = useRef(0);
  const newModeRef = useRef(newMode);
  newModeRef.current = newMode;
  const detailRef = useRef(detail);
  detailRef.current = detail;

  const invalidateBulkPreview = useCallback(() => {
    bulkPreviewRequestRef.current += 1;
    setBulkPreview(null);
    setBulkPreviewLoading(false);
  }, []);

  const loadTemplates = useCallback(async ({ background = false, preserveSelection = background } = {}) => {
    if (background && listPendingRef.current === listRequestRef.current) return;
    const request = ++listRequestRef.current;
    listPendingRef.current = request;
    if (!background) {
      setError("");
      setLoading(true);
      setListError("");
    }
    try {
      const data = await api("/admin/document-templates?");
      if (request !== listRequestRef.current) return;
      const nextTemplates = data.templates || [];
      setTemplates(nextTemplates);
      setThirdPartyEnabled(Boolean(data.thirdPartyEnabled));
      setSelectedKey((current) => {
        if (newModeRef.current) return current;
        if (preserveSelection && current) return current;
        if (current && nextTemplates.some((item) => item.templateKey === current)) return current;
        return nextTemplates[0]?.templateKey || "";
      });
      setListError("");
    } catch (err) {
      if (request === listRequestRef.current) {
        setListError(err.message || "Could not load document templates");
      }
    } finally {
      if (listPendingRef.current === request) listPendingRef.current = null;
      if (request === listRequestRef.current) setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (key, { keepUnsaved = null } = {}) => {
    if (!key || newMode) return;
    const request = ++detailRequestRef.current;
    const saved = keepUnsaved && detailRef.current ? draftsFromDetail(detailRef.current) : null;
    setDetailError("");
    setDetailLoading(true);
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(key)}`);
      if (request !== detailRequestRef.current) return;
      setDetail(data);
      if (typeof data.thirdPartyEnabled === "boolean") setThirdPartyEnabled(data.thirdPartyEnabled);
      const next = draftsFromDetail(data);
      const nextTemplate = next.template;
      setTemplateDraft((draft) => (keepUnsaved === "template" && saved ? keepUnsavedEdits(saved.template, draft, nextTemplate) : nextTemplate));
      setVersionDraft((draft) => (keepUnsaved === "version" && saved ? keepUnsavedEdits(saved.version, draft, next.version) : next.version));
      setPreview(null);
      invalidateBulkPreview();
      setBulkResult(null);
      if (nextTemplate.templateKey?.includes("lawn")) {
        setBulkGuideType("lawn");
        setBulkAudience("active_lawn");
      } else if (nextTemplate.templateKey?.includes("pest")) {
        setBulkGuideType("pest");
        setBulkAudience("active_pest");
      }
      setDetailError("");
    } catch (err) {
      if (request === detailRequestRef.current) {
        setDetailError(err.message || "Could not load document template");
      }
    } finally {
      if (request === detailRequestRef.current) setDetailLoading(false);
    }
  }, [newMode, invalidateBulkPreview]);

  useEffect(() => {
    loadTemplates();
    return () => { listRequestRef.current += 1; };
  }, [loadTemplates]);

  useEffect(() => {
    if (selectedKey) loadDetail(selectedKey);
    return () => { detailRequestRef.current += 1; };
  }, [selectedKey, loadDetail]);

  useVisiblePageRefresh(() => loadTemplates({ background: true }));

  const visibleTemplates = useMemo(
    () => filterAndSortTemplates(templates, search),
    [templates, search],
  );

  const selectedTemplateSummary = useMemo(
    () => templates.find((item) => item.templateKey === selectedKey) || null,
    [templates, selectedKey],
  );
  const activeTemplate = detail?.template?.templateKey === selectedKey ? templateDraft : (selectedTemplateSummary || templateDraft);
  const activeVersion = detail?.template?.templateKey === selectedKey ? detail?.template?.activeVersion : null;

  const variableList = useMemo(() => {
    return [...new Set([
      ...(templateDraft.variables || []),
      ...extractTemplateVariables(versionDraft.title),
      ...extractTemplateVariables(versionDraft.body),
    ])].sort();
  }, [templateDraft.variables, versionDraft.title, versionDraft.body]);

  const bulkEnabled = Boolean(
    !newMode
    && activeTemplate?.templateKey
    && activeTemplate.category === "marketing"
    && activeTemplate.documentType === "customer_guide"
    && activeTemplate.requiresSignature === false,
  );
  const bulkSendableCount = bulkPreview?.counts?.sendable || 0;
  const bulkBusy = bulkLoading || bulkPreviewLoading;

  const updateTemplate = (key, value) => {
    setTemplateDraft((prev) => applyTemplateFieldUpdate(prev, key, value, { isNew: newMode }));
  };

  const updateVersion = (key, value) => {
    setVersionDraft((prev) => ({ ...prev, [key]: value }));
  };

  const selectTemplate = (key) => {
    setNewMode(false);
    setMode("send");
    setError("");
    setToast("");
    setSelectedKey(key);
    setMobileDetailOpen(true);
  };

  const startNew = () => {
    listRequestRef.current += 1;
    detailRequestRef.current += 1;
    setLoading(false);
    setDetailLoading(false);
    setNewMode(true);
    setMode("edit");
    setMobileDetailOpen(true);
    setSelectedKey("");
    setDetail(null);
    setTemplateDraft(EMPTY_TEMPLATE);
    setVersionDraft(EMPTY_VERSION);
    setPreview(null);
    invalidateBulkPreview();
    setBulkResult(null);
    setToast("");
    setListError("");
    setDetailError("");
    setError("");
  };

  const saveTemplate = async () => {
    setSaving(true);
    setError("");
    setToast("");
    try {
      const templatePayload = {
        ...templateDraft,
        variables: variableList,
        tags: templateDraft.tags,
      };
      if (newMode) {
        const data = await api("/admin/document-templates", {
          method: "POST",
          body: {
            ...templatePayload,
            title: versionDraft.title,
            body: versionDraft.body,
            signerDisclosure: versionDraft.signerDisclosure,
            requiredFields: versionDraft.requiredFields,
          },
        });
        setNewMode(false);
        setSelectedKey(data.template.templateKey);
        setToast("Template created");
        await loadTemplates();
      } else {
        await api(`/admin/document-templates/${encodeURIComponent(templateDraft.templateKey)}`, {
          method: "PUT",
          body: templatePayload,
        });
        setToast("Template saved");
        await loadTemplates();
        await loadDetail(templateDraft.templateKey, { keepUnsaved: "version" });
      }
    } catch (err) {
      setError(err.message || "Could not save template");
    } finally {
      setSaving(false);
    }
  };

  const saveVersion = async () => {
    if (newMode || !templateDraft.templateKey) return saveTemplate();
    setSaving(true);
    setError("");
    setToast("");
    try {
      await api(`/admin/document-templates/${encodeURIComponent(templateDraft.templateKey)}/versions`, {
        method: "POST",
        body: { ...versionDraft, variables: variableList, publish: true },
      });
      setToast("Version published");
      await loadTemplates();
      await loadDetail(templateDraft.templateKey, { keepUnsaved: "template" });
    } catch (err) {
      setError(err.message || "Could not publish version");
    } finally {
      setSaving(false);
    }
  };

  const runPreview = async () => {
    if (!templateDraft.templateKey || newMode) {
      setPreview({
        title: versionDraft.title,
        body: versionDraft.body,
        unresolvedVariables: extractTemplateVariables(`${versionDraft.title}\n${versionDraft.body}`),
      });
      return;
    }
    setSaving(true);
    setError("");
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(templateDraft.templateKey)}/preview`, {
        method: "POST",
        body: {
          context: safeJsonParse(previewContext, DEFAULT_PREVIEW_CONTEXT),
          draft: {
            title: versionDraft.title,
            body: versionDraft.body,
            signerDisclosure: versionDraft.signerDisclosure,
          },
        },
      });
      setPreview(data.rendered);
    } catch (err) {
      setError(err.message || "Could not preview template");
    } finally {
      setSaving(false);
    }
  };

  const bulkPayload = () => ({
    audience: bulkAudience,
    guideType: bulkGuideType,
    channel: bulkChannel,
    search: bulkSearch,
    city: bulkCity,
    days: Number(bulkDays) || 30,
    limit: Number(bulkLimit) || 100,
    skipRecentDays: Number(bulkSkipRecentDays) || 0,
    values: {},
    allowUnresolved: false,
  });

  const runBulkPreview = async ({ silent = false } = {}) => {
    if (!bulkEnabled) return;
    setError("");
    if (!silent) {
      setToast("");
      setBulkResult(null);
    }
    const templateKey = templateDraft.templateKey;
    const request = ++bulkPreviewRequestRef.current;
    setBulkPreviewLoading(true);
    try {
      const payload = bulkPayload();
      const data = await api(`/admin/document-templates/${encodeURIComponent(templateKey)}/bulk-preview`, {
        method: "POST",
        body: payload,
      });
      if (request !== bulkPreviewRequestRef.current) return;
      setBulkPreview({ ...data, reviewed: { templateKey, payload } });
      if (!silent) setToast("Bulk audience preview ready");
    } catch (err) {
      if (request === bulkPreviewRequestRef.current) setError(err.message || "Could not preview bulk send");
    } finally {
      if (request === bulkPreviewRequestRef.current) setBulkPreviewLoading(false);
    }
  };

  const sendBulkGuide = async () => {
    setConfirmBulkSend(false);
    if (!bulkEnabled || !bulkPreview || bulkSendableCount <= 0) return;
    const { templateKey, payload } = bulkPreview.reviewed;
    setError("");
    setToast("");
    const current = bulkPayload();
    if (templateKey !== templateDraft.templateKey || JSON.stringify(current) !== JSON.stringify(payload)) {
      invalidateBulkPreview();
      setError("The bulk send settings changed after the preview. Run Preview again before sending.");
      return;
    }
    setBulkLoading(true);
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(templateKey)}/bulk-send`, {
        method: "POST",
        body: { ...payload, expectedSendable: bulkSendableCount },
      });
      setBulkResult(data);
      const emailCount = Number(data.summary?.sentEmail || 0).toLocaleString();
      const smsCount = Number(data.summary?.sentSms || 0).toLocaleString();
      setToast(`Bulk send complete: ${emailCount} email, ${smsCount} SMS`);
      await runBulkPreview({ silent: true });
    } catch (err) {
      setError(err.message || "Could not send bulk guide");
    } finally {
      setBulkLoading(false);
    }
  };

  return (
    <UiSurface density="comfortable" className="mx-auto min-w-0 max-w-[1500px] text-ui-body">
      {listError && (
        <ActionFeedback error onRetry={() => loadTemplates({ preserveSelection: true })} className="mb-3">
          {listError}
        </ActionFeedback>
      )}

      <div className="grid gap-4 xl:grid-cols-[340px_minmax(0,1fr)]">
        <div className={cn("min-w-0 space-y-3", mobileDetailOpen ? "hidden xl:block" : "block")}>
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <SearchInput
                className="[&_input]:!pr-12 [&_input::-webkit-search-cancel-button]:hidden"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                aria-label="Search templates"
              />
              {search && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Clear template search"
                  onClick={() => setSearch("")}
                  className="absolute right-0 top-1/2 min-h-11 min-w-11 -translate-y-1/2 px-2 text-ink-secondary hover:text-zinc-900"
                >
                  <X size={16} />
                </Button>
              )}
            </div>
            <AdminMobileAction
              target={mobileDetailOpen ? null : mobileActionTarget}
              label="New Contract"
              onClick={startNew}
            >
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={startNew}
                aria-label="New template"
                className="min-h-[44px] shrink-0 px-3"
              >
                <Plus size={16} className="mr-1" />
                New
              </Button>
            </AdminMobileAction>
          </div>

          <Card className="min-w-0 overflow-hidden">
            <div className="divide-y divide-zinc-100">
              {loading && <ActionFeedback className="p-4">Loading templates…</ActionFeedback>}
              {visibleTemplates.map((template) => {
                const selected = selectedKey === template.templateKey && !newMode;
                return (
                  <button
                    key={template.templateKey}
                    type="button"
                    onClick={() => selectTemplate(template.templateKey)}
                    className={cn(
                      "flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left text-ui-body transition-colors u-focus-ring",
                      selected ? "bg-zinc-50 font-medium text-zinc-900" : "bg-white text-zinc-900 hover:bg-zinc-50",
                    )}
                  >
                    <span className="min-w-0 flex-1 break-words">{template.name}</span>
                    <span className="flex shrink-0 items-center gap-2">
                      {template.status && template.status !== "active" && (
                        <Badge tone="neutral">{template.status}</Badge>
                      )}
                      <ChevronRight size={16} aria-hidden className="text-ink-secondary" />
                    </span>
                  </button>
                );
              })}
              {!loading && !listError && visibleTemplates.length === 0 && (
                <div className="px-4 py-8 text-center text-ui-body text-ink-secondary">
                  {search.trim() ? "No matching templates." : "No templates yet."}
                </div>
              )}
            </div>
          </Card>
        </div>

        <div className={cn("min-w-0", mobileDetailOpen ? "block" : "hidden xl:block")}>
          {mode === "edit" || newMode ? (
            <ContractTemplateEditor
              newMode={newMode}
              templateDraft={templateDraft}
              versionDraft={versionDraft}
              activeVersion={activeVersion}
              variableList={variableList}
              saving={saving}
              error={error}
              toast={toast}
              previewContext={previewContext}
              setPreviewContext={setPreviewContext}
              preview={preview}
              updateTemplate={updateTemplate}
              updateVersion={updateVersion}
              saveTemplate={saveTemplate}
              saveVersion={saveVersion}
              runPreview={runPreview}
              onClose={() => {
                if (newMode) {
                  setNewMode(false);
                  setMode("send");
                  setMobileDetailOpen(false);
                  setSelectedKey(templates[0]?.templateKey || "");
                } else {
                  setMode("send");
                }
              }}
              bulk={{
                enabled: bulkEnabled,
                busy: bulkBusy,
                audience: bulkAudience,
                guideType: bulkGuideType,
                channel: bulkChannel,
                limit: bulkLimit,
                search: bulkSearch,
                city: bulkCity,
                days: bulkDays,
                skipRecentDays: bulkSkipRecentDays,
                preview: bulkPreview,
                result: bulkResult,
                sendableCount: bulkSendableCount,
                confirmOpen: confirmBulkSend,
                setConfirmOpen: setConfirmBulkSend,
                runPreview: () => runBulkPreview(),
                sendBatch: sendBulkGuide,
                onAudienceChange: (next) => {
                  setBulkAudience(next);
                  if (next === "active_lawn") setBulkGuideType("lawn");
                  if (next === "active_pest") setBulkGuideType("pest");
                  invalidateBulkPreview();
                },
                onGuideTypeChange: (next) => { setBulkGuideType(next); invalidateBulkPreview(); },
                onChannelChange: (next) => { setBulkChannel(next); invalidateBulkPreview(); },
                onLimitChange: (next) => { setBulkLimit(next); invalidateBulkPreview(); },
                onSearchChange: (next) => { setBulkSearch(next); invalidateBulkPreview(); },
                onCityChange: (next) => { setBulkCity(next); invalidateBulkPreview(); },
                onDaysChange: (next) => { setBulkDays(next); invalidateBulkPreview(); },
                onSkipRecentDaysChange: (next) => { setBulkSkipRecentDays(next); invalidateBulkPreview(); },
              }}
            />
          ) : (
            <ContractSendPanel
              template={activeTemplate} activeVersion={activeVersion} detailLoading={detailLoading} detailError={detailError}
              onRetryDetail={() => loadDetail(selectedKey)} onBack={() => setMobileDetailOpen(false)}
              onEditTemplate={() => { setError(""); setToast(""); setMode("edit"); }}
              onOpenBulkSend={() => { setError(""); setToast(""); setMode("edit"); }}
              bulkEnabled={bulkEnabled} thirdPartyEnabled={thirdPartyEnabled} api={api}
            />
          )}
        </div>
      </div>
    </UiSurface>
  );
}
