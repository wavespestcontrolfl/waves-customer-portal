// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { MobileCreateAction, MobileInlineFormReveal } from "../../components/admin/AdminMobileActionSlot";
import {
  ActionFeedback, Badge, Button, Card, CardBody, Field, Input, Select, Textarea, UiSurface,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { etDateString, formatETDate, formatETDateOnly, formatETTime } from "../../lib/timezone";
import { ITEM_BY_KEY, STATUS_LABEL, SIGN_OFF_REFUSAL, LIMIT_DOLLAR_KEYS, WORKERS_COMP_VALUES, PUBLIC_OR_PRIVATE, REFERENCE_DETAIL_KEYS } from "@bid-kit-catalog";
import { requestReason } from "../../lib/requestReason";

// Bid kit (admin only). The papers and facts every government bid asks for. Nothing here is public and
// nothing is sent to anyone. A status comes from the server; a sign-off belongs to the version of the item you looked at,
// and any edit to the item clears it. Every write carries the version the page loaded; when the server says the item
// changed (409) the open editors close and the list is read again. No AI anywhere.

const STATUS_TONE = {
  ready: "strong", expiring: "strong", missing: "alert", expired: "alert", needs_expiry: "warn", needs_permission: "warn", unattested: "warn",
};
const LIMIT_LABEL = {
  glEachOccurrence: "General liability, each occurrence", glAggregate: "General liability, aggregate", productsCompletedOps: "Products and completed operations",
  autoCombinedSingle: "Auto, combined single limit", employersLiability: "Employer’s liability", umbrella: "Umbrella", pollution: "Pollution",
};
const DETAIL_LABEL = {
  entity: "Entity", contactRole: "Contact role", phone: "Phone", email: "Email", contractPeriod: "Contract period", scope: "Scope of work", annualValue: "Annual value", publicOrPrivate: "Public or private",
};
const DETAIL_MAX_LENGTH = {
  entity: 200, contactRole: 120, phone: 40, email: 200, contractPeriod: 120, scope: 1000, annualValue: 40,
};
const INSURANCE_KEYS = ["insurance_certificate", "pollution_coverage"];
const ACCEPT = ".pdf,.png,.jpg,.jpeg,.docx,application/pdf,image/png,image/jpeg,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CONFLICT_MESSAGE = "Someone else changed this item. Here is the latest version; make your change again.";
const UNCONFIRMED_MESSAGE = "Could not confirm the save. The list below shows what the server has now.";
const NEW_REFERENCE = "new:add-reference"; // its own id: never the same as the empty reference row's
const NEW_CUSTOM = "new:custom";
// The two forms that add an item of their own, by the id they open under.
const NEW_ENTRIES = {
  [NEW_CUSTOM]: { item: { key: "custom", kind: "document", label: "", expires: true, why: "" }, row: null, status: "missing" },
  [NEW_REFERENCE]: { item: { ...ITEM_BY_KEY.reference }, row: null, status: "missing" },
};

// explicit: the server refused and nothing was written: a 4xx with the server's own error sentence, or a 5xx whose body
// says nothingSaved. Any other 5xx (the write may have committed before the failure) or a bare status from a proxy is not.
class ApiError extends Error {
  constructor(message, status, explicit = true) {
    super(message);
    this.status = status;
    this.explicit = explicit;
  }
}

async function api(path, options = {}) {
  const res = await adminFetch(`/admin/bid-kit${path}`, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(requestReason(body.error, res.status, options?.method), res.status, Boolean(body.error) && (res.status < 500 || body.nothingSaved === true));
  return body;
}

// The writes. Each one carries the version of the row the page loaded, so a stale page is refused by the server.
const patchItem = (row, body) => api(`/${row.id}`, { method: "PATCH", body: { ...body, expected_updated_at: row.updated_at } });
const createItem = (item, body, kind) => {
  const create = { kind: kind || item.kind, item_key: item.key, ...body };
  if (item.key !== "custom") delete create.label;
  return api("/", { method: "POST", body: create });
};
const archiveItem = (row) => api(`/${row.id}?expected_updated_at=${encodeURIComponent(row.updated_at)}`, { method: "DELETE" });
const signOffItem = (row) => api(`/${row.id}/attest`, { method: "POST", body: { expected_updated_at: row.updated_at } });
const fetchFileLink = (row) => api(`/${row.id}/file`);
const sendFile = (row, file) => {
  const form = new FormData();
  form.append("expected_updated_at", row.updated_at);
  form.append("file", file);
  return api(`/${row.id}/file`, { method: "POST", body: form });
};
// A file for an item with no row yet gets a blank row first, so the file has a place to live. That row is never removed
// automatically: after a failure the page reads the list again, the row shows as missing (which is true) with the error
// beside it, and a retry uploads to that same row. Archiving it here could hit a row another admin just updated, or one
// whose upload did succeed with the answer lost.
async function uploadFor(entry, file) {
  if (entry.row) return sendFile(entry.row, file);
  const { item: created } = await createItem(entry.item, {});
  try {
    return await sendFile(created, file);
  } catch (err) {
    err.note = "The item was added without a file. Upload again, or archive it.";
    throw err;
  }
}

// A calendar date (checked, expires, permission) is a plain day with no time zone.
const dateText = (value) => (value ? formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" }) : "");
// A timestamp (the sign-off) is an instant: it is shown in Eastern time with the zone named, so a sign-off late in the evening
// does not show the next day's date.
const instantText = (value) => {
  if (!value) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  return `${formatETDate(at, { month: "short", day: "numeric", year: "numeric" })} at ${formatETTime(at)} ET`;
};
// Today in Eastern time as YYYY-MM-DD: the latest day a check or a permission can carry.
const todayET = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

// The server's items laid over the catalog: one entry per catalog item and row, or one empty entry for an item with no
// row yet. A row with item_key "custom" goes to the last section.
export function buildEntries(sections, items) {
  const live = items.filter((row) => !row.archived_at);
  const out = sections.map((section) => ({
    key: section.key,
    label: section.label,
    entries: section.items.flatMap((item) => {
      const mine = live.filter((row) => row.item_key === item.key && row.kind === item.kind);
      return mine.length ? mine.map((row) => ({ item, row, status: row.status })) : [{ item, row: null, status: "missing" }];
    }),
  }));
  const customs = live.filter((row) => row.item_key === "custom");
  if (customs.length) {
    out.push({
      key: "other",
      label: "Other",
      entries: customs.map((row) => ({ item: { key: "custom", kind: row.kind, label: row.label, expires: false, why: "" }, row, status: row.status })),
    });
  }
  return out;
}

export function StatusChip({ status }) {
  return <Badge tone={STATUS_TONE[status] || "neutral"}>{STATUS_LABEL[status] || status}</Badge>;
}

function CopyButton({ text, label }) {
  const [done, setDone] = useState(false);
  // "Copied" clears itself after a moment. That timer stops with the button: one that fired after
  // the page was gone set state on nothing, and in a test run it crashed the whole job.
  const reset = useRef(null);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; clearTimeout(reset.current); };
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      if (gone.current) return; // the button went away while the copy was on its way
      setDone(true);
      clearTimeout(reset.current);
      reset.current = setTimeout(() => setDone(false), 1500);
    } catch {
      setDone(false);
    }
  };
  return <Button size="sm" onClick={copy} aria-label={`Copy ${label}`}>{done ? "Copied" : "Copy"}</Button>;
}

