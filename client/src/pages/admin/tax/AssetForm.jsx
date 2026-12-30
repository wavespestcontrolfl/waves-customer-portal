// admin-ui-standard: v1
// Add one piece of equipment to the tax asset list. `children` are the error line and the buttons.
import { Card, Field, FormGrid, FormWide, Input, Select, SwitchRow } from "../../../components/ui";

const CATEGORY = [["vehicle", "Vehicle"], ["equipment", "Equipment"], ["tool", "Tool"], ["technology", "Technology"]];
const METHOD = [["section_179", "Section 179"], ["MACRS", "MACRS"], ["SL", "Straight line"], ["bonus_100", "100% bonus"]];
const LIFE = [["3", "3-year"], ["5", "5-year"], ["7", "7-year"]];

export default function AssetForm({ form, set, busy, children }) {
  const vehicle = form.assetCategory === "vehicle";
  const box = (key, label, extra) => (
    <Field label={label}>
      <Input value={form[key]} disabled={busy} onChange={(e) => set({ [key]: e.target.value })} {...extra} />
    </Field>
  );
  const pick = (key, label, options, patch = (value) => ({ [key]: value })) => (
    <Field label={label}>
      <Select value={form[key]} disabled={busy} onChange={(e) => set(patch(e.target.value))}>
        {options.map(([value, words]) => <option key={value} value={value}>{words}</option>)}
      </Select>
    </Field>
  );
  // Vehicles are 5-year MACRS property, so a vehicle is never quietly put on the 7-year table.
  const category = (value) => ({ assetCategory: value, ...(value === "vehicle" && { usefulLifeYears: "5" }) });
  return (
    <Card className="mb-3 space-y-4 p-4 md:max-w-[640px]">
      <FormGrid>
        <FormWide>{box("name", "Name *")}</FormWide>
        <FormWide>{box("makeModel", "Make and model")}</FormWide>
        {pick("assetCategory", "Category", CATEGORY, category)}
        {box("purchaseDate", "Purchase date *", { type: "date" })}
        {box("purchaseCost", "Cost *", { type: "number", step: "0.01" })}
        {pick("depreciationMethod", "Method", METHOD)}
        {(vehicle || form.depreciationMethod === "MACRS") && pick("usefulLifeYears", "Recovery life", LIFE)}
        {vehicle && box("businessUsePct", "Business use %", { type: "number", min: "0", max: "100" })}
      </FormGrid>
      {vehicle && <SwitchRow label="§280F-exempt (heavy, >6,000 lb)" checked={form.luxuryAutoExempt} disabled={busy} onChange={(on) => set({ luxuryAutoExempt: on })} />}
      {children}
    </Card>
  );
}
