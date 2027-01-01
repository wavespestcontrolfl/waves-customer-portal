// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, UiSurface, cn } from "../../../components/ui";
import { API_BASE, adminFetch, errMessage } from "./staffShared";
import { requestReason } from "../../../lib/requestReason";

// The categories a document can carry. The list's filter puts "All documents" in front.
export const DOC_CATEGORIES = [
  { value: "hr", label: "Employee records" },
  { value: "insurance", label: "Insurance" },
  { value: "license", label: "Licenses" },
  { value: "onboarding", label: "New hire onboarding" },
  { value: "offer_letter", label: "Offer letters" },
  { value: "policy", label: "Policies" },
  { value: "safety", label: "Safety" },
  { value: "sop", label: "SOPs" },
  { value: "training", label: "Training" },
  { value: "general", label: "General" },
];

export const fmtSize = (bytes) => {
  if (!bytes) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
};

const HALF = "col-span-2 sm:col-span-1";
const WIDE = "col-span-2";
const ACCEPT = ".pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.png,.jpg,.jpeg";

// The vehicles in use, read once the category is Insurance.
const GONE = ["retired", "sold", "lost"];
function useVehicles() {
  const [state, setState] = useState({ vehicles: [], error: "" });
  useEffect(() => {
    let live = true;
    adminFetch("/admin/equipment/equipment?category=vehicle")
      .then(({ equipment }) => live && setState({ vehicles: equipment.filter((v) => !GONE.includes(v.status)), error: "" }))
      .catch(() => live && setState({ vehicles: [], error: "Could not load vehicles. Close this and open it again." }));
    return () => { live = false; };
  }, []);
  return state;
}

// `saved`: the vehicle the file already has, which keeps its name when the list does not hold it.
function VehicleField({ value, onChange, saved }) {
  const { vehicles, error } = useVehicles();
  const options = value && value === saved?.id && !vehicles.some((v) => v.id === value) ? [saved, ...vehicles] : vehicles;
  return (
    <Field label="Vehicle" className={HALF} error={error}>
      <Select value={value} onChange={onChange}>
        <option value="">None</option>
        {options.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
      </Select>
    </Field>
  );
}

// What the server is sent: a vehicle goes with an insurance file only.
const sentFields = ({ vehicleId, ...form }) => (form.category === "insurance" ? { ...form, vehicleId } : form);

// The fields the upload and edit dialogs share.
function DocumentFields({ form, setForm, techs, savedVehicle }) {
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  return (
    <>
      <Field label="Title" className={WIDE}><Input value={form.title} onChange={set("title")} /></Field>
      <Field label="Category" className={HALF}>
        <Select value={form.category} onChange={set("category")}>
          {DOC_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </Select>
      </Field>
      <Field label="Assigned to" className={HALF}>
        <Select value={form.technicianId} onChange={set("technicianId")}>
          <option value="">Company-wide</option>
          {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      <Field label="Description" className={WIDE}><Input value={form.description} onChange={set("description")} /></Field>
      <Field label="Expires" className={HALF}><Input type="date" value={form.expirationDate} onChange={set("expirationDate")} /></Field>
      {form.category === "insurance" && <VehicleField value={form.vehicleId} onChange={set("vehicleId")} saved={savedVehicle} />}
    </>
  );
}

// Upload one file. Picking it fills an empty title with the file's name, less its extension.
export function UploadDocumentDialog({ techs, onClose, onUploaded, showToast }) {
  const [form, setForm] = useState({ title: "", category: "general", description: "", technicianId: "", expirationDate: "", vehicleId: "" });
  const [file, setFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef(null);

  const pick = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    setFile(f);
    setForm((prev) => (prev.title ? prev : { ...prev, title: f.name.replace(/\.[^.]+$/, "") }));
  };

  const upload = async () => {
    if (!file || uploading) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("title", form.title || file.name);
      fd.append("category", form.category);
      fd.append("description", form.description);
      if (form.technicianId) fd.append("technicianId", form.technicianId);
      if (form.expirationDate) fd.append("expirationDate", form.expirationDate);
      if (sentFields(form).vehicleId) fd.append("vehicleId", form.vehicleId);
      const token = localStorage.getItem("waves_admin_token");
      const r = await fetch(`${API_BASE}/admin/timetracking/documents/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      if (!r.ok) {
        // The server's own words when it sent JSON, else the status.
        const body = await r.json().catch(() => null);
        throw new Error(requestReason(body?.error, r.status, "POST"));
      }
      showToast("Document uploaded");
      onUploaded();
      onClose();
    } catch (e) {
      showToast("Upload failed: " + errMessage(e));
      setUploading(false);
    }
  };

  const close = () => !uploading && onClose();
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={close}>
        <DialogHeader>
          <DialogTitle>Upload document</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid grid-cols-2 content-start gap-4">
          <div className={cn(WIDE, "flex min-w-0 items-center gap-3")}>
            <Button className="shrink-0" onClick={() => fileRef.current?.click()}>{file ? "Change file" : "Choose file"}</Button>
            <span className="min-w-0 truncate text-ink-secondary">{file ? `${file.name} (${fmtSize(file.size)})` : "No file chosen"}</span>
            <input ref={fileRef} type="file" className="hidden" aria-label="File" accept={ACCEPT} onChange={pick} />
          </div>
          <DocumentFields form={form} setForm={setForm} techs={techs} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={uploading}>Cancel</Button>
          <Button onClick={upload} disabled={uploading || !file} aria-busy={uploading || undefined}>{uploading ? "Uploading…" : "Upload"}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}

export function EditDocumentDialog({ doc, techs, onClose, onSaved, showToast }) {
  const [form, setForm] = useState(() => ({
    title: doc.title,
    category: doc.category,
    description: doc.description || "",
    technicianId: doc.technician_id || "",
    expirationDate: doc.expiration_date ? String(doc.expiration_date).split("T")[0] : "",
    vehicleId: doc.equipment_id || "",
  }));
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await adminFetch(`/admin/timetracking/documents/${doc.id}`, {
        method: "PUT",
        body: JSON.stringify(sentFields(form)),
      });
      showToast("Document updated");
      onSaved();
      onClose();
    } catch (e) {
      showToast("Failed: " + errMessage(e));
      setSaving(false);
    }
  };

  const close = () => !saving && onClose();
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={close}>
        <DialogHeader>
          <DialogTitle>Edit document</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid grid-cols-2 content-start gap-4">
          <DocumentFields form={form} setForm={setForm} techs={techs} savedVehicle={{ id: doc.equipment_id, name: doc.vehicle_name }} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving} aria-busy={saving || undefined}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
