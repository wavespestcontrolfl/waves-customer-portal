// admin-ui-standard: v1
import ActionSlider from "../../components/admin/ActionSlider";
import { categoryLabel } from "./SmsTemplateList";
import { Badge, Button, Card, CardBody, CardHeader, CardTitle, Input, Select, Tab, TabList, TabPanel, Tabs, Textarea } from "../../components/ui";

export function asArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function Field({ id, label, children }) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-14 text-ink-secondary">{label}</label>
      {children}
    </div>
  );
}

export const blockWord = (type) => (type === "cta" ? "Button" : categoryLabel(type));

const TABS = [["write", "Write"], ["preview", "Preview"], ["settings", "Settings"]];

// One template in three tabs. A tab that holds unsaved work says so while another is open.
export function EmailTemplateTabs({ tab, onTab, unsaved, write, preview, settings }) {
  const panels = { write, preview, settings };
  return (
    <Tabs value={tab} onValueChange={onTab} variant="section">
      <TabList scrollable aria-label="Email template sections">
        {TABS.map(([key, label]) => (
          <Tab key={key} value={key}>
            <span className="inline-flex items-center gap-2">
              {label}
              {unsaved[key] ? <Badge tone="strong">Not saved</Badge> : null}
            </span>
          </Tab>
        ))}
      </TabList>
      {TABS.map(([key]) => <TabPanel key={key} value={key}>{panels[key]}</TabPanel>)}
    </Tabs>
  );
}

function blockText(block) {
  if (block.type === "details") return asArray(block.rows).map((r) => `${r.label}: ${r.value}`).join("\n");
  if (block.type === "cta") return `${block.label} -> ${block.url_variable}`;
  return block.type === "list" ? asArray(block.items).join("\n") : block.content;
}

// `children` is the block editor, shown for a draft.
export function EmailWritePane({ versions, versionId, onVersion, variables, draft, canEdit, onDraft, children }) {
  return (
    <div className="space-y-4">
      <Field id="email-template-version" label="Version">
        <Select id="email-template-version" value={versionId || ""} onChange={(e) => onVersion(e.target.value)}>
          {versions.map((v) => <option key={v.id} value={v.id}>v{v.version_number} - {v.status}</option>)}
        </Select>
      </Field>
      {draft ? (
        <>
          <Field id="email-template-subject" label="Subject">
            <Input id="email-template-subject" value={draft.subject} disabled={!canEdit} onChange={(e) => onDraft({ ...draft, subject: e.target.value })} />
          </Field>
          <Field id="email-template-preview-text" label="Preview text">
            <Input id="email-template-preview-text" value={draft.previewText} disabled={!canEdit} onChange={(e) => onDraft({ ...draft, previewText: e.target.value })} />
          </Field>
          <div>
            <div className="mb-1 text-14 text-ink-secondary">Allowed variables</div>
            <div className="flex flex-wrap gap-1">
              {variables.map((v) => <Badge key={v} tone="neutral">{`{{${v}}}`}</Badge>)}
            </div>
          </div>
          <div>
            <div className="mb-2 flex items-center justify-between gap-3 text-14 text-ink-secondary">
              Body
              {canEdit ? null : <span>Create a draft to edit</span>}
            </div>
            {canEdit ? children : (
              <div className="divide-x-0 divide-y divide-solid divide-zinc-200">
                {draft.blocks.map((block, index) => (
                  <div key={index} className="py-3 text-14 text-ink-secondary">
                    <Badge tone="neutral">{blockWord(block.type)}</Badge>
                    <div className="mt-2 whitespace-pre-wrap">{blockText(block)}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function AudienceCheck({ value, onChange, result }) {
  return (
    <div className="space-y-2">
      <Field id="email-audience-appointment" label="Appointment ID for an audience check (optional)">
        <Input id="email-audience-appointment" value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
      {result ? (
        <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3 text-14 text-ink-secondary" role="status">
          {result.applies
            ? <p>Before audience expansion: {result.before ? "Yes" : "No"}. After: {result.after ? "Yes" : "No"}.</p>
            : <p>This appointment’s audience is unchanged.</p>}
          <p>Email gate: {result.gateEnabled ? "Enabled" : "Off"}.</p>
          <p className="mt-2">{result.note}</p>
        </div>
      ) : null}
    </div>
  );
}

// The email as a customer would see it. An empty sandbox lets it draw but not run
// scripts or navigate in the admin origin, whatever the template links to.
export function RenderedEmail({ preview }) {
  return (
    <Card>
      <CardHeader><CardTitle>Rendered email</CardTitle></CardHeader>
      <CardBody>
        {preview ? (
          <div className="space-y-3">
            <div>
              <div className="text-14 text-ink-secondary">Subject</div>
              <div className="text-14 font-medium text-ink-primary">{preview.subject}</div>
            </div>
            <iframe title="Email preview" srcDoc={preview.html} sandbox="" className="h-[520px] w-full rounded-sm border-hairline border-zinc-200 bg-white" />
          </div>
        ) : <p className="py-8 text-center text-14 text-ink-secondary">Choose Preview above to see the email.</p>}
      </CardBody>
    </Card>
  );
}

export function SampleDataCard({ samples, sample, onSample, name, onName, payload, onPayload, disabled, actions, audience, test }) {
  return (
    <Card>
      <CardHeader><CardTitle>Sample data</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="email-sample" label="Sample">
            <Select id="email-sample" value={sample?.id || ""} onChange={(e) => onSample(e.target.value)}>
              {samples.length ? null : <option value="">No sample data</option>}
              {samples.map((s) => <option key={s.id} value={s.id}>{s.name}{s.is_default ? " (default)" : ""}</option>)}
            </Select>
          </Field>
          <Field id="email-sample-name" label="Name">
            <Input id="email-sample-name" value={name} onChange={(e) => onName(e.target.value)} />
          </Field>
        </div>
        <Field id="email-sample-values" label="Values">
          <Textarea id="email-sample-values" rows={8} value={payload} onChange={(e) => onPayload(e.target.value)} className="text-16 tabular-nums" />
        </Field>
        <ActionSlider
          label="Sample data actions"
          className="u-scroll-strip -m-1 max-w-full p-1"
          actions={[
            { key: "save", label: "Save sample", onClick: actions.save, disabled },
            { key: "new", label: "New sample", onClick: actions.create, disabled },
            !sample?.is_default && { key: "default", label: "Set default", onClick: actions.setDefault, disabled: disabled || !sample },
            { key: "delete", label: "Delete sample", quiet: true, onClick: actions.remove, disabled: disabled || !sample || samples.length <= 1 },
          ]}
        />
        {audience ? <AudienceCheck {...audience} /> : null}
        <div className="flex flex-wrap items-end gap-2">
          <Field id="email-test-address" label="Send a test to">
            <Input id="email-test-address" type="email" value={test.email} onChange={(e) => test.onEmail(e.target.value)} />
          </Field>
          <Button variant="primary" onClick={test.send} disabled={disabled}>Send test</Button>
        </div>
      </CardBody>
    </Card>
  );
}
