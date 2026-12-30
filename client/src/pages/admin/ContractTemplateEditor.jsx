import { ArrowLeft, CheckCircle2, Eye, Save, Send } from "lucide-react";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  SearchInput,
  Select,
  SwitchRow,
  Textarea,
} from "../../components/ui";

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

function csvFromArray(value) {
  return Array.isArray(value) ? value.join(", ") : "";
}

function arrayFromCsv(value) {
  return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

function numberLabel(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n.toLocaleString() : "0";
}

function TemplateMetadataCard({ newMode, templateDraft, updateTemplate }) {
  return (
    <Card>
      <CardBody className="p-4">
        <div className="mb-3">
          <div className="ui-label text-ink-secondary">Template details</div>
          <div className="mt-1 text-16 font-medium text-zinc-900">
            {newMode ? "New document template" : templateDraft.name || "Select a template"}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Field label="Template key" className="col-span-2 md:col-span-1">
            <Input value={templateDraft.templateKey || ""} disabled={!newMode} onChange={(event) => updateTemplate("templateKey", event.target.value)} placeholder="service_agreement.residential" />
          </Field>
          <Field label="Name" className="col-span-2 md:col-span-1">
            <Input value={templateDraft.name || ""} onChange={(event) => updateTemplate("name", event.target.value)} />
          </Field>
          <Field label="Category" className="col-span-2 md:col-span-1">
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
          <Field label="Status" className="col-span-2 md:col-span-1">
            <Select value={templateDraft.status || "active"} onChange={(event) => updateTemplate("status", event.target.value)}>
              <option value="active">Active</option>
              <option value="draft">Draft</option>
              <option value="paused">Paused</option>
              <option value="archived">Archived</option>
            </Select>
          </Field>
        </div>

        <div className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr_220px] md:items-end">
          <Field label="Description">
            <Input value={templateDraft.description || ""} onChange={(event) => updateTemplate("description", event.target.value)} />
          </Field>
          <Field label="Tags">
            <Input value={csvFromArray(templateDraft.tags)} onChange={(event) => updateTemplate("tags", arrayFromCsv(event.target.value))} />
          </Field>
          <SwitchRow label="Requires e-sign" checked={templateDraft.requiresSignature !== false} onChange={(on) => updateTemplate("requiresSignature", on)} />
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3">
          <Field label="Default delivery">
            <Select value={templateDraft.defaultDeliveryChannel || "email"} onChange={(event) => updateTemplate("defaultDeliveryChannel", event.target.value)}>
              <option value="email">Email</option>
              <option value="sms">SMS</option>
              <option value="both">Email + SMS</option>
            </Select>
          </Field>
          <Field label="Expires after days">
            <Input type="number" min="1" max="14" value={templateDraft.expireAfterDays || 14} onChange={(event) => updateTemplate("expireAfterDays", event.target.value)} />
          </Field>
          <Field label="Reminder days" className="col-span-2 md:col-span-1">
            <Input value={csvFromArray(templateDraft.reminderScheduleDays || [])} onChange={(event) => updateTemplate("reminderScheduleDays", arrayFromCsv(event.target.value))} placeholder="1, 3, -1" />
          </Field>
        </div>
      </CardBody>
    </Card>
  );
}

function TemplateVersionCard({ newMode, activeVersion, versionDraft, variableList, saving, updateVersion, runPreview }) {
  return (
    <Card>
      <CardBody className="p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="ui-label text-ink-secondary">Active version</div>
            <div className="mt-1 text-ui-body text-zinc-900">
              {activeVersion ? `Version ${activeVersion.versionNumber}` : newMode ? "Draft version" : "No active version"}
            </div>
          </div>
          <Button type="button" size="sm" onClick={runPreview} disabled={saving} className="min-h-[44px]">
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
              className="min-h-[300px]"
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
              <span key={variable} className="inline-flex min-h-7 items-center rounded-xs border-hairline border-zinc-200 bg-white px-2 text-ui-body text-zinc-800">
                {variable}
              </span>
            ))}
            {!variableList.length && <span className="text-ui-body text-ink-secondary">No merge fields.</span>}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

function TemplatePreviewCard({ previewContext, setPreviewContext, preview, versionTitle }) {
  return (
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
          aria-label="Preview context"
          className="min-h-36"
        />
        <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
          <div className="text-14 font-medium text-zinc-900">{preview?.title || versionTitle || "Preview"}</div>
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
  );
}