// One value to copy into an agency form: its name over the value on a phone, side by side on a desktop.
function CopyRow({ label, value, copy = value, copyLabel = label, children }) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 text-ui-body">
      <div className="min-w-0 md:grid md:grid-cols-[14rem_minmax(0,1fr)] md:gap-3">
        <div className="text-ink-secondary">{label}</div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="min-w-0 break-words font-medium text-zinc-900">{value}</span>
          {children}
        </div>
      </div>
      <CopyButton text={copy} label={copyLabel} />
    </li>
  );
}

function CopyCard({ title, tone = "text-zinc-900", children }) {
  return (
    <Card>
      <CardBody>
        <h2 className={`mb-3 text-ui-body font-medium ${tone}`}>{title}</h2>
        <ul className="m-0 grid list-none gap-3 p-0">{children}</ul>
      </CardBody>
    </Card>
  );
}

const factRows = (facts) => facts.map((fact, index) => <CopyRow key={`${fact.key}-${index}`} label={fact.label} value={fact.value} />);

function DocumentRows({ doc }) {
  const status = doc.status !== "ready" && <StatusChip status={doc.status} />;
  return (
    <>
      {doc.number && <CopyRow label={doc.label} value={doc.number} copyLabel={`${doc.label} number`}>{status}</CopyRow>}
      {doc.expiresOn && <CopyRow label={`${doc.label}, expires`} value={dateText(doc.expiresOn)} copy={doc.expiresOn} copyLabel={`${doc.label} expiry date`}>{!doc.number && status}</CopyRow>}
    </>
  );
}

