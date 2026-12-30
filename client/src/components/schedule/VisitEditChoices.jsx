// admin-ui-standard: v1
// The on/off and pick-one choices of the Edit appointment window (rule 29: a switch, never a checkbox or a circle).
import { SwitchRow } from '../ui';

export const RepeatSwitch = ({ on, disabled, onChange }) => <SwitchRow label="Repeat" checked={on} disabled={disabled} onChange={onChange} />;
export const InvoiceOnCompletion = ({ on, onChange }) => <SwitchRow label="Create invoice on completion" checked={on} onChange={onChange} />;

// One of the two is always on: turning one off turns the other on.
export function MoveStopChoice({ value, disabled, onChange }) {
  return (
    <>
      <SwitchRow label="Move all of them together" checked={value === 'together'} disabled={disabled} onChange={(on) => onChange(on ? 'together' : 'separate')} />
      <SwitchRow label="Separate: move only this service" checked={value === 'separate'} disabled={disabled} onChange={(on) => onChange(on ? 'separate' : 'together')} />
    </>
  );
}
