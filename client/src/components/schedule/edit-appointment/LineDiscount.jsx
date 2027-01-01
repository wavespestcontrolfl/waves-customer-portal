// admin-ui-standard: v1
import { Button, Field, Select } from '../../ui';

function discountAmountText({ discount_type: type, amount }) {
  // A free service takes off the whole line, so "$0.00" would be wrong.
  if (type === 'free_service') return 'Free';
  if (type === 'percentage' || type === 'variable_percentage') return `${Number(amount)}%`;
  return `$${Number(amount || 0).toFixed(2)}`;
}

function ChosenDiscount({ discount, dollars, serviceType, onRemove, disabled }) {
  return (
    <div>
      <div className="ui-label">Line discount</div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-14 text-ink-primary">
          <div className="[overflow-wrap:anywhere]">{discount.name || 'Discount'}</div>
          <div className="u-nums text-ink-secondary">{`${discountAmountText(discount)} · ($${Number(dollars || 0).toFixed(2)})`}</div>
        </div>
        <Button variant="ghost" aria-label={`Remove line discount for ${serviceType || 'service'}`} disabled={disabled} onClick={onRemove}>Remove</Button>
      </div>
    </div>
  );
}

// `locked`: this line's price before its discount was never recorded. There is no picker then, so the stored net
// can never be posted as a new discount's base price and discounted twice.
export function LineDiscount({ locked, discount, dollars, options, optionLabel, serviceType, onChange, disabled }) {
  if (locked) {
    return (
      <div>
        <div className="ui-label">Line discount</div>
        <div className="text-14 text-ink-secondary">Discount can't be changed on this legacy line until its price is re-entered.</div>
      </div>
    );
  }
  if (discount) {
    return <ChosenDiscount discount={discount} dollars={dollars} serviceType={serviceType} disabled={disabled} onRemove={() => onChange('')} />;
  }
  return (
    <div>
      <Field label="Line discount">
        <Select value="" aria-label={`Line discount for ${serviceType || 'service'}`} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          <option value="">None</option>
          {options.map((d) => <option key={d.id} value={d.id}>{optionLabel(d)}</option>)}
        </Select>
      </Field>
      <div className="mt-1 text-14 text-ink-secondary">Picking one treats the Price above as the amount before this discount.</div>
    </div>
  );
}
