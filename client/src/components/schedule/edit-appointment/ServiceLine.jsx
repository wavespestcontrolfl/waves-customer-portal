// admin-ui-standard: v1
import BigJobDurationWarning from '../BigJobDurationWarning';
import { Button, Field, FormGrid, Input, Select } from '../../ui';
import { LineDiscount } from './LineDiscount';
import { ServicePicker } from './ServicePicker';

const REMOVE_LOCKED = "This visit carries a legacy discount and its original price was never recorded, so lines can't be removed here. Set the primary service's price and save first, then remove it.";

function DollarInput(props) {
  return (
    <div className="relative">
      <span aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-16 text-ink-secondary">$</span>
      <Input {...props} style={{ paddingLeft: 28 }} />
    </div>
  );
}

function LineHeading({ label, serviceType, picking, onPick, onRemove, removeLocked, saving }) {
  const name = serviceType || 'service';
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <div className="ui-label text-ink-secondary">{label}</div>
        {onRemove && (
          <Button variant="ghost" aria-label={`Remove ${name}`} disabled={removeLocked} title={removeLocked ? REMOVE_LOCKED : undefined} onClick={onRemove}>Remove</Button>
        )}
      </div>
      {!picking && (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{serviceType || 'Select service'}</div>
          <Button className="shrink-0" aria-label={onRemove ? `Change ${name}` : undefined} disabled={saving} onClick={onPick}>Change</Button>
        </div>
      )}
    </div>
  );
}

function StaffFields({ staff, onField }) {
  return (
    <>
      <Field label="Staff">
        <Select value={staff.technicianId} onChange={(e) => onField('technicianId', e.target.value)}>
          <option value="">Unassigned</option>
          {(staff.technicians || []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      {staff.scope && (
        <Field label="Apply staff change to">
          <Select value={staff.scope.value} onChange={(e) => staff.scope.onChange(e.target.value)}>
            <option value="this_only">This appointment only</option>
            <option value="following">This and following appointments</option>
            <option value="series">All appointments in series</option>
          </Select>
        </Field>
      )}
    </>
  );
}

function PriceScope({ scope }) {
  return (
    <div>
      <Field label="Apply price & service change to">
        <Select value={scope.value} onChange={(e) => scope.onChange(e.target.value)}>
          <option value="this_only">This appointment only</option>
          <option value="following">This and following appointments</option>
        </Select>
      </Field>
      <div className="mt-1 text-14 text-ink-secondary">
        Also covers visits the plan adds later. Applies to the main service line only.
        {scope.firstVisit
          ? ' Add-on changes saved on this first visit still carry into visits the plan adds later.'
          : ' Add-on lines stay per-appointment.'}
      </div>
    </div>
  );
}

// One service on the visit. `onField(key, value)` writes to the line's own state; `onRemove` marks an add-on.
// `storedKey` and `storedLabel` are what THIS line was saved with, never the primary's.
export function ServiceLine({
  label, line, onField, onRemove, removeLocked, picker, storedKey, storedLabel, staff, priceScope, discount, saving,
}) {
  const { serviceType, estimatedDuration, price } = line;
  const named = (word) => (onRemove ? `${word} for ${serviceType || 'service'}` : undefined);
  return (
    <div className={`space-y-4 ${onRemove ? 'border-t border-hairline border-zinc-200 pt-2' : ''}`}>
      <LineHeading label={label} serviceType={serviceType} picking={picker.open} onPick={picker.onOpen}
        onRemove={onRemove} removeLocked={removeLocked} saving={saving} />
      {picker.open && (
        <ServicePicker groups={picker.groups} storedKey={storedKey} storedLabel={storedLabel} openCategory={picker.category}
          onOpenCategory={picker.onCategory} onField={onField} onPicked={picker.onClose} disabled={saving} />
      )}
      {staff && <StaffFields staff={staff} onField={onField} />}
      <FormGrid>
        <Field label="Duration (minutes)">
          <Input type="number" aria-label={named('Duration (minutes)')} value={estimatedDuration} onChange={(e) => onField('estimatedDuration', e.target.value)} />
        </Field>
        <Field label="Price">
          <DollarInput type="number" min={0} step={0.01} placeholder="0.00" aria-label={named('Price')} value={price} disabled={saving}
            onChange={(e) => onField('price', e.target.value)} />
        </Field>
      </FormGrid>
      <BigJobDurationWarning serviceType={serviceType} fallbackServiceType={storedLabel} durationMinutes={estimatedDuration} />
      {priceScope && <PriceScope scope={priceScope} />}
      {discount && <LineDiscount {...discount} serviceType={serviceType} disabled={saving} />}
    </div>
  );
}