function BulkPreviewSummary({ preview }) {
  if (!preview) return null;
  return (
    <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {[
          ["Matched", preview.counts?.matched],
          ["Sendable", preview.counts?.sendable],
          ["Duplicates", preview.counts?.duplicateSkipped],
          ["Products", preview.productGuide?.productCount],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xs border-hairline border-zinc-200 bg-white px-2 py-2">
            <div className="ui-label text-ink-secondary">{label}</div>
            <div className="u-nums mt-1 text-18 font-medium text-zinc-900">{numberLabel(value)}</div>
          </div>
        ))}
      </div>
      {preview.counts?.capped && (
        <div className="mt-2 rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-2 py-1.5 text-ui-body text-zinc-900">
          Preview is capped by the batch limit.
        </div>
      )}
      <div className="mt-3 grid gap-2">
        {(preview.sampleCustomers || []).slice(0, 6).map((customer) => (
          <div key={customer.id} className="flex items-start justify-between gap-2 border-b-hairline border-zinc-200 pb-2 text-ui-body last:border-b-0 last:pb-0">
            <div className="min-w-0">
              <div className="truncate font-medium text-zinc-900">{customer.name}</div>
              <div className="break-words text-ui-body text-ink-secondary">
                {[customer.address, customer.phone, customer.email].filter(Boolean).join(" · ")}
              </div>
            </div>
            {customer.duplicateContractId && (
              <span className="shrink-0 rounded-xs border-hairline border-zinc-300 bg-zinc-50 px-1.5 py-0.5 text-ui-body text-zinc-900">
                duplicate
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function BulkResultSummary({ result }) {
  if (!result) return null;
  const summary = result.summary || {};
  const hasSkipsOrFailures = Boolean(summary.failed || summary.skippedMissingContact || summary.skippedDuplicate);
  return (
    <div className="mt-3 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3 text-ui-body text-zinc-900">
      <div className="font-medium">Batch result</div>
      <div className="mt-1">
        Created {numberLabel(summary.created)} documents, sent {numberLabel(summary.sentSms)} SMS.
      </div>
      {hasSkipsOrFailures && (
        <div className="mt-1">
          Failed {numberLabel(summary.failed)}, missing contact {numberLabel(summary.skippedMissingContact)}, duplicate skipped {numberLabel(summary.skippedDuplicate)}.
        </div>
      )}
    </div>
  );
}

function BulkSendGuideCard({ bulk }) {
  if (!bulk.enabled) return null;
  return (
    <Card>
      <CardBody className="p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="ui-label text-ink-secondary">Bulk send guide</div>
            <div className="mt-1 text-ui-body text-zinc-900">Preview audience and send</div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={bulk.runPreview} disabled={bulk.busy} className="min-h-[44px]">
              <Eye size={14} className="mr-1.5" />
              Preview
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                bulk.setConfirmOpen(true);
              }}
              disabled={bulk.busy || !bulk.preview || bulk.sendableCount <= 0}
              className="min-h-[44px]"
            >
              <Send size={14} className="mr-1.5" />
              Send batch
            </Button>
          </div>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Audience">
            <Select value={bulk.audience} onChange={(event) => bulk.onAudienceChange(event.target.value)}>
              {BULK_AUDIENCES.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Guide type">
            <Select value={bulk.guideType} onChange={(event) => bulk.onGuideTypeChange(event.target.value)}>
              {BULK_GUIDE_TYPES.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Delivery">
            <Select value={bulk.channel} onChange={(event) => bulk.onChannelChange(event.target.value)}>
              {BULK_CHANNELS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Batch limit">
            <Input type="number" min="1" max="250" value={bulk.limit} onChange={(event) => bulk.onLimitChange(event.target.value)} />
          </Field>
          <Field label="Search">
            <SearchInput value={bulk.search} onChange={(event) => bulk.onSearchChange(event.target.value)} />
          </Field>
          <Field label="City">
            <Input value={bulk.city} onChange={(event) => bulk.onCityChange(event.target.value)} placeholder="Optional city" />
          </Field>
          <Field label="Days">
            <Input type="number" min="1" max="365" value={bulk.days} onChange={(event) => bulk.onDaysChange(event.target.value)} />
          </Field>
          <Field label="Skip duplicate days">
            <Input type="number" min="0" max="365" value={bulk.skipRecentDays} onChange={(event) => bulk.onSkipRecentDaysChange(event.target.value)} />
          </Field>
        </div>

        <BulkPreviewSummary preview={bulk.preview} />
        <BulkResultSummary result={bulk.result} />
      </CardBody>
    </Card>
  );
}

export default function ContractTemplateEditor({
  newMode,
  templateDraft,
  versionDraft,
  activeVersion,
  variableList,
  saving,
  error,
  toast,
  previewContext,
  setPreviewContext,
  preview,
  updateTemplate,
  updateVersion,
  saveTemplate,
  saveVersion,
  runPreview,
  onClose,
  bulk,
}) {
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onClose} className="-ml-2 min-h-[44px] px-2 text-ui-body">
          <ArrowLeft size={16} className="mr-1.5" />
          Back
        </Button>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={saveTemplate} disabled={saving} className="min-h-[44px]">
            <Save size={14} className="mr-1.5" />
            Save metadata
          </Button>
          <Button type="button" size="sm" onClick={saveVersion} disabled={saving} className="min-h-[44px]">
            <CheckCircle2 size={14} className="mr-1.5" />
            {newMode ? "Create" : "Publish version"}
          </Button>
        </div>
      </div>

      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {toast && <ActionFeedback>{toast}</ActionFeedback>}

      <TemplateMetadataCard newMode={newMode} templateDraft={templateDraft} updateTemplate={updateTemplate} />

      <div className="grid gap-4 2xl:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
        <TemplateVersionCard
          newMode={newMode}
          activeVersion={activeVersion}
          versionDraft={versionDraft}
          variableList={variableList}
          saving={saving}
          updateVersion={updateVersion}
          runPreview={runPreview}
        />
        <div className="space-y-4">
          <TemplatePreviewCard
            previewContext={previewContext}
            setPreviewContext={setPreviewContext}
            preview={preview}
            versionTitle={versionDraft.title}
          />
          <BulkSendGuideCard bulk={bulk} />
        </div>
      </div>

      <Dialog open={bulk.confirmOpen} onClose={() => bulk.setConfirmOpen(false)} size="sm">
        <DialogHeader><DialogTitle>Send batch</DialogTitle></DialogHeader>
        <DialogBody>
          Send {templateDraft.name} to {numberLabel(bulk.sendableCount)} customer{bulk.sendableCount === 1 ? "" : "s"}?
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => bulk.setConfirmOpen(false)}>Cancel</Button>
          <Button onClick={bulk.sendBatch} disabled={bulk.busy}>Send batch</Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
