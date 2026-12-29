// Inventory > Usage: what each service line needs, and one card per service with a short row per product.
import { Fragment, useState } from "react";
import { Badge, Button, Card, Checkbox, Field, Input, Select, cn } from "../../components/ui";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import { unitCostText, unitText } from "./inventoryCompactHelpers";

const HEALTH_BADGE = { healthy: ["neutral", "Ready"], warning: ["warn", "Needs prices"] };
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const number = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 4 });

// The saved amount for an edit box: "0.5", not the padded "0.5000". Blank when none is saved.
export const editAmount = (value) => (Number(value) > 0 ? String(Number(value)) : "");

// "4.6 lb", or a dash when no amount is saved. The database pads amounts ("0.5000").
export function amountText(value, unit) {
  return Number(value) > 0 ? `${number(value)} ${unitText(unit)}`.trim() : "—";
}

export const needsPrice = (product) => Boolean(product.costWarning || !product.costPerApp);

// Why a product has no cost, in words the office can act on. Null when it has one.
export function costProblem(product) {
  if (!needsPrice(product)) return null;
  const warning = String(product.costWarning || "");
  if (warning.startsWith("Missing usage amount")) return "Needs an amount";
  if (warning.includes("cannot be priced")) return "Unit does not match the saved price";
  return "Needs a price or package size";
}

// The note without its [usage:...] costing tags. The edit form shows them, so a save keeps them.
export const noteText = (notes) => String(notes || "").replace(/\[usage:[^\]]*\]/g, "").trim();

export function lineFacts(line) {
  const missing = line.missingCostRows ? ` · ${line.missingCostRows} without a cost` : "";
  return `${plural(line.cogsRows, "product")}${missing}`;
}

function healthBadge(line) {
  return HEALTH_BADGE[line.status] || ["alert", line.cogsRows === 0 ? "No products" : "No protocol"];
}

// What each service line still needs. All lines as a tappable list, or the chosen line with its next steps.
export function UsageLines({ lines, selected, lineLabel, addOpen, onSelect, onAdd, onShowMissing, onOpenSops }) {
  if (selected === "all") {
    return lines.length > 0 && (
      <Card className="mb-3 px-4 py-1">
        {lines.map((line) => {
          const [tone, label] = healthBadge(line);
          return (
            <button key={line.serviceLine} type="button" className="inv-line inv-line-button u-focus-ring" onClick={() => onSelect(line.serviceLine)}>
              <span className="font-medium">{lineLabel(line.serviceLine)}</span>
              <Badge tone={tone}>{label}</Badge>
              <span className="inv-line-meta">{lineFacts(line)}</span>
            </button>
          );
        })}
      </Card>
    );
  }
  const line = lines.find((entry) => entry.serviceLine === selected);
  if (!line) return null;
  return (
    <Card className="mb-3 grid grid-cols-2 gap-2 p-4 text-ui-body text-zinc-900">
      <div className="col-span-full">{lineFacts(line)}</div>
      <Button variant="primary" className="w-full" onClick={() => onOpenSops(line.serviceLine)}>Service SOPs</Button>
      {line.cogsRows === 0 ? (
        <Button variant="primary" className="w-full" disabled={addOpen} onClick={() => onAdd(line.serviceLine)}>Add product</Button>
      ) : (
        <Button variant="primary" className="w-full" disabled={!line.missingCostRows} onClick={() => onShowMissing(line.serviceLine)}>Missing costs</Button>
      )}
    </Card>
  );
}

function Fact({ label, children }) {
  return (
    <>
      <dt className="text-ink-secondary">{label}</dt>
      <dd className="m-0 u-nums">{children}</dd>
    </>
  );
}

function UsageDetails({ product, onEdit, onRemove }) {
  return (
    <div className="grid gap-3 border-b border-zinc-200 py-3 text-ui-body text-zinc-900 last:border-b-0">
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        {Number(product.usagePer1000sf) > 0 && <Fact label="Per 1,000 sq ft">{amountText(product.usagePer1000sf, product.usageUnit)}</Fact>}
        <Fact label="Cost">{product.costPerApp ? `$${product.costPerApp.toFixed(2)}` : "—"}</Fact>
        <Fact label="Best unit cost">{product.bestPrice ? unitCostText({ ...product, price: product.bestPrice }) : "—"}</Fact>
      </dl>
      <div className="grid grid-cols-2 gap-2 md:w-80">
        <Button variant="ghost" className="w-full" aria-label={`Remove ${product.productName}`} onClick={onRemove}>Remove</Button>
        <Button variant="primary" className="w-full" onClick={onEdit}>Edit</Button>
      </div>
    </div>
  );
}

