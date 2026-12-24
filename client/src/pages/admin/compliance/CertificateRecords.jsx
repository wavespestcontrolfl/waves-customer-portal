// admin-ui-standard: v1
// A technician's certificates and course hours on Compliance > Licenses. A proof file is one of the person's own
// Staff > Documents files; the picker uploads there. An unknown date reads "not entered" and nothing is filled in for it.
import React, { useRef, useState } from "react";
import {
  ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select,
  Table, TBody, TD, TH, THead, TR, useConfirmDialog,
} from "../../../components/ui";
import ActionSlider from "../../../components/admin/ActionSlider";
import { etDateString } from "../../../lib/timezone";
import { API, ErrorState, StatusBadge, fmtDay, headers, useFetch, useRecordSender } from "./complianceShared";

const DOCUMENTS = "/api/admin/timetracking/documents";
const KINDS = [
  { value: "certified_operator", label: "Operator certificate" },
  { value: "fertilizer", label: "Fertilizer certificate" },
  { value: "county_fertilizer", label: "County fertilizer card" },
  { value: "wdo_training", label: "Termite inspection training" },
];
const NOT_ENTERED = "not entered";
const kindLabel = (kind) => KINDS.find((item) => item.value === kind)?.label || kind;
const certificateName = (certificate) => (certificate.county ? `${certificate.county} County fertilizer card` : kindLabel(certificate.kind));
const hoursText = (line) => `${line.label} ${line.have} of ${line.need} h`;

// The dates of one certificate in words. Termite inspection training has a completion date and never expires.
function certificateDates(certificate) {
  if (certificate.kind === "wdo_training") return certificate.issuedOn ? `done ${fmtDay(certificate.issuedOn)}` : `date ${NOT_ENTERED}`;
  return certificate.expiresOn ? `expires ${fmtDay(certificate.expiresOn)}` : `expiry ${NOT_ENTERED}`;
}

