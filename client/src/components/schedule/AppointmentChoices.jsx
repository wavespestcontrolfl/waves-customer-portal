// admin-ui-standard: v1
// The on/off and pick-one choices of the New Appointment window (rule 29: a switch, never a checkbox or a circle).
import { Switch, SwitchRow } from '../ui';

const GROUP = 'm-0 border-0 p-0';
const LEGEND = 'mb-1 p-0 text-14 font-medium text-ink-secondary';

export const TextConfirmation = ({ on, onChange }) => <SwitchRow label="Text confirmation" checked={on} onChange={onChange} />;

export function CollectPrepayment({ on, replacesAnnual, disabled, onChange }) {
  return <SwitchRow label={`Collect prepayment${replacesAnnual ? ' in person (turns off the annual-prepay invoice)' : ''}`} checked={on} disabled={disabled} onChange={onChange} />;
}

export const PropertySwitch = ({ street, on, disabled, onPick }) => <Switch aria-label={`Service address ${street}`} checked={on} disabled={disabled} onChange={onPick} />;

export function CallChoice({ calls, labelFor, pickedId, onPick }) {
  return (
    <fieldset className={GROUP}>
      <legend className={LEGEND}>{calls.length > 1 ? 'Pick the call this visit is for' : 'This call'}</legend>
      {calls.map((call) => <SwitchRow key={call.id} label={labelFor(call)} checked={pickedId === call.id} onChange={() => onPick(call.id)} />)}
    </fieldset>
  );
}

// How the customer is asked for a card: 'text', 'here' or 'none'. Turning one on turns the other off. With both off
// nobody is asked, so when a card is required turning one off turns the other on.
export function CardChoice({ value, inPerson, required, onChange }) {
  if (!inPerson) return <SwitchRow label="Text card link" checked={value === 'text'} disabled={required} onChange={(on) => onChange(on ? 'text' : 'none')} />;
  const off = (other) => (required ? other : 'none');
  return (
    <fieldset className={GROUP}>
      <legend className={LEGEND}>Card for Auto Pay</legend>
      <SwitchRow label="Text the link" checked={value === 'text'} onChange={(on) => onChange(on ? 'text' : off('here'))} />
      <SwitchRow label="Show the code" checked={value === 'here'} onChange={(on) => onChange(on ? 'here' : off('text'))} />
    </fieldset>
  );
}

export function BoosterMonthSwitches({ months, selected, disabled, onToggle }) {
  return (
    <div className="px-3">
      {months.map((m) => (
        <SwitchRow key={m.value} label={m.label} name={`Booster month ${m.value}`} checked={selected.includes(m.value)} disabled={disabled} onChange={() => onToggle(m.value)} />
      ))}
    </div>
  );
}
