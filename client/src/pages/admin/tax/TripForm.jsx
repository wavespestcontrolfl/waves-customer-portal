// admin-ui-standard: v1
// Add one trip by hand to Mileage. The keys of `form` are POST /admin/tax/mileage's own: the form is the body.
import { MoneySectionCard } from "../../../components/admin/MoneyLayout";
import { Button, CloseButton, Field, FormGrid, FormWide, Input, Select } from "../../../components/ui";

const PURPOSE = [["business", "Business"], ["personal", "Personal"], ["commute", "Commute"]];

export default function TripForm({ form, set, busy, saving, onSave, onClose }) {
  const box = (key, label, extra) => (
    <Field label={label}>
      <Input value={form[key]} disabled={busy} onChange={(e) => set({ [key]: e.target.value })} {...extra} />
    </Field>
  );
  return (
    <MoneySectionCard title="Add trip" className="md:max-w-[640px]" right={<CloseButton disabled={busy} onClick={onClose} />}>
      <div className="space-y-4 p-4">
        <FormGrid>
          {box("tripDate", "Date", { type: "date" })}
          {box("distanceMiles", "Miles", { type: "number", step: "0.1" })}
          <FormWide>{box("startAddress", "From")}</FormWide>
          <FormWide>{box("endAddress", "To")}</FormWide>
          <FormWide>
            <Field label="Trip purpose">
              <Select value={form.purpose} disabled={busy} onChange={(e) => set({ purpose: e.target.value })}>
                {PURPOSE.map(([value, words]) => <option key={value} value={value}>{words}</option>)}
              </Select>
            </Field>
          </FormWide>
        </FormGrid>
        <Button onClick={onSave} type="button" className="min-w-[88px]" disabled={busy} loading={saving}>Save</Button>
      </div>
    </MoneySectionCard>
  );
}
