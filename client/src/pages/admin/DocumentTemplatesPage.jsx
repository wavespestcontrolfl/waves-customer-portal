import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Copy,
  Eye,
  FileText,
  Link2,
  Plus,
  Save,
  Send,
  UserRound,
  X,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter, ActionFeedback, Badge, Button, Card, CardBody, Checkbox, Field, Input, Select, Textarea, UiSurface, cn } from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import { NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY } from "../../lib/pretreatWarrantyValues";

const CATEGORY_TABS = [
  { key: "all", label: "All" },
  { key: "service_agreement", label: "Agreements" },
  { key: "treatment_outline", label: "Outlines" },
  { key: "wdo", label: "WDO" },
  { key: "prep_form", label: "Prep" },
  { key: "notice", label: "Notices" },
  { key: "marketing", label: "Marketing" },
];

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

const BULK_AUDIENCES = [
  { value: "active_pest", label: "Active pest customers" },
  { value: "active_lawn", label: "Active lawn customers" },
  { value: "active_customers", label: "Active customers" },
  { value: "upcoming_service", label: "Upcoming service" },
  { value: "recent_service", label: "Recent service" },
  { value: "all", label: "All customers" },
];

const BULK_GUIDE_TYPES = [
  { value: "pest", label: "Pest control" },
  { value: "lawn", label: "Lawn care" },
  { value: "all", label: "All products" },
];

const BULK_CHANNELS = [
  { value: "sms", label: "SMS" },
];

function api(path, options = {}) {
  return rawAdminFetch(path, options).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // An issue refused for unresolved merge fields names them, so staff
      // know which Values to fill in.
      const missing = body.unresolvedVariables?.length ? ` Missing: ${body.unresolvedVariables.join(", ")}.` : "";
      throw new Error(`${body.error || `HTTP ${res.status}`}${missing}`);
    }
    return body;
  });
}

// Create link needs a saved template and a customer. The new construction
// warranty issues only from its pre-treat certificate (Projects).
function createLinkBlocked({ saving, newMode, selectedCustomerId, templateKey }) {
  return saving || newMode || !selectedCustomerId || templateKey === NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY;
}

function csvFromArray(value) {
  return Array.isArray(value) ? value.join(", ") : "";
}

function arrayFromCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function extractVariables(text) {
  const found = new Set();
  String(text || "").replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key) => {
    found.add(key);
    return _match;
  });
  return [...found].sort();
}

// The merge fields Create link fills from Values: the server fills customer.*
// and business.* from the record. Read from the active version, the text an
// issue renders.
function issueValueFields(version) {
  return extractVariables(`${version?.title || ""}\n${version?.body || ""}`)
    .filter((key) => !key.startsWith("customer.") && !key.startsWith("business."));
}

// Values shaped like those fields, e.g. {"agreement": {"start_date": ""}}.
// A placeholder only: it is never sent.
function valuesExample(fields) {
  const example = {};
  for (const key of fields) {
    const parts = key.split(".");
    let node = example;
    for (const part of parts.slice(0, -1)) {
      if (!node[part] || typeof node[part] !== "object") node[part] = {};
      node = node[part];
    }
    node[parts[parts.length - 1]] = "";
  }
  return JSON.stringify(example, null, 2);
}

function safeJsonParse(text, fallback = {}) {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return fallback;
  }
}

function parseJsonOrThrow(text, label) {
  try {
    return JSON.parse(text || "{}");
  } catch {
    throw new Error(`${label} must be valid JSON.`);
  }
}

function statusTone(status) {
  if (status === "active") return "strong";
  if (status === "paused") return "alert";
  return "neutral";
}

function numberLabel(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n.toLocaleString() : "0";
}

function customerName(customer) {
  const fullName = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim();
  return fullName || customer?.companyName || customer?.email || customer?.phone || "Unnamed customer";
}

// A generated link belongs to the customer and inputs it was made for. The
// key lets the page hide it, and refuse to copy it, the moment any of them change.
function documentLinkKey({ customerId, templateKey, propertyAddress, values, allowUnresolved }) {
  return JSON.stringify([customerId || "", templateKey || "", (propertyAddress || "").trim(), values, Boolean(allowUnresolved)]);
}

const LINK_CHANGED_MESSAGE = "The customer or document changed while the link was being created. Create the link again.";

// The link on screen, only while the inputs still match the ones it was made for.
function liveLinkUrl(link, currentKey) {
  return link && link.key === currentKey ? link.url : "";
}

function linkReadyLabel(link) {
  return link.name ? `Document link ready for ${link.name}` : "Document link ready";
}

// Applies a Create link response. A response from an older request, or one made for inputs that have
// since changed, shows no link: it says so instead.
function applyLinkResponse(data, made, latest, set) {
  if (made.request !== latest.request) return;
  if (made.key !== latest.key) {
    set.error(LINK_CHANGED_MESSAGE);
    return;
  }
  set.link({ url: data.signingUrl || data.contract?.signingUrl || "", key: made.key, name: made.name });
  set.preview(data.rendered || null);
  set.toast("Document link created");
}

