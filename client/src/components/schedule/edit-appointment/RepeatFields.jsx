// admin-ui-standard: v1
import { Field, Input, Select } from '../../ui';
import { RepeatSwitch } from '../VisitEditChoices';

const NTH = [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [5, '5th / last']];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WIDE = 'col-span-2 min-w-0 md:col-span-1';

function MonthlyDay({ nth, setNth, weekday, setWeekday }) {
  return (
    <>
      <Field label="Nth" className="min-w-0">
        <Select value={nth} onChange={(e) => setNth(parseInt(e.target.value))}>
          {NTH.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </Field>
      <Field label="Weekday" className="min-w-0">
        <Select value={weekday} onChange={(e) => setWeekday(parseInt(e.target.value))}>
          {WEEKDAYS.map((label, value) => <option key={label} value={value}>{label}</option>)}
        </Select>
      </Field>
    </>
  );
}

// `existing`: the plan is already booked, so the number is how many visits are left, not how many to make.
function PlanLength({ ongoing, setOngoing, count, setCount, existing, countLoading, countHint }) {
  const paired = !ongoing && !existing;
  return (
    <>
      <Field label="End repeating" className={paired ? 'min-w-0' : WIDE}>
        <Select value={ongoing ? 'never' : 'count'} onChange={(e) => setOngoing(e.target.value === 'never')}>
          <option value="never">Never</option>
          <option value="count">After count</option>
        </Select>
      </Field>
      {!ongoing && (
        <Field label={existing ? 'Visits left (this one included)' : 'Count'} help={countHint} className={paired ? 'min-w-0' : WIDE}>
          <Input type="number" min={existing ? 1 : 2} max={24} value={count} disabled={countLoading} onChange={(e) => setCount(parseInt(e.target.value) || 4)} />
        </Field>
      )}
    </>
  );
}

// An ongoing plan books more visits as these are done. "End repeating: Never" says so when that choice is shown.
function endingOf({ ongoing, count, lengthShown }) {
  if (ongoing) return lengthShown ? '' : ', then keeps repeating';
  return count > 6 ? `, +${count - 6} more` : ', then the plan ends';
}

export function RepeatFields(repeat) {
  const { on, locked, setOn, frequencies, frequency, setFrequency, lengthShown, intervalDays, setIntervalDays, weekendRule, setWeekendRule, dates } = repeat;
  return (
    <div className="space-y-4">
      <div><RepeatSwitch on={on} disabled={locked} onChange={setOn} /></div>
      {on && (
        <div className="grid grid-cols-2 items-start gap-4">
          <Field label="How often" className={WIDE}>
            <Select value={frequency} onChange={(e) => setFrequency(e.target.value)}>
              {frequencies.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </Select>
          </Field>
          {lengthShown && <PlanLength {...repeat} />}
          {frequency === 'monthly_nth_weekday' && <MonthlyDay {...repeat} />}
          {frequency === 'custom' && (
            <Field label="Days between visits" className={WIDE}>
              <Input type="number" min={1} max={365} value={intervalDays} onChange={(e) => setIntervalDays(parseInt(e.target.value) || 30)} />
            </Field>
          )}
          <Field label="Weekend rule" className={WIDE}>
            <Select value={weekendRule} onChange={(e) => setWeekendRule(e.target.value)}>
              <option value="allow">Allow weekends</option>
              <option value="forward">Move Sat/Sun to Monday</option>
              <option value="back">Move Sat/Sun to Friday</option>
            </Select>
          </Field>
        </div>
      )}
      {on && dates && <p data-testid="repeat-dates" className="m-0 text-14 text-ink-secondary">{dates.join(', ')}{endingOf(repeat)}</p>}
    </div>
  );
}