function FactsSheet() {
  const [state, setState] = useState({ loading: true, error: "", data: null });
  const live = useRef(true);
  const load = useCallback(() => api("/facts-sheet")
    .then((data) => live.current && setState({ loading: false, error: "", data }))
    .catch((err) => live.current && setState({ loading: false, error: err.message, data: null })), []);
  useEffect(() => {
    live.current = true;
    load();
    return () => { live.current = false; };
  }, [load]);
  useDayRollover(state.data && state.data.today, load);
  if (state.loading) return <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">Loading facts…</div>;
  if (state.error) return <ActionFeedback error onRetry={load}>{state.error}</ActionFeedback>;
  // A fact with no value has nothing to copy: the checklist is where it reads Missing. The facts nobody signed off sit
  // together under one heading instead of each saying so.
  const facts = state.data.facts.filter((fact) => fact.value);
  const signed = facts.filter((fact) => fact.signedOff);
  const unsigned = facts.filter((fact) => !fact.signedOff);
  return (
    <div className="grid gap-4">
      {signed.length > 0 && <CopyCard title="Company">{factRows(signed)}</CopyCard>}
      {unsigned.length > 0 && <CopyCard title="Not signed off" tone="text-warn-fg">{factRows(unsigned)}</CopyCard>}
      {state.data.documents.length > 0 && (
        <CopyCard title="Papers">{state.data.documents.map((doc, index) => <DocumentRows key={`${doc.key}-${index}`} doc={doc} />)}</CopyCard>
      )}
    </div>
  );
}

// ---- the editor ----

function initialForm({ item, row }) {
  const r = row || {};
  return {
    label: r.label || (item.key === "custom" ? "" : item.label),
    kind: r.kind || item.kind,
    value: r.value || "",
    source: r.source_document || "",
    checkedOn: r.checked_on || "",
    expiresOn: r.expires_on || "",
    permissionOn: r.permission_on || "",
    limits: Object.fromEntries([...LIMIT_DOLLAR_KEYS, "workersComp"].map((key) => [key, (r.limits || {})[key] ?? ""])),
    details: Object.fromEntries(REFERENCE_DETAIL_KEYS.map((key) => [key, (r.details || {})[key] ?? ""])),
  };
}

// Which fields the form shows for the kind in the form (a custom item's kind can change while it is being added).
function fieldsFor(kind, entry) {
  const { item, row } = entry;
  const isCustom = item.key === "custom";
  const isDocument = kind === "document";
  return {
    isReference: kind === "reference",
    showValue: kind !== "reference",
    showExpiry: (isDocument && (isCustom || Boolean(item.expires))) || Boolean(row && row.expires_on),
    showLimits: isDocument && (isCustom || INSURANCE_KEYS.includes(item.key)),
  };
}

// The limits as whole dollars, or the sentence that says which one is wrong.
function parseLimits(limits) {
  const out = {};
  for (const key of LIMIT_DOLLAR_KEYS) {
    const text = String(limits[key]).replace(/[$,\s]/g, "");
    if (text === "") continue;
    if (!/^\d+$/.test(text)) return { problem: `${LIMIT_LABEL[key]} must be a whole number of dollars` };
    out[key] = Number(text);
  }
  if (limits.workersComp) out.workersComp = limits.workersComp;
  return { limits: Object.keys(out).length ? out : null };
}