function customerSearchLabel(customer) {
  if (!customer) return "";
  return [customerName(customer), customer.address, customer.phone, customer.email].filter(Boolean).join(" · ");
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

// Saving one part of a template reloads both. The other part keeps its
// unsaved edits: a field that differs from the saved value it was loaded
// from keeps the edit, and every other field takes the fresh saved value.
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
  if (value === "treatment_outline") {
    if (isNew) {
      next.requiresSignature = false;
      next.reminderScheduleDays = [];
    }
    return next;
  }
  if (value !== "marketing" && next.requiresSignature === false) {
    next.requiresSignature = true;
    if (!Array.isArray(next.reminderScheduleDays) || next.reminderScheduleDays.length === 0) {
      next.reminderScheduleDays = EMPTY_TEMPLATE.reminderScheduleDays;
    }
  }
  return next;
}

// `embedded` (under ContractsPage): the hub owns the header card, so this
// page hands its category tabs + actions up via `onSecondaryNav` instead of
// rendering its own header. Standalone rendering is unchanged.
export default function DocumentTemplatesPage({ embedded = false, onSecondaryNav } = {}) {
  const [confirmBulkSend, setConfirmBulkSend] = useState(false);
  const [category, setCategory] = useState("all");
  const [templates, setTemplates] = useState([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [detail, setDetail] = useState(null);
  const [templateDraft, setTemplateDraft] = useState(EMPTY_TEMPLATE);
  const [versionDraft, setVersionDraft] = useState(EMPTY_VERSION);
  const [newMode, setNewMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [previewContext, setPreviewContext] = useState(JSON.stringify(DEFAULT_PREVIEW_CONTEXT, null, 2));
  const [preview, setPreview] = useState(null);
  const [sendCustomerId, setSendCustomerId] = useState("");
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerResults, setCustomerResults] = useState([]);
  const [customerLoading, setCustomerLoading] = useState(false);
  const [customerSearchError, setCustomerSearchError] = useState("");
  const [customerSearchAttempt, setCustomerSearchAttempt] = useState(0);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  // Starts empty: a real document never gets sample values staff did not enter.
  const [sendValues, setSendValues] = useState("");
  const [sendAllowUnresolved, setSendAllowUnresolved] = useState(false);
  const [sendPropertyAddress, setSendPropertyAddress] = useState("");
  const [signingLink, setSigningLink] = useState(null);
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
  const editorRef = useRef(null);
  const listRequestRef = useRef(0);
  const listPendingRef = useRef(null);
  const detailRequestRef = useRef(0);
  const bulkPreviewRequestRef = useRef(0);
  const linkRequestRef = useRef(0);
  const linkKeyRef = useRef("");
  const lastLoadedCategoryRef = useRef(null);
  const newModeRef = useRef(newMode);
  newModeRef.current = newMode;
  const detailRef = useRef(detail);
  detailRef.current = detail;

  // A bulk filter or template change means the shown preview, and any preview
  // still in flight, describes another audience: drop it so a late response
  // cannot bring it back, and Send waits for a fresh preview.
  const invalidateBulkPreview = useCallback(() => {
    bulkPreviewRequestRef.current += 1;
    setBulkPreview(null);
    setBulkPreviewLoading(false);
  }, []);

  // On the single-column mobile layout the editor renders below the template
  // list, so selecting a template or starting a new one updates content that
  // sits off-screen ("nothing happens" from the top of the page). Bring the
  // editor into view on narrow viewports; on xl+ it's already beside the list.
  const focusEditor = useCallback(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia?.("(min-width: 1280px)").matches) return;
    requestAnimationFrame(() => {
      editorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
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
      const params = new URLSearchParams();
      if (category !== "all") params.set("category", category);
      const data = await api(`/admin/document-templates?${params.toString()}`);
      if (request !== listRequestRef.current) return;
      const nextTemplates = data.templates || [];
      const sameCategory = lastLoadedCategoryRef.current === category;
      setTemplates(nextTemplates);
      setSelectedKey((current) => {
        if (newModeRef.current) return current;
        if (preserveSelection && sameCategory && current) return current;
        if (current && nextTemplates.some((template) => template.templateKey === current)) return current;
        return nextTemplates[0]?.templateKey || "";
      });
      if (!sameCategory && !newModeRef.current && nextTemplates.length === 0) {
        detailRequestRef.current += 1;
        setDetail(null);
        setTemplateDraft(EMPTY_TEMPLATE);
        setVersionDraft(EMPTY_VERSION);
        setPreview(null);
        setSigningLink(null);
        invalidateBulkPreview();
        setBulkResult(null);
        setDetailError("");
      }
      lastLoadedCategoryRef.current = category;
      setListError("");
    } catch (err) {
      if (request === listRequestRef.current) {
        setListError(err.message || "Could not load document templates");
      }
    } finally {
      if (listPendingRef.current === request) listPendingRef.current = null;
      if (request === listRequestRef.current) {
        setLoading(false);
      }
    }
  }, [category, invalidateBulkPreview]);

  // keepUnsaved: "template" or "version" — the part that was NOT just saved,
  // whose unsaved edits survive the reload (see keepUnsavedEdits).
  const loadDetail = useCallback(async (key, { keepUnsaved = null } = {}) => {
    if (!key || newMode) return;
    const request = ++detailRequestRef.current;
    const saved = keepUnsaved && detailRef.current ? draftsFromDetail(detailRef.current) : null;
    setDetailError("");
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(key)}`);
      if (request !== detailRequestRef.current) return;
      setDetail(data);
      const next = draftsFromDetail(data);
      const nextTemplate = next.template;
      setTemplateDraft((draft) => (keepUnsaved === "template" && saved ? keepUnsavedEdits(saved.template, draft, nextTemplate) : nextTemplate));
      setVersionDraft((draft) => (keepUnsaved === "version" && saved ? keepUnsavedEdits(saved.version, draft, next.version) : next.version));
      setPreview(null);
      setSigningLink(null);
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
    }
  }, [newMode, invalidateBulkPreview]);

  useEffect(() => {
    loadTemplates();
    return () => {
      listRequestRef.current += 1;
    };
  }, [loadTemplates]);

  useEffect(() => {
    if (selectedKey) loadDetail(selectedKey);
    return () => {
      detailRequestRef.current += 1;
    };
  }, [selectedKey, loadDetail]);

  useVisiblePageRefresh(() => loadTemplates({ background: true }));

  useEffect(() => {
    const term = customerQuery.trim();
    setCustomerSearchError("");
    if (selectedCustomer && term === customerSearchLabel(selectedCustomer)) {
      setCustomerResults([]);
      setCustomerLoading(false);
      return undefined;
    }
    if (term.length < 2) {
      setCustomerResults([]);
      setCustomerLoading(false);
      return undefined;
    }

    let cancelled = false;
    setCustomerLoading(true);
    const timeout = setTimeout(async () => {
      try {
        const data = await api(`/admin/customers?search=${encodeURIComponent(term)}&limit=8&sort=name&suggest=1`);
        if (!cancelled) setCustomerResults(data.customers || []);
      } catch {
        // A failed search is not "no matching customers": say so, keep the
        // query, and offer a retry.
        if (!cancelled) {
          setCustomerResults([]);
          setCustomerSearchError("Customer search failed.");
        }
      } finally {
        if (!cancelled) setCustomerLoading(false);
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [customerQuery, selectedCustomer, customerSearchAttempt]);

  const activeVersion = detail?.template?.activeVersion;
  const selectedCustomerId = selectedCustomer?.id || sendCustomerId.trim();
  const currentLinkKey = documentLinkKey({
    customerId: selectedCustomerId,
    templateKey: templateDraft.templateKey,
    propertyAddress: sendPropertyAddress,
    values: sendValues,
    allowUnresolved: sendAllowUnresolved,
  });
  linkKeyRef.current = currentLinkKey;
  const signingUrl = liveLinkUrl(signingLink, currentLinkKey);

  // The property override is scoped to one customer+template selection: a
  // stale value silently carried onto the next customer would rewrite
  // their document's address to the previous customer's property.
  useEffect(() => {
    setSendPropertyAddress("");
  }, [selectedCustomerId, templateDraft?.templateKey]);
  const variableList = useMemo(() => {
    return [...new Set([
      ...(templateDraft.variables || []),
      ...extractVariables(versionDraft.title),
      ...extractVariables(versionDraft.body),
    ])].sort();
  }, [templateDraft.variables, versionDraft.title, versionDraft.body]);
  const issueFields = useMemo(() => issueValueFields(activeVersion), [activeVersion]);
  const bulkEnabled = Boolean(!newMode
    && templateDraft.templateKey
    && templateDraft.category === "marketing"
    && templateDraft.documentType === "customer_guide"
    && templateDraft.requiresSignature === false);
  const bulkSendableCount = bulkPreview?.counts?.sendable || 0;
  const bulkBusy = bulkLoading || bulkPreviewLoading;

  const updateTemplate = (key, value) => {
    setTemplateDraft((prev) => applyTemplateFieldUpdate(prev, key, value, { isNew: newMode }));
  };

  const updateVersion = (key, value) => {
    setVersionDraft((prev) => ({ ...prev, [key]: value }));
  };

  const startNew = () => {
    listRequestRef.current += 1;
    detailRequestRef.current += 1;
    setLoading(false);
    setNewMode(true);
    setSelectedKey("");
    setDetail(null);
    setTemplateDraft(EMPTY_TEMPLATE);
    setVersionDraft(EMPTY_VERSION);
    setPreview(null);
    setSigningLink(null);
    setSendCustomerId("");
    setCustomerQuery("");
    setCustomerResults([]);
    setSelectedCustomer(null);
    invalidateBulkPreview();
    setBulkResult(null);
    setToast("");
    setListError("");
    setDetailError("");
    setError("");
    focusEditor();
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
        body: {
          ...versionDraft,
          variables: variableList,
          publish: true,
        },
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
        unresolvedVariables: extractVariables(`${versionDraft.title}\n${versionDraft.body}`),
      });
      return;
    }
    setSaving(true);
    setError("");
    try {
      // The text in the editor, unsaved edits included — not the saved version.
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

  const createSigningLink = async () => {
    if (!templateDraft.templateKey || !selectedCustomerId) return;
    setSaving(true);
    setError("");
    setToast("");
    setSigningLink(null);
    const made = { key: currentLinkKey, name: selectedCustomer && customerName(selectedCustomer), request: ++linkRequestRef.current };
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(templateDraft.templateKey)}/contracts`, {
        method: "POST",
        body: {
          customerId: selectedCustomerId,
          values: parseJsonOrThrow(sendValues, "Send values"),
          allowUnresolved: sendAllowUnresolved,
          ...(sendPropertyAddress.trim() ? { propertyAddress: sendPropertyAddress.trim() } : {}),
        },
      });
      applyLinkResponse(data, made, { request: linkRequestRef.current, key: linkKeyRef.current }, {
        link: setSigningLink, preview: setPreview, toast: setToast, error: setError,
      });
    } catch (err) {
      setError(err.message || "Could not create document link");
    } finally {
      setSaving(false);
    }
  };

  const copySigningUrl = async () => {
    const url = liveLinkUrl(signingLink, linkKeyRef.current);
    if (!url) return;
    setToast("");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(url);
      setError("");
      setToast("Document link copied");
    } catch {
      setError("Could not copy the link. Select the link above and copy it.");
    }
  };

  // Values must parse: a guide never goes out with values staff did not enter.
  const bulkPayload = () => ({
    audience: bulkAudience,
    guideType: bulkGuideType,
    channel: bulkChannel,
    search: bulkSearch,
    city: bulkCity,
    days: Number(bulkDays) || 30,
    limit: Number(bulkLimit) || 100,
    skipRecentDays: Number(bulkSkipRecentDays) || 0,
    values: parseJsonOrThrow(sendValues, "Values"),
    allowUnresolved: sendAllowUnresolved,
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
      // An input or the template changed, or a newer preview started, while
      // this one was in flight: its counts and sample are another audience's.
      if (request !== bulkPreviewRequestRef.current) return;
      // Send batch sends exactly this reviewed request.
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
    let current;
    try {
      current = bulkPayload();
    } catch (err) {
      setError(err.message);
      return;
    }
    // The confirmation covers the reviewed request only. Anything changed
    // since the preview (Values included) needs a fresh preview first.
    if (templateKey !== templateDraft.templateKey || JSON.stringify(current) !== JSON.stringify(payload)) {
      invalidateBulkPreview();
      setError("The bulk send settings or Values changed after the preview. Run Preview again before sending.");
      return;
    }
    setBulkLoading(true);
    try {
      const data = await api(`/admin/document-templates/${encodeURIComponent(templateKey)}/bulk-send`, {
        method: "POST",
        // The server recounts the audience and refuses when its count is
        // not the one staff confirmed.
        body: { ...payload, expectedSendable: bulkSendableCount },
      });
      setBulkResult(data);
      setToast(`Bulk send complete: ${numberLabel(data.summary?.sentEmail || 0)} email, ${numberLabel(data.summary?.sentSms || 0)} SMS`);
      await runBulkPreview({ silent: true });
    } catch (err) {
      setError(err.message || "Could not send bulk guide");
    } finally {
      setBulkLoading(false);
    }
  };

  const hubNavRef = useRef({});
  hubNavRef.current = { setCategory, startNew };
  useEffect(() => {
    if (!embedded || !onSecondaryNav) return undefined;
    onSecondaryNav({
      sections: CATEGORY_TABS,
      activeKey: category,
      onChange: (key) => hubNavRef.current.setCategory(key),
      ariaLabel: "Template category",
      navGridClassName: "grid-cols-2 md:grid-cols-6",
      actions: [
        { label: "New template", icon: Plus, onClick: () => hubNavRef.current.startNew() },
      ],
    });
    return () => onSecondaryNav(null);
  }, [embedded, onSecondaryNav, category]);

  return (
    <UiSurface density="comfortable" className="mx-auto min-w-0 max-w-[1500px] text-ui-body">
      {!embedded && (
      <AdminCommandHeader
        variant="workspace"
        title="Contract templates"
        icon={FileText}
        sections={CATEGORY_TABS}
        activeKey={category}
        onSectionChange={setCategory}
        navGridClassName="grid-cols-2 md:grid-cols-6"
        actions={[
          { label: "New template", icon: Plus, onClick: startNew },
        ]}
      />
      )}

      {listError && (
        <ActionFeedback error onRetry={() => loadTemplates({ preserveSelection: true })} className="mb-3">{listError}</ActionFeedback>
      )}
      {detailError && (
        <ActionFeedback error onRetry={() => loadDetail(selectedKey)} className="mb-3">{detailError}</ActionFeedback>
      )}
      {error && (
        <ActionFeedback error className="mb-3">{error}</ActionFeedback>
      )}
      {toast && (
        <ActionFeedback className="mb-3">{toast}</ActionFeedback>
      )}

      <div className="grid gap-5 xl:grid-cols-[280px_minmax(0,1fr)]">
        <Card className="min-w-0 self-start overflow-hidden">
          <div className="border-b-hairline border-zinc-200 px-3 py-2">
            <div className="ui-label text-ink-secondary">Template library</div>
            <div className="mt-1 text-ui-body text-zinc-900">{loading ? "Loading" : `${templates.length} template${templates.length === 1 ? "" : "s"}`}</div>
          </div>
          <div className="divide-y divide-zinc-100">
            {loading && <ActionFeedback className="p-4">Loading templates…</ActionFeedback>}
            {templates.map((template) => (
              <Button variant="ghost"
                key={template.templateKey}
                type="button"
                onClick={() => {
                  setNewMode(false);
                  setSelectedKey(template.templateKey);
                  focusEditor();
                }}
                className={cn(
                  "h-auto w-full flex-col items-stretch whitespace-normal px-4 py-4 text-left",
                  selectedKey === template.templateKey && !newMode ? "bg-zinc-50" : "bg-white",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="break-words text-ui-body font-medium text-zinc-900">{template.name}</div>
                    <div className="mt-1 break-words text-ui-body text-ink-secondary">{template.templateKey}</div>
                  </div>
                  <Badge tone={statusTone(template.status)}>{template.status}</Badge>
                </div>
                <div className="mt-2 flex flex-wrap gap-1">
                  <span className="min-h-7 px-2 inline-flex items-center rounded-xs border-hairline border-zinc-200 bg-zinc-50 text-ui-body  text-ink-secondary">
                    {template.category}
                  </span>
                  {template.requiresSignature && (
                    <span className="min-h-7 px-2 inline-flex items-center rounded-xs border-hairline border-zinc-200 bg-white text-ui-body  text-zinc-700">
                      E-sign
                    </span>
                  )}
                </div>
              </Button>
            ))}
            {!loading && !listError && !error && !templates.length && (
              <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">
                No templates for this filter.
              </div>
            )}
          </div>
        </Card>

        <div ref={editorRef} className="min-w-0 space-y-5 scroll-mt-4 md:scroll-mt-44">
          <Card>
            <CardBody className="p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="ui-label text-ink-secondary">Template details</div>
                  <div className="mt-1 text-16 font-medium text-zinc-900">
                    {newMode ? "New document template" : templateDraft.name || "Select a template"}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={saveTemplate} disabled={saving}>
                    <Save size={14} className="mr-1.5" />
                    Save metadata
                  </Button>
                  <Button size="sm" onClick={saveVersion} disabled={saving}>
                    <CheckCircle2 size={14} className="mr-1.5" />
                    {newMode ? "Create" : "Publish version"}
                  </Button>
                </div>
              </div>

        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                <Field label="Template key">
                  <Input
                    value={templateDraft.templateKey || ""}
                    disabled={!newMode}
                    onChange={(event) => updateTemplate("templateKey", event.target.value)}
                    placeholder="service_agreement.residential"
                  />
                </Field>
                <Field label="Name">
                  <Input value={templateDraft.name || ""} onChange={(event) => updateTemplate("name", event.target.value)} />
                </Field>
                <Field label="Category">
                  <Select value={templateDraft.category || "general"} onChange={(event) => updateTemplate("category", event.target.value)}>
                    <option value="service_agreement">Service agreement</option>
                    <option value="treatment_outline">Treatment outline</option>
                    <option value="wdo">WDO</option>
                    <option value="prep_form">Prep form</option>
                    <option value="notice">Notice</option>
                    <option value="marketing">Marketing</option>
                    <option value="general">General</option>
                  </Select>
                </Field>
                <Field label="Status">
                  <Select value={templateDraft.status || "active"} onChange={(event) => updateTemplate("status", event.target.value)}>
                    <option value="active">Active</option>
                    <option value="draft">Draft</option>
                    <option value="paused">Paused</option>
                    <option value="archived">Archived</option>
                  </Select>
                </Field>
              </div>

              <div className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr_180px]">
                <Field label="Description">
                  <Input value={templateDraft.description || ""} onChange={(event) => updateTemplate("description", event.target.value)} />
                </Field>
                <Field label="Tags">
                  <Input value={csvFromArray(templateDraft.tags)} onChange={(event) => updateTemplate("tags", arrayFromCsv(event.target.value))} />
                </Field>
                <Checkbox label="Requires e-sign" checked={templateDraft.requiresSignature !== false} onChange={(event) => updateTemplate("requiresSignature", event.target.checked)} />
              </div>
              <div className="mt-3 grid gap-3 md:grid-cols-3">
                <Field label="Default delivery">
                  <Select
                    value={templateDraft.defaultDeliveryChannel || "email"}
                    onChange={(event) => updateTemplate("defaultDeliveryChannel", event.target.value)}
                  >
                    <option value="email">Email</option>
                    <option value="sms">SMS</option>
                    <option value="both">Email + SMS</option>
                  </Select>
                </Field>
                <Field label="Expires after days">
                  <Input
                    type="number"
                    min="1"
                    max="14"
                    value={templateDraft.expireAfterDays || 14}
                    onChange={(event) => updateTemplate("expireAfterDays", event.target.value)}
                  />
                </Field>
                <Field label="Reminder days">
                  <Input
                    value={csvFromArray(templateDraft.reminderScheduleDays || [])}
                    onChange={(event) => updateTemplate("reminderScheduleDays", arrayFromCsv(event.target.value))}
                    placeholder="1, 3, -1"
                  />
                </Field>
              </div>
            </CardBody>
          </Card>

          <div className="grid gap-5 2xl:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
            <Card>
              <CardBody className="p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="ui-label text-ink-secondary">Active version</div>
                    <div className="mt-1 text-ui-body text-zinc-900">
                      {activeVersion ? `Version ${activeVersion.versionNumber}` : newMode ? "Draft version" : "No active version"}
                    </div>
                  </div>
                  <Button size="sm" variant="secondary" onClick={runPreview} disabled={saving}>
                    <Eye size={14} className="mr-1.5" />
                    Preview
                  </Button>
                </div>

                <div className="grid gap-3">
                  <Field label="Document title">
                    <Input value={versionDraft.title || ""} onChange={(event) => updateVersion("title", event.target.value)} />
                  </Field>
                  <Field label="Body">
                    <Textarea
                      value={versionDraft.body || ""}
                      onChange={(event) => updateVersion("body", event.target.value)}
                      className="min-h-[340px]"
                    />
                  </Field>
                  <Field label="Signer disclosure">
                    <Textarea
                      value={versionDraft.signerDisclosure || ""}
                      onChange={(event) => updateVersion("signerDisclosure", event.target.value)}
                      className="min-h-20"
                    />
                  </Field>
                </div>

                <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-2">
                  <div className="ui-label text-ink-secondary">Merge fields</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {variableList.map((variable) => (
                      <span key={variable} className="min-h-7 px-2 inline-flex items-center rounded-xs border-hairline border-zinc-200 bg-white text-ui-body text-zinc-800">
                        {variable}
                      </span>
                    ))}
                    {!variableList.length && <span className="text-ui-body text-ink-secondary">No merge fields.</span>}
                  </div>
                </div>
              </CardBody>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardBody className="p-4">
                  <div className="mb-3">
                    <div className="ui-label text-ink-secondary">Preview context</div>
                    <div className="mt-1 text-ui-body text-zinc-900">Rendered output</div>
                    <div className="mt-1 text-ui-body text-ink-secondary">
                      Preview renders the text in the editor, unsaved edits included, with this sample data. Customer documents never use it.
                    </div>
                  </div>
                  <Textarea
                    value={previewContext}
                    onChange={(event) => setPreviewContext(event.target.value)}
                    aria-label="Preview context" className="min-h-40"
                  />
                  <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
                    <div className="text-14 font-medium text-zinc-900">{preview?.title || versionDraft.title || "Preview"}</div>
                    <div className="mt-2 max-h-80 overflow-auto whitespace-pre-line text-ui-body leading-5 text-zinc-800">
                      {preview?.body || "Run preview to render this template."}
                    </div>
                    {(preview?.unresolvedVariables || []).length > 0 && (
                      <div className="mt-3 rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-2 py-1.5 text-ui-body text-zinc-900">
                        Unresolved: {preview.unresolvedVariables.join(", ")}
                      </div>
                    )}
                  </div>
                </CardBody>
              </Card>

              <Card>
                <CardBody className="p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="ui-label text-ink-secondary">Customer link</div>
                      <div className="mt-1 text-ui-body text-zinc-900">Create customer document</div>
                    </div>
                    <Button
                      size="sm"
                      onClick={createSigningLink}
                      disabled={createLinkBlocked({ saving, newMode, selectedCustomerId, templateKey: templateDraft.templateKey })}
                      title={templateDraft.templateKey === NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY ? "Issue this warranty from its pre-treat certificate in Projects" : undefined}
                    >
                      <Send size={14} className="mr-1.5" />
                      Create link
                    </Button>
                  </div>
                  <div className="grid gap-3">
                    <div className="grid gap-2">
                      <Field label="Customer">
                        <Input
                          value={customerQuery}
                          onChange={(event) => {
                            setCustomerQuery(event.target.value);
                            setSelectedCustomer(null);
                            setSendCustomerId("");
                          }}
                          placeholder="Search name, phone, email, or address"
                        />
                      </Field>
                      {selectedCustomer && (
                        <div className="flex items-start justify-between gap-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-2 py-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-ui-body font-medium text-zinc-900">
                              <UserRound size={14} />
                              <span className="truncate">{customerName(selectedCustomer)}</span>
                            </div>
                            <div className="mt-0.5 break-words text-ui-body text-ink-secondary">
                              {[selectedCustomer.address, selectedCustomer.phone, selectedCustomer.email].filter(Boolean).join(" · ")}
                            </div>
                          </div>
                          <Button variant="ghost"
                            type="button"
                            title="Clear selected customer"
                            aria-label="Clear selected customer"
                            onClick={() => {
                              setSelectedCustomer(null);
                              setSendCustomerId("");
                              setCustomerQuery("");
                            }}
                            className="shrink-0"
                          >
                            <X size={14} />
                          </Button>
                        </div>
                      )}
                      {!selectedCustomer && (customerResults.length > 0 || customerLoading) && (
                        <div className="rounded-xs border-hairline border-zinc-200 bg-white">
                          {renderWithDidYouMean(customerResults, (customer) => (
                            <Button variant="ghost"
                              key={customer.id}
                              type="button"
                              onClick={() => {
                                setSelectedCustomer(customer);
                                setSendCustomerId(customer.id);
                                setCustomerQuery(customerSearchLabel(customer));
                                setCustomerResults([]);
                              }}
                              className="h-auto w-full items-start justify-start whitespace-normal text-left"
                            >
                              <UserRound size={14} className="mt-0.5 flex-shrink-0 text-zinc-600" />
                              <span className="min-w-0">
                                <span className="block break-words text-ui-body font-medium text-zinc-900">{customerName(customer)}</span>
                                <span className="block break-words text-ui-body text-ink-secondary">
                                  {[customer.address, customer.phone, customer.email].filter(Boolean).join(" · ")}
                                </span>
                              </span>
                            </Button>
                          ))}
                          {customerLoading && (
                            <div className="px-2 py-2 text-ui-body text-ink-secondary">Searching customers...</div>
                          )}
                        </div>
                      )}
                      {customerSearchError && (
                        <ActionFeedback error onRetry={() => setCustomerSearchAttempt((attempt) => attempt + 1)}>{customerSearchError}</ActionFeedback>
                      )}
                      {!selectedCustomer && customerQuery.trim().length >= 2 && !customerLoading && !customerSearchError && customerResults.length === 0 && (
                        <div className="text-ui-body text-ink-secondary">No matching customers found.</div>
                      )}
                    </div>
                    <Field label="Property address (optional)">
                      <Input
                        value={sendPropertyAddress}
                        onChange={(event) => setSendPropertyAddress(event.target.value)}
                        placeholder="Overrides the customer's primary address on the document"
                      />
                    </Field>
                    <Field label="Values" help={issueFields.length ? `Fields this document takes from Values: ${issueFields.join(", ")}.` : undefined}>
                      <Textarea
                        value={sendValues}
                        onChange={(event) => setSendValues(event.target.value)}
                        placeholder={valuesExample(issueFields)}
                        className="min-h-32"
                      />
                    </Field>
                    <Checkbox label="Allow unresolved fields" checked={sendAllowUnresolved} onChange={(event) => setSendAllowUnresolved(event.target.checked)} />
                  </div>
                  {signingUrl && (
                    <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-2">
                      <div className="mb-2 flex items-center gap-2 text-ui-body font-medium text-zinc-900">
                        <Link2 size={14} />
                        {linkReadyLabel(signingLink)}
                      </div>
                      <div className="break-all text-ui-body leading-5 text-zinc-800">{signingUrl}</div>
                      <Button size="sm" variant="secondary" className="mt-2" onClick={copySigningUrl}>
                        <Copy size={14} className="mr-1.5" />
                        Copy
                      </Button>
                    </div>
                  )}
                </CardBody>
              </Card>

              <Card>
                <CardBody className="p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="ui-label text-ink-secondary">Bulk send guide</div>
                      <div className="mt-1 text-ui-body text-zinc-900">Preview audience and send</div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" onClick={runBulkPreview} disabled={!bulkEnabled || bulkBusy}>
                        <Eye size={14} className="mr-1.5" />
                        Preview
                      </Button>
                      <Button size="sm" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setConfirmBulkSend(true); }} disabled={!bulkEnabled || bulkBusy || !bulkPreview || bulkSendableCount <= 0}>
                        <Send size={14} className="mr-1.5" />
                        Send batch
                      </Button>
                    </div>
                  </div>

                  {!bulkEnabled ? (
                    <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-ui-body text-ink-secondary">
                      Select an active marketing or customer-guide template.
                    </div>
                  ) : (
                    <div className="grid gap-3">
                      <div className="grid gap-3 md:grid-cols-2">
                        <Field label="Audience">
                          <Select
                            value={bulkAudience}
                            onChange={(event) => {
                              const next = event.target.value;
                              setBulkAudience(next);
                              if (next === "active_lawn") setBulkGuideType("lawn");
                              if (next === "active_pest") setBulkGuideType("pest");
                              invalidateBulkPreview();
                            }}
                          >
                            {BULK_AUDIENCES.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </Select>
                        </Field>
                        <Field label="Guide type">
                          <Select
                            value={bulkGuideType}
                            onChange={(event) => {
                              setBulkGuideType(event.target.value);
                              invalidateBulkPreview();
                            }}
                          >
                            {BULK_GUIDE_TYPES.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </Select>
                        </Field>
                        <Field label="Delivery">
                          <Select
                            value={bulkChannel}
                            onChange={(event) => {
                              setBulkChannel(event.target.value);
                              invalidateBulkPreview();
                            }}
                          >
                            {BULK_CHANNELS.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </Select>
                        </Field>
                        <Field label="Batch limit">
                          <Input
                            type="number"
                            min="1"
                            max="250"
                            value={bulkLimit}
                            onChange={(event) => {
                              setBulkLimit(event.target.value);
                              invalidateBulkPreview();
                            }}
                          />
                        </Field>
                        <Field label="Search">
                          <Input
                            value={bulkSearch}
                            onChange={(event) => {
                              setBulkSearch(event.target.value);
                              invalidateBulkPreview();
                            }}
                            placeholder="Optional name, phone, email, address"
                          />
                        </Field>
                        <Field label="City">
                          <Input
                            value={bulkCity}
                            onChange={(event) => {
                              setBulkCity(event.target.value);
                              invalidateBulkPreview();
                            }}
                            placeholder="Optional city"
                          />
                        </Field>
                        <Field label="Days">
                          <Input
                            type="number"
                            min="1"
                            max="365"
                            value={bulkDays}
                            onChange={(event) => {
                              setBulkDays(event.target.value);
                              invalidateBulkPreview();
                            }}
                          />
                        </Field>
                        <Field label="Skip duplicate days">
                          <Input
                            type="number"
                            min="0"
                            max="365"
                            value={bulkSkipRecentDays}
                            onChange={(event) => {
                              setBulkSkipRecentDays(event.target.value);
                              invalidateBulkPreview();
                            }}
                          />
                        </Field>
                      </div>

                      {bulkPreview && (
                        <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
                          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                            <div className="rounded-xs border-hairline border-zinc-200 bg-white px-2 py-2">
                              <div className="ui-label text-ink-secondary">Matched</div>
                              <div className="u-nums mt-1 text-18 font-medium text-zinc-900">{numberLabel(bulkPreview.counts?.matched)}</div>
                            </div>
                            <div className="rounded-xs border-hairline border-zinc-200 bg-white px-2 py-2">
                              <div className="ui-label text-ink-secondary">Sendable</div>
                              <div className="u-nums mt-1 text-18 font-medium text-zinc-900">{numberLabel(bulkPreview.counts?.sendable)}</div>
                            </div>
                            <div className="rounded-xs border-hairline border-zinc-200 bg-white px-2 py-2">
                              <div className="ui-label text-ink-secondary">Duplicates</div>
                              <div className="u-nums mt-1 text-18 font-medium text-zinc-900">{numberLabel(bulkPreview.counts?.duplicateSkipped)}</div>
                            </div>
                            <div className="rounded-xs border-hairline border-zinc-200 bg-white px-2 py-2">
                              <div className="ui-label text-ink-secondary">Products</div>
                              <div className="u-nums mt-1 text-18 font-medium text-zinc-900">{numberLabel(bulkPreview.productGuide?.productCount)}</div>
                            </div>
                          </div>
                          {bulkPreview.counts?.capped && (
                            <div className="mt-2 rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-2 py-1.5 text-ui-body text-zinc-900">
                              Preview is capped by the batch limit.
                            </div>
                          )}
                          <div className="mt-3 grid gap-2">
                            {(bulkPreview.sampleCustomers || []).slice(0, 6).map((customer) => (
                              <div key={customer.id} className="flex items-start justify-between gap-2 border-b-hairline border-zinc-200 pb-2 text-ui-body last:border-b-0 last:pb-0">
                                <div className="min-w-0">
                                  <div className="truncate font-medium text-zinc-900">{customer.name}</div>
                                  <div className="break-words text-ui-body text-ink-secondary">
                                    {[customer.address, customer.phone, customer.email].filter(Boolean).join(" · ")}
                                  </div>
                                </div>
                                {customer.duplicateContractId && (
                                  <span className="flex-shrink-0 rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-1.5 py-0.5 text-ui-body  text-zinc-900">
                                    duplicate
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {bulkResult && (
                        <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3 text-ui-body text-zinc-900">
                          <div className="font-medium">Batch result</div>
                          <div className="mt-1">
                            Created {numberLabel(bulkResult.summary?.created)} documents, sent {numberLabel(bulkResult.summary?.sentSms)} SMS.
                          </div>
                          {(bulkResult.summary?.failed || bulkResult.summary?.skippedMissingContact || bulkResult.summary?.skippedDuplicate) ? (
                            <div className="mt-1">
                              Failed {numberLabel(bulkResult.summary?.failed)}, missing contact {numberLabel(bulkResult.summary?.skippedMissingContact)}, duplicate skipped {numberLabel(bulkResult.summary?.skippedDuplicate)}.
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}
                </CardBody>
              </Card>
            </div>
          </div>
        </div>
      </div>
      <Dialog open={confirmBulkSend} onClose={() => setConfirmBulkSend(false)} size="sm">
        <DialogHeader><DialogTitle>Send batch</DialogTitle></DialogHeader>
        <DialogBody>Send {templateDraft.name} to {numberLabel(bulkSendableCount)} customer{bulkSendableCount === 1 ? "" : "s"}?</DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setConfirmBulkSend(false)}>Cancel</Button>
          <Button onClick={sendBulkGuide} disabled={bulkBusy}>Send batch</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
