import { useState } from "react";
import { Input, Select, Button, Field, ActionFeedback } from "../../components/ui";
import {
  EditChurnReasonField,
  applyChurnReasonToPayload,
  initialEditableChurnReasonCode,
  isChurnReasonMissing,
} from "../../components/admin/ChurnReasonPicker";
import { adminFetch } from "../../utils/admin-fetch";

function customerEditValues(c) {
  return {
    firstName: c.firstName,
    lastName: c.lastName,
    email: c.email || "",
    phone: c.phone || "",
    city: c.city || "",
    // Preserve the customer's real tier (null for leads / one-time / No
    // Plan). Defaulting to "Bronze" made an unrelated edit (e.g. fixing a
    // name) PUT waveguard_tier='Bronze', which the server read as a new
    // membership — writing a phantom plan AND emailing the customer a
    // "membership started" notice. The select's "No Plan" option is value "".
    tier: c.tier || null,
    monthlyRate: c.monthlyRate || "",
    pipelineStage: c.pipelineStage || "new_lead",
    churnReasonCode: initialEditableChurnReasonCode(c.pipelineStage, c.churnReasonCode),
    serviceContactName: c.serviceContactName || "",
    serviceContactPhone: c.serviceContactPhone || "",
    serviceContactEmail: c.serviceContactEmail || "",
    serviceContact2Name: c.serviceContact2Name || "",
    serviceContact2Phone: c.serviceContact2Phone || "",
    serviceContact2Email: c.serviceContact2Email || "",
    serviceContact3Name: c.serviceContact3Name || "",
    serviceContact3Phone: c.serviceContact3Phone || "",
    serviceContact3Email: c.serviceContact3Email || "",
  };
}

// The page owns this controller's lifetime; both directory presentations use
// the same draft, even while the customer workspace temporarily hides the list.
export default function useCustomerEditor(onSaved, stages, feedbackEnabled = false) {
  const [editingId, setEditingId] = useState(null);
  const [initialMeta, setInitialMeta] = useState({ pipelineStage: null, churnReasonCode: "" });
  const [editForm, setEditForm] = useState({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [saveError, setSaveError] = useState("");
  const startEdit = (c) => {
    const values = customerEditValues(c);
    setEditingId(c.id);
    setInitialMeta({ pipelineStage: values.pipelineStage, churnReasonCode: values.churnReasonCode });
    setEditForm(values);
    setSaveError("");
  };

  const saveEdit = async () => {
    setSavingEdit(true);
    setSaveError("");
    try {
      const payload = applyChurnReasonToPayload(editForm, editForm, initialMeta);
      await adminFetch(`/admin/customers/${editingId}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setEditingId(null);
      onSaved();
    } catch (e) {
      const message = "Save failed: " + e.message;
      if (feedbackEnabled) setSaveError(message);
      else window.alert(message);
    }
    setSavingEdit(false);
  };

  return {
    editingId,
    startEdit,
    editor: (
      <CustomerEditor
        editForm={editForm}
        initialStage={initialMeta.pipelineStage}
        setEditForm={setEditForm}
        savingEdit={savingEdit}
        saveError={feedbackEnabled ? saveError : ""}
        saveEdit={saveEdit}
        stages={stages}
        onCancel={() => {
          setEditingId(null);
          setInitialMeta({ pipelineStage: null, churnReasonCode: "" });
          setSaveError("");
        }}
      />
    ),
  };
}

function CustomerEditor({ editForm, initialStage, setEditForm, savingEdit, saveError, saveEdit, stages, onCancel }) {
  const churnReasonMissing = isChurnReasonMissing(editForm.pipelineStage, initialStage, editForm.churnReasonCode);
  return <section aria-label="Edit customer" className="bg-white border-hairline border-zinc-900 rounded-sm p-5 mt-1">
    <h2 className="text-16 font-medium text-ink-primary mb-3">Edit customer</h2>
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
      {[
        { key: "firstName", label: "First name" },
        { key: "lastName", label: "Last name" },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Phone", type: "tel" },
        { key: "city", label: "City" },
        { key: "monthlyRate", label: "$/Mo", type: "number" },
      ].map((field) => <Field key={field.key} label={field.label}>
        <Input value={editForm[field.key] || ""} type={field.type || "text"} onChange={(event) => setEditForm((previous) => ({ ...previous, [field.key]: event.target.value }))} />
      </Field>)}
      <Field label="Tier">
        <Select value={editForm.tier || ""} onChange={(event) => setEditForm((previous) => ({ ...previous, tier: event.target.value || null }))}>
          <option value="">No Plan</option><option value="Platinum">Platinum (20%)</option><option value="Gold">Gold (15%)</option><option value="Silver">Silver (10%)</option><option value="Bronze">Bronze (0%)</option><option value="One-Time">One-Time</option>
        </Select>
      </Field>
      <Field label="Stage">
        <Select value={editForm.pipelineStage || ""} onChange={(event) => setEditForm((previous) => ({ ...previous, pipelineStage: event.target.value }))}>
          {stages.map((stage) => <option key={stage.key} value={stage.key}>{stage.label}</option>)}
        </Select>
      </Field>
      <EditChurnReasonField
        id="directory-edit-churn-reason"
        stage={editForm.pipelineStage}
        initialStage={initialStage}
        value={editForm.churnReasonCode || ""}
        onChange={(code) => setEditForm((previous) => ({ ...previous, churnReasonCode: code }))}
        disabled={savingEdit}
      />
    </div>
    {/* The existing recipient slots and server-side compaction remain authoritative. */}
    {[
      { prefix: "serviceContact", title: "Service Contact", hint: "(optional — eligible for visit updates, subject to texting consent and notification preferences)" },
      { prefix: "serviceContact2", title: "Service Contact 2" },
      { prefix: "serviceContact3", title: "Service Contact 3" },
    ].map((slot) => <fieldset key={slot.prefix} className="border-0 border-t border-solid border-zinc-200 p-0 pt-3 mb-3 min-w-0">
      <legend className="ui-label text-ink-secondary">{slot.title}</legend>
      {slot.hint && <p className="text-ui-caption text-ink-secondary mb-2">{slot.hint}</p>}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        {[{ suffix: "Name", label: "Name" }, { suffix: "Phone", label: "Phone", type: "tel" }, { suffix: "Email", label: "Email", type: "email" }].map((field) => {
          const key = `${slot.prefix}${field.suffix}`;
          return <Field key={key} label={field.label}>
            <Input value={editForm[key] || ""} type={field.type || "text"} onChange={(event) => setEditForm((previous) => ({ ...previous, [key]: event.target.value }))} />
          </Field>;
        })}
      </div>
    </fieldset>)}
    {saveError && <ActionFeedback error onRetry={savingEdit ? undefined : saveEdit} className="mb-3">{saveError}</ActionFeedback>}
    <div className="ui-record-actions">
      <Button onClick={saveEdit} loading={savingEdit} disabled={savingEdit || churnReasonMissing}>{savingEdit ? "Saving…" : "Save"}</Button>
      <Button variant="ghost" onClick={onCancel}>Cancel</Button>
    </div>
  </section>;
}
