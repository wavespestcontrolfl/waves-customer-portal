// admin-ui-standard: v1
import { Button, Field, FormGrid, Input, Select } from '../../ui';

export function PrepaidRow({ service, onEdit }) {
  const series = service.prepaidSeriesContext;
  const more = series?.futureCoveredVisits > 0 ? ` · ${series.futureCoveredVisits} more covered` : '';
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="text-14 text-ink-primary">
        <div className="font-medium">
          {`Prepaid $${Number(service.prepaidAmount).toFixed(2)}${service.prepaidMethod ? ` · ${String(service.prepaidMethod).replace(/_/g, ' ')}` : ''}`}
        </div>
        {series?.totalCoveredVisits > 1 && <div>{`Visit ${series.visitNumber || '?'} of ${series.totalVisitsInSeries}${more}`}</div>}
      </div>
      <Button className="min-w-[88px] shrink-0" aria-label="Edit prepaid" onClick={onEdit}>Edit</Button>
    </div>
  );
}

const presetText = (d) => `${d.name} - ${d.discount_type === 'percentage'
  ? `${Number(d.amount).toFixed(d.amount % 1 ? 2 : 0)}%`
  : `$${Number(d.amount).toFixed(2)}`}`;

function CustomDiscount({ type, onType, amount, onAmount, disabled }) {
  const percent = type === 'percentage';
  return (
    <FormGrid>
      <Field label="Discount type">
        <Select value={type} disabled={disabled} onChange={(e) => onType(e.target.value)}>
          <option value="">Select</option>
          <option value="percentage">Percentage (%)</option>
          <option value="fixed_amount">Amount ($)</option>
        </Select>
      </Field>
      {type && (
        <Field label={percent ? 'Amount (%)' : 'Amount ($)'}>
          <Input type="number" min={0} step={percent ? 1 : 0.01} value={amount} disabled={disabled} onChange={(e) => onAmount(e.target.value)} />
        </Field>
      )}
    </FormGrid>
  );
}

// The discount on the whole visit. `stored` is the one already saved on it, if any. `custom` is set while Custom is picked.
export function VisitDiscount({ value, onChange, stored, presets, custom, locked, clearing, disabled }) {
  return (
    <>
      <div>
        <Field label="Discount">
          <Select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
            <option value="">None</option>
            {stored && <option value={stored.value}>{stored.label}</option>}
            {presets.map((d) => <option key={d.id} value={d.id}>{presetText(d)}</option>)}
            <option value="custom">Custom</option>
          </Select>
        </Field>
        {locked && (
          <div className="mt-1 text-14 text-ink-secondary">Discounts can't be changed on this legacy visit until its primary price is re-entered.</div>
        )}
        {clearing && <div className="mt-1 text-14 text-ink-secondary">The stored discount will be removed when you save.</div>}
      </div>
      {custom && <CustomDiscount {...custom} disabled={disabled} />}
    </>
  );
}