// What the form sends: only the fields shown for its kind.
function buildBody(form, shown, isCustom) {
  const body = { source_document: form.source, checked_on: form.checkedOn || null };
  if (shown.showValue) body.value = form.value;
  if (isCustom) body.label = form.label;
  if (shown.showExpiry) body.expires_on = form.expiresOn || null;
  if (shown.isReference) {
    body.permission_on = form.permissionOn || null;
    body.details = Object.fromEntries(Object.entries(form.details).filter(([, entry]) => entry !== ""));
  }
  if (!shown.showLimits) return { body };
  const parsed = parseLimits(form.limits);
  if (parsed.problem) return { problem: parsed.problem };
  body.limits = parsed.limits;
  return { body };
}

function CustomFields({ form, set, canPickKind }) {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <Field id="kit-label" label="Name"><Input value={form.label} maxLength={200} onChange={(event) => set("label", event.target.value)} /></Field>
      {canPickKind && (
        <Field id="kit-kind" label="Type">
          <Select value={form.kind} onChange={(event) => set("kind", event.target.value)}>
            <option value="document">Document</option>
            <option value="fact">Fact</option>
            <option value="reference">Reference</option>
          </Select>
        </Field>
      )}
    </div>
  );
}

function ValueField({ form, set }) {
  const isFact = form.kind === "fact";
  return (
    <Field id="kit-value" label={isFact ? "Value" : "Number or note"} help={isFact ? undefined : "Never type a tax ID or Social Security number here."}>
      {isFact
        ? <Textarea rows={2} maxLength={2000} value={form.value} onChange={(event) => set("value", event.target.value)} />
        : <Input value={form.value} maxLength={2000} onChange={(event) => set("value", event.target.value)} />}
    </Field>
  );
}

function DateFields({ form, set, shown }) {
  return (
    <div className="grid gap-3 md:grid-cols-3">
      <Field id="kit-source" label="Source document"><Input value={form.source} maxLength={500} onChange={(event) => set("source", event.target.value)} /></Field>
      <Field id="kit-checked" label="Checked on"><Input type="date" max={todayET()} value={form.checkedOn} onChange={(event) => set("checkedOn", event.target.value)} /></Field>
      {shown.showExpiry && <Field id="kit-expires" label="Expires on"><Input type="date" value={form.expiresOn} onChange={(event) => set("expiresOn", event.target.value)} /></Field>}
      {shown.isReference && <Field id="kit-permission" label="Permission given on"><Input type="date" max={todayET()} value={form.permissionOn} onChange={(event) => set("permissionOn", event.target.value)} /></Field>}
    </div>
  );
}

function LimitsFields({ form, setNested }) {
  return (
    <fieldset className="m-0 grid min-w-0 border-0 p-0 gap-3 md:grid-cols-3">
      <legend className="mb-1 text-ui-body font-medium text-zinc-900">Limits (whole dollars)</legend>
      {LIMIT_DOLLAR_KEYS.map((key) => (
        <Field key={key} id={`kit-limit-${key}`} label={LIMIT_LABEL[key]}>
          <Input inputMode="numeric" value={form.limits[key]} onChange={(event) => setNested("limits", key, event.target.value)} />
        </Field>
      ))}
      <Field id="kit-limit-workersComp" label="Workers’ compensation">
        <Select value={form.limits.workersComp} onChange={(event) => setNested("limits", "workersComp", event.target.value)}>
          <option value="">Not set</option>
          {WORKERS_COMP_VALUES.map((entry) => <option key={entry} value={entry}>{entry === "statutory" ? "Statutory" : "Exempt"}</option>)}
        </Select>
      </Field>
    </fieldset>
  );
}

