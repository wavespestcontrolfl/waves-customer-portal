// admin-ui-standard: v1
import { Button, CloseButton, Field, Input } from '../../ui';
import AutoDispatchLockSwitch from '../AutoDispatchLockSwitch';
import AvailabilityStrip from '../AvailabilityStrip';
import SameDayJobs from '../SameDayJobs';
import SeriesMoveNotice from '../SeriesMoveNotice';
import SlotConflictNotice from '../SlotConflictNotice';
import MoveNotificationSection from '../TimePromiseChoice';
import { MoveStopChoice } from '../VisitEditChoices';
import { VisitCorrectionFields } from '../VisitCorrections';
import { EditSection } from './EditSection';
import { RepeatFields } from './RepeatFields';

// The shared notices draw their own box on other screens. Here the section is the box.
const NO_BOX = { background: 'transparent', border: 0, padding: 0 };

function DateAndTimes({ form, onField, onStart }) {
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
      <Field label="Date" className="col-span-2 min-w-0 md:col-span-1">
        <Input type="date" value={form.scheduledDate} onChange={(e) => onField('scheduledDate', e.target.value)} />
      </Field>
      <Field label="Start" className="min-w-0">
        <Input type="time" value={form.windowStart} onChange={(e) => onStart(e.target.value)} />
      </Field>
      <Field label="End" className="min-w-0">
        <Input type="time" value={form.windowEnd} onChange={(e) => onField('windowEnd', e.target.value)} />
      </Field>
    </div>
  );
}

function SharedStop({ stop, disabled }) {
  const { count, names, value, onChange, planStays, techChanged } = stop;
  return (
    <div role="group" aria-label="How to move this stop" data-testid="combo-move-choice" className="text-14 text-ink-primary">
      <div className="font-medium">
        This stop has {count} services{names?.length === count ? ` (${names.join(', ')})` : ''}.
      </div>
      <MoveStopChoice value={value} disabled={disabled} onChange={onChange} />
      {planStays && (
        <div data-testid="combo-move-scope" className="text-ink-secondary">
          Only this visit moves{techChanged ? ' and changes technician' : ''}. Later visits in the plan stay where they are{techChanged ? ', with their technician' : ''}.
        </div>
      )}
    </div>
  );
}

// Never searched on open: each search can pay for Google road lookups (owner 2026-12-27).
function OpenTimes({ openTimes, service, form }) {
  const { offered, shown, closable, setRequested, availability, onPick } = openTimes;
  if (offered && !shown) {
    return <Button data-testid="find-open-times-btn" className="w-full" onClick={() => setRequested(true)}>Find open times</Button>;
  }
  if (!shown) return null;
  return (
    <div>
      {closable && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="m-0 text-16 font-medium text-ink-primary">Open times</h3>
          <CloseButton label="Close open times" onClick={() => setRequested(false)} />
        </div>
      )}
      <AvailabilityStrip
        techPick visit={service}
        availability={availability}
        currentDate={form.scheduledDate}
        currentStart={form.windowStart}
        currentTechnicianId={form.technicianId}
        onPick={onPick}
        style={NO_BOX}
      />
    </div>
  );
}

export function TimeSection({
  service, saving, form, onField, onStart, stop, seriesNotice, conflicts, shiftWarning, openTimes, onLinkedChange,
  corrections, move, locked, setLocked, repeat,
}) {
  return (
    <EditSection section="time" title="Date and time" className="order-3">
      <DateAndTimes form={form} onField={onField} onStart={onStart} />
      {stop && <SharedStop stop={stop} disabled={saving} />}
      {seriesNotice && <SeriesMoveNotice {...seriesNotice} style={NO_BOX} />}
      <SlotConflictNotice conflicts={conflicts} shiftWarning={shiftWarning} style={NO_BOX} />
      <OpenTimes openTimes={openTimes} service={service} form={form} />
      <div className="hidden sm:block sm:empty:hidden"><SameDayJobs plain visitId={service.id} onChanged={onLinkedChange} /></div>
      {corrections.completed && <div className="[&>*]:mb-0"><VisitCorrectionFields corrections={corrections} office /></div>}
      {move
        ? <MoveNotificationSection plain service={service} locked={locked} setLocked={setLocked} disabled={saving} {...move} />
        : <AutoDispatchLockSwitch plain service={service} checked={locked} onChange={setLocked} disabled={saving} />}
      <RepeatFields {...repeat} />
    </EditSection>
  );
}
