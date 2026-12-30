// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { ActionFeedback, Button, useConfirmDialog } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { COST_FIELDS, FormField, SOURCE_FIELDS, SourceDialog, sourcePicker } from "./LeadSourceDialog";

const monthLabel = (month) => new Date(`${month}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const costLabel = (cost) => `${monthLabel(cost.month)} ${(cost.cost_category || "other").replace(/_/g, " ")}`;
const dollars = (amount) => Number(amount).toLocaleString("en-US", { style: "currency", currency: "USD" });
const pick = (row, fields) => Object.fromEntries(fields.map(({ key }) => [key, row[key] ?? ""]));

function LoggedCosts({ costs, onEdit, onRemove }) {
  if (!costs.length) return null;
  return (
    <section aria-label="Logged costs">
      <h3 className="m-0 mt-2 text-ui-body font-medium text-ink-primary">Logged costs</h3>
      <div className="divide-y divide-zinc-200">
        {costs.map((cost) => (
          <div key={cost.id} className="flex min-h-14 items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium text-ink-primary u-nums">{dollars(cost.cost_amount)}</div>
              <div className="text-ui-caption text-ink-secondary">{costLabel(cost)}</div>
            </div>
            <div className="flex shrink-0">
              <Button variant="ghost" aria-label={`Edit ${costLabel(cost)}`} onClick={() => onEdit(cost)}>Edit</Button>
              <Button variant="ghost" className="ui-icon-action" aria-label={`Delete ${costLabel(cost)}`} onClick={() => onRemove(cost)}><Trash2 size={16} aria-hidden /></Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// The logged costs of the picked source, newest first.
function useCosts(sourceId) {
  const [read, setRead] = useState({ sourceId: null, costs: [] });
  const [error, setError] = useState("");
  const [reads, setReads] = useState(0);
  useEffect(() => {
    if (!sourceId) return undefined;
    let current = true;
    setError("");
    adminFetch(`/admin/leads/sources/${sourceId}/costs`)
      .then((answer) => current && setRead({ sourceId, costs: answer.costs || [] }))
      .catch((err) => current && setError(`Logged costs did not load: ${err.message}`));
    return () => { current = false; };
  }, [sourceId, reads]);
  // Another source's costs never show under this one, even when its own read fails.
  return { costs: read.sourceId === sourceId ? read.costs : [], error, setError, reread: () => setReads((n) => n + 1) };
}

// Pick a source, then fix it, delete it, or fix the costs logged on it. The portal finds a built-in source by its name,
// type and number, so of those only the cost can change (server/services/lead-source-edit.js).
export default function LeadSourceEdit({ sources, onClose, onSaved }) {
  const [source, setSource] = useState(null);
  // What was typed and not saved yet, kept while a cost is open.
  const [draft, setDraft] = useState(null);
  const [cost, setCost] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();
  const { costs, error, setError, reread } = useCosts(source?.id);
  const path = `/admin/leads/sources/${source?.id}`;
  const pickSource = (id) => {
    setSource(sources.find((row) => row.id === id) || null);
    setDraft(null);
  };
  const put = (to, body) => adminFetch(to, { method: "PUT", body: JSON.stringify(body) });
  const removeCost = async (row) => {
    if (!(await confirm(`Delete ${dollars(row.cost_amount)} for ${costLabel(row)}?`, { confirmLabel: "Delete" }))) return;
    try {
      await adminFetch(`${path}/costs/${row.id}`, { method: "DELETE" });
      onSaved?.();
      reread();
    } catch (err) {
      setError(err.message);
    }
  };
  if (cost) {
    return (
      <SourceDialog title="Edit cost" submit="Save" fields={COST_FIELDS} initial={pick(cost, COST_FIELDS)}
        save={(form) => put(`${path}/costs/${cost.id}`, form)} onSaved={() => { onSaved?.(); reread(); }} onClose={() => setCost(null)} />
    );
  }
  const costOnly = ({ key }) => key === "cost_type" || key === "monthly_cost";
  const fields = !source ? [] : source.built_in ? SOURCE_FIELDS.filter(costOnly) : SOURCE_FIELDS;
  return (
    <>
      <SourceDialog key={source?.id} title="Edit source" submit="Save" fields={fields} initial={draft || pick(source || {}, fields)}
        save={source && ((form) => put(path, form))} onClose={onClose} onSaved={onSaved} onDraft={setDraft}
        top={<FormField field={sourcePicker(sources)} value={source?.id} onChange={pickSource} />}
        remove={source && !source.built_in ? async () => (await confirm(`Delete “${source.name}”?`, { confirmLabel: "Delete" })) && adminFetch(path, { method: "DELETE" }) : undefined}>
        <LoggedCosts costs={source ? costs : []} onEdit={setCost} onRemove={removeCost} />
        {error && <ActionFeedback error onRetry={reread} className="mt-3">{error}</ActionFeedback>}
      </SourceDialog>
      {confirmDialog}
    </>
  );
}