function ReferenceFields({ form, setNested }) {
  return (
    <fieldset className="m-0 grid min-w-0 border-0 p-0 gap-3 md:grid-cols-2">
      <legend className="mb-1 text-ui-body font-medium text-zinc-900">Reference details</legend>
      {REFERENCE_DETAIL_KEYS.map((key) => (
        <Field key={key} id={`kit-detail-${key}`} label={DETAIL_LABEL[key]}>
          {key === "publicOrPrivate" ? (
            <Select value={form.details[key]} onChange={(event) => setNested("details", key, event.target.value)}>
              <option value="">Not set</option>
              {PUBLIC_OR_PRIVATE.map((entry) => <option key={entry} value={entry}>{entry === "public" ? "Public" : "Private"}</option>)}
            </Select>
          ) : <Input maxLength={DETAIL_MAX_LENGTH[key]} value={form.details[key]} onChange={(event) => setNested("details", key, event.target.value)} />}
        </Field>
      ))}
    </fieldset>
  );
}

// The editor for one entry: a new row (POST) or a saved one (PATCH, fenced on the version the page loaded).
function Editor({ entry, busy, onSave, onArchive, onCancel, onDirtyChange }) {
  const { item, row } = entry;
  const isCustom = item.key === "custom";
  const initialSnapshot = useMemo(() => JSON.stringify(initialForm(entry)), [entry]);
  const [form, setForm] = useState(() => initialForm(entry));
  const [problem, setProblem] = useState("");
  const shown = fieldsFor(form.kind, entry);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const setNested = (group, key, value) => setForm((f) => ({ ...f, [group]: { ...f[group], [key]: value } }));

  const dirty = JSON.stringify(form) !== initialSnapshot;
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const submit = (event) => {
    event.preventDefault();
    const built = buildBody(form, shown, isCustom);
    setProblem(built.problem || "");
    if (!built.problem) onSave(built.body, { kind: form.kind, label: form.label });
  };

  return (
    <form className="mt-3 grid gap-3" onSubmit={submit} aria-label={`Edit ${item.label}`}>
      {isCustom && <CustomFields form={form} set={set} canPickKind={!row} />}
      {shown.showValue && <ValueField form={form} set={set} />}
      <DateFields form={form} set={set} shown={shown} />
      {shown.showLimits && <LimitsFields form={form} setNested={setNested} />}
      {shown.isReference && <ReferenceFields form={form} setNested={setNested} />}
      {row && row.attested_at && <p className="text-ui-body text-ink-secondary">Signed off {instantText(row.attested_at)}. Saving a change clears the sign-off.</p>}
      {problem && <ActionFeedback error>{problem}</ActionFeedback>}
      <div className="u-mobile-slider flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || (isCustom && !form.label.trim())}>Save</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        {row && <Button type="button" variant="ghost" disabled={busy} onClick={onArchive}>Archive</Button>}
      </div>
    </form>
  );
}

// ---- one row of the checklist ----

function Line({ label, children }) {
  return <div><span className="text-ink-secondary">{label}</span>{children}</div>;
}

const limitsText = (limits) => Object.entries(limits)
  .map(([key, amount]) => `${LIMIT_LABEL[key] || (key === "workersComp" ? "Workers’ comp" : key)} ${typeof amount === "number" ? `$${amount.toLocaleString("en-US")}` : amount}`)
  .join("; ");

function referenceValue(key, value) {
  if (key !== "publicOrPrivate") return value;
  return value === "public" ? "Public" : "Private";
}

function ReferenceLines({ row }) {
  const details = row.details || {};
  return (
    <>
      {Object.keys(DETAIL_LABEL).filter((key) => details[key]).map((key) => (
        <Line key={key} label={`${DETAIL_LABEL[key]}: `}>{referenceValue(key, String(details[key]))}</Line>
      ))}
      {row.permission_on && <Line label="Permission given: ">{dateText(row.permission_on)}</Line>}
    </>
  );
}

function SourceLine({ row }) {
  if (!row.source_document && !row.checked_on) return null;
  return (
    <div>
      <span className="text-ink-secondary">Source: </span>{row.source_document || "not recorded"}
      {row.checked_on && <span className="text-ink-secondary"> · checked {dateText(row.checked_on)}</span>}
    </div>
  );
}

// What a bid form asks for on a signed-off item; the rest is in Edit.
function SignedLines({ row }) {
  const contact = row.kind === "reference" && [row.details?.entity, row.details?.phone].filter(Boolean).join(" · ");
  return contact ? <div>{contact}</div> : null;
}

