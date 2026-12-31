// admin-ui-standard: v1
import { useState } from "react";
import { Button } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { COST_FIELDS, SOURCE_FIELDS, SourceDialog, sourcePicker } from "./LeadSourceDialog";
import LeadSourceEdit from "./LeadSourceEdit";

// Add or edit a lead source, or record what one cost. Marketing attribution above them counts these costs; Lead sources does not.
export default function LeadSourceActions({ onSaved }) {
  const [open, setOpen] = useState(null); // "source" | "cost" | "edit"
  const [sources, setSources] = useState([]);
  const [error, setError] = useState("");
  const close = () => setOpen(null);
  const openWithSources = async (which) => {
    setError("");
    try {
      setSources((await adminFetch("/admin/leads/sources")).sources || []);
      setOpen(which);
    } catch (err) {
      setError(`Lead sources did not load: ${err.message}`);
    }
  };
  const post = (path, body) => adminFetch(path, { method: "POST", body: JSON.stringify(body) });
  return (
    <div className="mt-4">
      <div className="grid grid-cols-3 gap-2 md:flex">
        <Button aria-label="Add source" onClick={() => setOpen("source")}>+ Source</Button>
        <Button onClick={() => openWithSources("cost")}>Log cost</Button>
        <Button aria-label="Edit source" onClick={() => openWithSources("edit")}>Edit</Button>
      </div>
      {error && <p role="alert" className="m-0 mt-3 text-ui-body text-alert-fg">{error}</p>}
      {open === "source" && (
        <SourceDialog title="Add source" fields={SOURCE_FIELDS} initial={{ source_type: "phone_tracking", cost_type: "per_month" }}
          save={(form) => post("/admin/leads/sources", form)} onClose={close} onSaved={onSaved} />
      )}
      {open === "cost" && (
        <SourceDialog title="Log cost" fields={[sourcePicker(sources), ...COST_FIELDS]} initial={{ cost_category: "monthly_fee" }}
          save={({ sourceId, ...cost }) => post(`/admin/leads/sources/${sourceId}/cost`, cost)} onClose={close} onSaved={onSaved} />
      )}
      {open === "edit" && <LeadSourceEdit sources={sources} onClose={close} onSaved={onSaved} />}
    </div>
  );
}