export function CertificateList({ certificates = [] }) {
  return <div className="space-y-1.5 text-ui-body">
    {KINDS.flatMap(({ value, label }) => {
      const entered = certificates.filter((certificate) => certificate.kind === value);
      if (!entered.length) return [<div key={value}><span className="font-medium text-zinc-900">{label}</span> <span className="text-ink-secondary">{NOT_ENTERED}</span></div>];
      return entered.map((certificate) => <div key={certificate.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-zinc-900">{certificateName(certificate)}</span>
        <span className="u-nums text-ink-secondary">{certificateDates(certificate)}</span>
        {certificate.status && <StatusBadge status={certificate.status} />}
      </div>);
    })}
  </div>;
}

function HoursNeeded({ certificate }) {
  const { hours, renewBy, expiresOn, kind } = certificate;
  if (kind === "wdo_training" || kind === "county_fertilizer") return <span className="text-ink-secondary">None</span>;
  if (!expiresOn) return <span className="text-ink-secondary">Enter the expiry date first</span>;
  return <div className="space-y-1">
    {hours.lines.map((line) => <div key={line.label} className="u-nums">{hoursText(line)}</div>)}
    {!hours.needKnown && <div className="text-ink-secondary">Categories {NOT_ENTERED}</div>}
    {renewBy && <div className="text-ink-secondary">Last day to renew without a new exam: {fmtDay(renewBy)}</div>}
  </div>;
}

function ProofLink({ token, documentId }) {
  const [error, setError] = useState(false);
  if (!documentId) return <span className="text-ink-secondary">No file</span>;
  const open = async () => {
    setError(false);
    try {
      const response = await fetch(`${DOCUMENTS}/${documentId}/download`, { headers: headers(token) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      window.location.assign((await response.json()).url);
    } catch {
      setError(true);
    }
  };
  return <><Button aria-label="Download proof" onClick={open}>Download</Button>{error && <ActionFeedback error>Couldn't open the file</ActionFeedback>}</>;
}

// The form owns `uploading`, so it cannot save a record before the chosen file is attached to it.
function ProofPicker({ token, technician, documents, value, onChange, uploading, setUploading }) {
  const [uploaded, setUploaded] = useState([]);
  const [error, setError] = useState(null);
  const fileRef = useRef(null);
  const choices = [...uploaded.filter((doc) => !documents.some((known) => known.id === doc.id)), ...documents];
  const upload = async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const body = new FormData();
      body.append("file", file);
      body.append("title", file.name.replace(/\.[^.]+$/, "").slice(0, 200));
      body.append("category", "training");
      body.append("technicianId", technician.id);
      const response = await fetch(`${DOCUMENTS}/upload`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body });
      const saved = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(saved.error || `HTTP ${response.status}`);
      setUploaded((current) => [saved, ...current]);
      onChange(saved.id);
    } catch (requestError) {
      setError(`Couldn't upload the file: ${requestError.message}`);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };
  return <div className="space-y-2">
    <div className="flex items-end gap-2">
      <Field label="Proof file" className="min-w-0 flex-1"><Select value={value || ""} onChange={(event) => onChange(event.target.value)}>
        <option value="">No file</option>
        {choices.map((doc) => <option key={doc.id} value={doc.id}>{doc.title}</option>)}
      </Select></Field>
      <Button className="shrink-0" loading={uploading} onClick={() => fileRef.current?.click()}>Upload</Button>
      <input ref={fileRef} type="file" className="hidden" aria-label="Proof file upload" accept=".pdf,.png,.jpg,.jpeg,.heic" onChange={upload} />
    </div>
    {error && <ActionFeedback error>{error}</ActionFeedback>}
  </div>;
}

// Saving replaces the stored certificate, so the form always starts from what is stored for that kind (and county).
function CertificateForm({ token, technician, target, data, onTarget, onSave, saving }) {
  const [kind, county = ""] = target.split(":");
  const stored = data.certificates.find((certificate) => certificate.kind === kind && (certificate.county || "") === county);
  const [form, setForm] = useState({
    categories: stored?.categories || [], issued_on: stored?.issuedOn || "", expires_on: stored?.expiresOn || "", proof_document_id: stored?.proofDocumentId || "",
  });
  const [uploading, setUploading] = useState(false);
  const set = (field, value) => setForm((current) => ({ ...current, [field]: value }));
  const toggle = (category) => set("categories", form.categories.includes(category) ? form.categories.filter((item) => item !== category) : [...form.categories, category]);
  const submit = (event) => {
    event.preventDefault();
    onSave({ kind, county: county || null, ...form });
  };
  const isTraining = kind === "wdo_training";
  return <form onSubmit={submit} className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Certificate"><Select disabled={uploading} value={kind} onChange={(event) => onTarget(event.target.value === "county_fertilizer" ? `county_fertilizer:${data.options.counties[0]}` : event.target.value)}>
        {KINDS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
      </Select></Field>
      {county && <Field label="County"><Select disabled={uploading} value={county} onChange={(event) => onTarget(`${kind}:${event.target.value}`)}>
        {data.options.counties.map((name) => <option key={name} value={name}>{name}</option>)}
      </Select></Field>}
      <Field label={isTraining ? "Completed" : "Issued or last renewed"}><Input type="date" value={form.issued_on} onChange={(event) => set("issued_on", event.target.value)} /></Field>
      {!isTraining && <Field label="Expires"><Input type="date" value={form.expires_on} onChange={(event) => set("expires_on", event.target.value)} /></Field>}
    </div>
    {kind === "certified_operator" && <fieldset className="m-0 border-0 p-0">
      <legend className="mb-2 p-0 text-ui-body font-medium text-zinc-900">Categories on the certificate</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-3">
        {data.options.categories.map((category) => <Checkbox key={category} label={category} checked={form.categories.includes(category)} onChange={() => toggle(category)} />)}
      </div>
    </fieldset>}
    <ProofPicker token={token} technician={technician} documents={data.documents} value={form.proof_document_id} onChange={(id) => set("proof_document_id", id)} uploading={uploading} setUploading={setUploading} />
    <Button type="submit" loading={saving} disabled={uploading}>Save certificate</Button>
  </form>;
}

// The dialog shell both record dialogs share: load, then the body with the save state under it.
function RecordsDialog({ token, technician, title, onClose, children }) {
  const url = `${API}/licenses/${technician.id}`;
  const { data, error, reload } = useFetch(`${url}/certificates`, token);
  const { send, saving, saveError, close } = useRecordSender(token, reload, onClose);
  const [confirm, confirmDialog] = useConfirmDialog();
  const remove = async (path, question) => {
    if (await confirm(question, { confirmLabel: "Remove" })) await send(`${url}/${path}`, { method: "DELETE" }, "Couldn't remove it");
  };
  return <Dialog open onClose={close} size="lg">
    <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
    <DialogBody className="space-y-4">
      <p className="text-ui-body font-medium text-zinc-900">{technician.name}</p>
      {error && <ErrorState onRetry={reload}>Couldn't load the records: {error}</ErrorState>}
      {!data && !error && <ActionFeedback>Loading…</ActionFeedback>}
      {data && children({ data, url, send, saving, remove })}
      {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
      {confirmDialog}
    </DialogBody>
    <DialogFooter><Button variant="ghost" onClick={close} disabled={saving}>Close</Button></DialogFooter>
  </Dialog>;
}

export function CertificatesDialog({ token, technician, onClose }) {
  const [target, setTarget] = useState("certified_operator");
  const formRef = useRef(null);
  const edit = (certificate) => {
    setTarget([certificate.kind, certificate.county].filter(Boolean).join(":"));
    formRef.current?.scrollIntoView?.({ block: "start" });
  };
  return <RecordsDialog token={token} technician={technician} title="Certificates" onClose={onClose}>
    {({ data, url, send, saving, remove }) => <>
      {data.certificates.length > 0 && <Table layout="records">
        <THead><TR>{["Certificate", "Dates", "Hours for this renewal", "Proof", ""].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
        <TBody>{data.certificates.map((certificate) => <TR key={certificate.id}>
          <TD className="font-medium text-zinc-900">{certificateName(certificate)}{certificate.categories.length > 0 && <span className="block font-normal text-ink-secondary">{certificate.categories.join(", ")}</span>}</TD>
          <TD data-label="Dates"><div className="u-nums space-y-1">
            {certificate.issuedOn && certificate.kind !== "wdo_training" && <div>issued {fmtDay(certificate.issuedOn)}</div>}
            <div>{certificateDates(certificate)}</div>
            {certificate.status && <StatusBadge status={certificate.status} />}
          </div></TD>
          <TD data-label="Hours for this renewal"><HoursNeeded certificate={certificate} /></TD>
          <TD data-label="Proof"><ProofLink token={token} documentId={certificate.proofDocumentId} /></TD>
          <TD className="whitespace-nowrap"><ActionSlider label={`Actions for ${certificateName(certificate)}`} actions={[
            { key: "edit", label: "Edit", onClick: () => edit(certificate) },
            { key: "remove", label: "Remove", quiet: true, disabled: saving, onClick: () => remove(`certificates/${certificate.id}`, `Remove the ${certificateName(certificate)} from ${technician.name}'s record? The proof file stays in Staff documents.`) },
          ]} /></TD>
        </TR>)}</TBody>
      </Table>}
      <div ref={formRef}><CertificateForm key={`${target}:${JSON.stringify(data.certificates)}`} token={token} technician={technician} target={target} data={data} saving={saving} onTarget={setTarget}
        onSave={(body) => send(`${url}/certificates`, { method: "PUT", body: JSON.stringify(body) }, "Couldn't save the certificate")} /></div>
    </>}
  </RecordsDialog>;
}

const emptyCourse = () => ({ course_date: etDateString(), hours: "1", credit: "Core", provider: "", subject: "", proof_document_id: "" });

function CourseForm({ token, technician, data, saving, onSave }) {
  const [form, setForm] = useState(emptyCourse);
  const [uploading, setUploading] = useState(false);
  const set = (field) => (event) => setForm((current) => ({ ...current, [field]: event.target.value }));
  // One class day often gives core and category hours, so the class stays filled in after a save.
  const submit = (event) => {
    event.preventDefault();
    onSave({ ...form, hours: Number(form.hours) });
  };
  return <form onSubmit={submit} className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-3">
      <Field label="Date" required><Input type="date" value={form.course_date} onChange={set("course_date")} required /></Field>
      <Field label="Hours" required><Input type="number" step="0.25" min="0.25" max="16" value={form.hours} onChange={set("hours")} required /></Field>
      <Field label="Counts for" required><Select value={form.credit} onChange={set("credit")}>{data.options.credits.map((credit) => <option key={credit} value={credit}>{credit}</option>)}</Select></Field>
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Provider" required><Input value={form.provider} onChange={set("provider")} maxLength={200} required /></Field>
      <Field label="Subject" required><Input value={form.subject} onChange={set("subject")} maxLength={300} required /></Field>
    </div>
    <ProofPicker token={token} technician={technician} documents={data.documents} value={form.proof_document_id} onChange={(id) => setForm((current) => ({ ...current, proof_document_id: id }))} uploading={uploading} setUploading={setUploading} />
    <Button type="submit" loading={saving} disabled={uploading}>Add course hours</Button>
  </form>;
}

export function CourseHoursDialog({ token, technician, onClose }) {
  return <RecordsDialog token={token} technician={technician} title="Course hours" onClose={onClose}>
    {({ data, url, send, saving, remove }) => <>
      {data.certificates.filter((certificate) => certificate.hours).map((certificate) => <div key={certificate.id} className="u-nums text-ui-body">
        <div className="font-medium text-zinc-900">{certificateName(certificate)}, classes after {fmtDay(certificate.hours.countsAfter)}</div>
        {certificate.hours.lines.map((line) => <div key={line.label} className="text-ink-secondary">{hoursText(line)}</div>)}
      </div>)}
      {data.courses.length === 0 ? <p className="text-ui-body text-ink-secondary">No course hours entered</p> : <Table layout="records">
        <THead><TR>{["Date", "Hours", "Counts for", "Subject", "Proof", ""].map((heading) => <TH key={heading} scope="col">{heading}</TH>)}</TR></THead>
        <TBody>{data.courses.map((course) => <TR key={course.id}>
          <TD className="u-nums">{fmtDay(course.courseDate)}</TD>
          <TD data-label="Hours" nums>{course.hours}</TD>
          <TD data-label="Counts for">{course.credit}</TD>
          <TD data-label="Subject"><div>{course.subject}<span className="block text-ink-secondary">{course.provider}</span></div></TD>
          <TD data-label="Proof"><ProofLink token={token} documentId={course.proofDocumentId} /></TD>
          <TD className="text-right"><Button variant="ghost" disabled={saving} onClick={() => remove(`courses/${course.id}`, `Remove ${course.hours} ${course.credit} hours from ${fmtDay(course.courseDate)}?`)}>Remove</Button></TD>
        </TR>)}</TBody>
      </Table>}
      <CourseForm token={token} technician={technician} data={data} saving={saving}
        onSave={(body) => send(`${url}/courses`, { method: "POST", body: JSON.stringify(body) }, "Couldn't add the course hours")} />
    </>}
  </RecordsDialog>;
}