// Everything else a sign-off covers, shown until the item is signed off, so nobody signs what they cannot see.
function UnsignedLines({ row }) {
  return (
    <>
      {row.file && <Line label="File: ">{row.file.name}</Line>}
      <SourceLine row={row} />
      {row.kind === "reference" && <ReferenceLines row={row} />}
      {row.limits && <Line label="Limits: ">{limitsText(row.limits)}</Line>}
    </>
  );
}

function RowDetails({ row, item }) {
  const rules = [item.notarized && "Notarized", item.perBid && "New for each bid"].filter(Boolean).join(" · ");
  return (
    <div className="mt-1 grid gap-0.5 text-ui-body">
      {row?.value && <div>{row.value}</div>}
      {row?.expires_on && <Line label="Expires: ">{dateText(row.expires_on)}</Line>}
      {row && (row.attested_at ? <SignedLines row={row} /> : <UnsignedLines row={row} />)}
      {rules && <div>{rules}</div>}
    </div>
  );
}

// The next step for each status, shown as the row's one yellow button. A paper needs its file; a fact or a reference is typed in.
const NEXT_STEP = { missing: "file", expired: "file", expiring: "file", needs_expiry: "edit", needs_permission: "edit", unattested: "sign" };

function RowActions({ entry, busy, handlers }) {
  const { item, row, status } = entry;
  const fileInput = useRef(null);
  const name = (row && row.label) || item.label;
  const next = NEXT_STEP[status] === "file" && item.kind !== "document" ? "edit" : NEXT_STEP[status];
  const hasFile = Boolean(row && row.file);
  const actions = [
    row && !row.attested_at && !SIGN_OFF_REFUSAL[status] && { key: "sign", label: "Sign off", onClick: () => handlers.signOff(row) },
    hasFile && { key: "open", label: "Open", onClick: () => handlers.openFile(row) },
    item.kind !== "fact" && { key: "file", label: hasFile ? "Replace" : "Upload", onClick: () => fileInput.current && fileInput.current.click() },
    { key: "edit", label: "Edit", onClick: () => handlers.edit(entry) },
  ].filter(Boolean).sort((a, b) => Number(b.key === next) - Number(a.key === next));
  return (
    <>
      <div className="u-mobile-slider u-action-row flex shrink-0 gap-2" role="group" aria-label={`${name} actions`}>
        {actions.map(({ key, label, onClick }) => (
          <Button key={key} variant={key === next ? "primary" : "row"} disabled={busy} onClick={onClick}>{label}</Button>
        ))}
      </div>
      {item.kind !== "fact" && (
        <input
          ref={fileInput} type="file" accept={ACCEPT} hidden aria-label={`File for ${name}`}
          onChange={(event) => { const file = event.target.files && event.target.files[0]; event.target.value = ""; if (file) handlers.upload(entry, file); }}
        />
      )}
    </>
  );
}

function Row({ entry, busy, editing, highlighted, handlers }) {
  const { item, row, status } = entry;
  return (
    <li id={`bid-kit-${row ? row.id : item.key}`} className={`ui-card rounded-md border-hairline px-4 py-3 ${highlighted ? "border-zinc-900 bg-zinc-50" : "border-zinc-200 bg-white"}`}>
      <div className="grid gap-3 md:flex md:items-start md:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2">
            <h3 className="break-words text-ui-body font-medium text-zinc-900">{(row && row.label) || item.label}</h3>
            {status !== "ready" && <StatusChip status={status} />}
          </div>
          <RowDetails row={row} item={item} />
        </div>
        <RowActions entry={entry} busy={busy} handlers={handlers} />
      </div>
      {editing && (
        <Editor
          key={row ? row.updated_at : "new"} entry={entry} busy={busy} onDirtyChange={handlers.setEditorDirty}
          onSave={(body, extra) => handlers.save(entry, body, extra)} onArchive={() => handlers.archive(row)} onCancel={handlers.cancel}
        />
      )}
    </li>
  );
}