function UsageRow({ product, open, highlight, onToggle }) {
  const problem = costProblem(product);
  const note = noteText(product.notes);
  return (
    <button
      type="button"
      aria-expanded={open}
      className={cn("inv-line inv-line-button items-center u-focus-ring", highlight && problem && "bg-warn-bg")}
      onClick={onToggle}
    >
      <BesideProductPhoto as="span" productId={product.productId}>
        <span className="block font-medium [overflow-wrap:anywhere]">{product.productName}</span>
        {note && <span className="inv-line-meta block">{note}</span>}
        {problem && <span className="block text-warn-fg">{problem}</span>}
      </BesideProductPhoto>
      <span className="u-nums font-medium">{amountText(product.usageAmount, product.usageUnit)}</span>
    </button>
  );
}

function costText({ products, totalCost }) {
  if (!products.some((product) => !needsPrice(product))) return "No cost yet";
  return `Cost $${totalCost.toFixed(2)}${products.some(needsPrice) ? " so far" : ""}`;
}

// One service: its products in short rows. A tap opens a row; Edit swaps the row for the form.
export function UsageServiceCard({ service, highlight, editingId, editForm, addForm, onEdit, onRemove, onAdd }) {
  const [openId, setOpenId] = useState(null);
  const marked = highlight && service.products.some(needsPrice);
  // The main product first, then the order the server sent.
  const products = [...service.products].sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  return (
    <Card role="group" aria-label={service.serviceType} className={cn("mb-3 p-4", marked && "border-warn-fg ring-2 ring-warn-bg")}>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2 className="inv-detail-title !m-0">{service.serviceType}</h2>
        <span className="shrink-0 text-ui-body text-ink-secondary u-nums">{costText(service)}</span>
      </div>
      {products.map((product) => (editingId === product.id ? (
        <div key={product.id} className="py-3">
          <h3 className="inv-detail-title">{product.productName}</h3>
          {editForm}
        </div>
      ) : (
        <Fragment key={product.id}>
          <UsageRow product={product} open={openId === product.id} highlight={highlight}
            onToggle={() => setOpenId(openId === product.id ? null : product.id)} />
          {openId === product.id && (
            <UsageDetails product={product} onEdit={() => onEdit(product)} onRemove={() => onRemove(product)} />
          )}
        </Fragment>
      )))}
      {addForm ? <div className="mt-3">{addForm}</div> : (
        <Button variant="primary" className="mt-3 w-full md:w-auto" onClick={onAdd}>Add product</Button>
      )}
    </Card>
  );
}

// Adds a product to a service, or (without the product list) edits one that is there.
export function UsageForm({ products, row, setRow, unitOpts, saving, action, onSave, onCancel }) {
  const set = (key, value) => setRow((prev) => ({ ...prev, [key]: value }));
  return (
    <div className="grid grid-cols-2 items-end gap-3 md:grid-cols-4">
      {products && (
        <Field label="Product" className="col-span-full">
          <Select value={row.productId} onChange={(e) => set("productId", e.target.value)}>
            <option value="">Select...</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Field>
      )}
      <Field label="Amount">
        <Input type="number" inputMode="decimal" step="0.01" value={row.usageAmount} onChange={(e) => set("usageAmount", e.target.value)} />
      </Field>
      <Field label="Unit">
        <Select value={row.usageUnit} onChange={(e) => set("usageUnit", e.target.value)}>
          {unitOpts.map((u) => <option key={u} value={u}>{unitText(u)}</option>)}
        </Select>
      </Field>
      <Field label="Per 1,000 sq ft">
        <Input type="number" inputMode="decimal" step="0.001" value={row.usagePer1000sf} onChange={(e) => set("usagePer1000sf", e.target.value)} />
      </Field>
      <Checkbox label="Main product" checked={row.isPrimary} onChange={(e) => set("isPrimary", e.target.checked)} />
      <Field label="Notes" className="col-span-full">
        <Input value={row.notes} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <div className="col-span-full grid grid-cols-2 gap-2">
        <Button variant="ghost" className="w-full" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" className="w-full" disabled={saving} onClick={onSave}>{action}</Button>
      </div>
    </div>
  );
}