function Section({ section, counts, editing, busy, focusId, handlers }) {
  return (
    <section aria-labelledby={`bid-kit-section-${section.key}`}>
      <h2 id={`bid-kit-section-${section.key}`} className="mb-2 text-ui-body font-medium text-zinc-900">
        {section.label}
        {counts && <span className="ml-2 font-normal text-ink-secondary">{counts.ready} of {counts.total} ready</span>}
      </h2>
      <ul className="m-0 grid list-none gap-2 p-0">
        {section.entries.map((entry) => {
          const id = entry.row ? entry.row.id : `new:${entry.item.key}`;
          return <Row key={id} entry={entry} busy={busy} editing={editing === id} highlighted={(entry.row ? entry.row.id : entry.item.key) === focusId} handlers={handlers} />;
        })}
      </ul>
    </section>
  );
}

function SummaryLine({ overall }) {
  const open = [
    overall.missing && `${overall.missing} missing`,
    overall.expired && `${overall.expired} expired`,
    overall.needs_expiry && `${overall.needs_expiry} need an expiry date`,
  ].filter(Boolean);
  return (
    <span className="text-ui-body font-medium text-zinc-900" data-testid="bid-kit-summary">
      {overall.ready} of {overall.total} ready{overall.expiring > 0 && ` · ${overall.expiring} expiring soon`}
      {open.length > 0 && <span className="font-normal text-ink-secondary"> · {open.join(", ")}</span>}
    </span>
  );
}

// ---- state ----

function useKit() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState({ text: "" });
  const load = useCallback(async () => {
    try {
      setData(await api("/"));
      setError({ text: "" });
    } catch (err) {
      setError({ text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useDayRollover(data && data.today, load);
  return { data, loading, error, load };
}

// Statuses are the server's for its Eastern day: when the Eastern day turns while a view is open (an expiring paper becomes
// expired at midnight), it reads its data again. Checked each minute against the day the server answered for.
const DAY_CHECK_MS = 60 * 1000;
function useDayRollover(today, reload) {
  useEffect(() => {
    if (!today) return undefined;
    const timer = setInterval(() => { if (etDateString() !== today) reload(); }, DAY_CHECK_MS);
    return () => clearInterval(timer);
  }, [today, reload]);
}

// The page's writes. One mutation at a time (busy), a message that says what happened, and the list read again after it so
// statuses and the summary always come from the server. A 409 closes every open editor: they hold fields from the old
// version, and a later Save would send them with the new version token and overwrite the other change.
function useKitActions(load, closeEditors, ask) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ text: "", error: false });

  const run = async (action, done) => {
    setBusy(true);
    setMessage({ text: "", error: false });
    try {
      await action();
      setMessage({ text: done, error: false });
      await load();
      return true;
    } catch (err) {
      if (err.status === 409) {
        closeEditors();
        setMessage({ text: CONFLICT_MESSAGE, error: true });
        await load();
        return false;
      }
      // Only an answer from the server can say "not saved". With no answer at all (network error, timeout) the save may
      // have landed, so the page says it could not confirm and reads the list again.
      setMessage({ text: err instanceof ApiError && err.explicit ? `Not saved: ${err.message}${err.note ? ` ${err.note}` : ""}` : UNCONFIRMED_MESSAGE, error: true });
      // After any failure the list is read again, so the page shows what the server holds (a lost answer, a row just
      // created) and never acts on a row it only remembers.
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const save = async (entry, body, extra) => {
    const ok = await run(() => (entry.row ? patchItem(entry.row, body) : createItem(entry.item, body, extra.kind)), "Saved. Check the item again and sign off.");
    if (ok) closeEditors();
  };
  const archive = async (row) => {
    if (!(await ask(`Archive ${row.label}?`, { confirmLabel: "Archive" }))) return;
    await run(async () => { await archiveItem(row); closeEditors(); }, "Archived");
  };
  const signOff = (row) => run(() => signOffItem(row), "Signed off");
  const upload = (entry, file) => run(() => uploadFor(entry, file), "File saved. Check it and sign off.");

  // The tab opens inside the click, before the link is fetched: a tab opened after an await is a pop-up the browser blocks.
  const openFile = async (row) => {
    const tab = window.open("", "_blank");
    if (!tab) {
      setMessage({ text: "Your browser blocked the new tab. Allow pop-ups for this page and try again.", error: true });
      return;
    }
    tab.opener = null;
    try {
      const { url } = await fetchFileLink(row);
      tab.location.href = url;
    } catch (err) {
      tab.close();
      setMessage({ text: `Could not open the file: ${err.message}`, error: true });
    }
  };
  return { busy, message, save, archive, signOff, upload, openFile };
}

export default function BidKitPage({ view }) {
  const [params] = useSearchParams();
  const focusId = params.get("item") || "";
  const { data, loading, error, load } = useKit();
  const [editing, setEditing] = useState("");
  const { ask, dialog } = useAdminDialogs(editing);
  const [editorDirty, setEditorDirty] = useState(false);
  const closeEditors = useCallback(() => { setEditing(""); setEditorDirty(false); }, []);
  const actions = useKitActions(load, closeEditors, ask);
  useUnsavedLeaveGuard(editorDirty, "Leave Bid Kit with unsaved changes?");

  // The other view has no editor: one left open must not come back with the checklist.
  useEffect(() => { closeEditors(); }, [view, closeEditors]);

  const checklist = useMemo(() => (data ? buildEntries(data.catalog, data.items) : []), [data]);
  const scrolledFocusRef = useRef("");
  useEffect(() => {
    if (!focusId) scrolledFocusRef.current = "";
  }, [focusId]);
  useEffect(() => {
    if (!focusId || !data || view !== "checklist" || scrolledFocusRef.current === focusId) return;
    const node = document.getElementById(`bid-kit-${focusId}`);
    if (node) {
      scrolledFocusRef.current = focusId;
      if (node.scrollIntoView) node.scrollIntoView({ block: "center" });
    }
  }, [focusId, data, view]);

  const discardEditor = () => ask("Discard unsaved Bid Kit changes?", { confirmLabel: "Discard changes" });
  const openEditor = async (nextId) => {
    if (nextId === editing || (editorDirty && !(await discardEditor()))) return;
    setEditorDirty(false);
    setEditing(nextId);
  };
  const handlers = {
    ...actions, setEditorDirty, cancel: closeEditors,
    edit: (entry) => openEditor(entry.row ? entry.row.id : `new:${entry.item.key}`),
  };
  const newEntry = NEW_ENTRIES[editing];
  const sectionCounts = (data && data.summary.sections) || {};

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      {dialog}
      {error.text && <ActionFeedback error onRetry={load} className="mb-3">{error.text}</ActionFeedback>}
      {actions.message.text && <ActionFeedback error={actions.message.error} className="mb-3">{actions.message.text}</ActionFeedback>}
      {loading && !data && <div className="px-3 py-8 text-center text-ui-body text-ink-secondary">Loading the kit…</div>}

      {view === "facts" && <FactsSheet />}

      {view === "checklist" && data && (
        <div className="grid gap-5">
          <div className="flex flex-wrap items-center gap-2 empty:hidden">
            <MobileCreateAction disabled={actions.busy} onClick={() => openEditor(NEW_CUSTOM)}>+ Item</MobileCreateAction>
            <MobileCreateAction disabled={actions.busy} onClick={() => openEditor(NEW_REFERENCE)}>+ Reference</MobileCreateAction>
          </div>
          {newEntry && (
            <MobileInlineFormReveal key={editing}>
              <Card><CardBody>
                <Editor
                  entry={newEntry} busy={actions.busy} onDirtyChange={setEditorDirty} onArchive={() => {}} onCancel={closeEditors}
                  onSave={(body, extra) => actions.save({ item: { ...newEntry.item, kind: extra.kind }, row: null }, body, extra)}
                />
              </CardBody></Card>
            </MobileInlineFormReveal>
          )}
          <SummaryLine overall={data.summary.overall} />
          {checklist.map((section) => (
            <Section key={section.key} section={section} counts={sectionCounts[section.key]} editing={editing} busy={actions.busy} focusId={focusId} handlers={handlers} />
          ))}
        </div>
      )}
    </UiSurface>
  );
}
