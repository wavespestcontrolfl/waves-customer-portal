// admin-ui-standard: v1
import { useState } from "react";
import { Button } from "../../../components/ui/Button";
import { Field } from "../../../components/ui/Field";
import { Input } from "../../../components/ui/Input";
import { earliestPick, formatSendAt } from "./scheduleSend";

// Preset times and "Pick date & time", for Schedule send and Snooze. Times are Eastern:
// onChoose gets the wall-clock string.
export default function TimeChoices({ presets, action, onChoose }) {
  const [pick, setPick] = useState(null);
  const min = earliestPick();
  if (pick === null) return <>
    {presets.map((preset) => <button key={preset.key} type="button" onClick={() => onChoose(preset.sendAt)}
      className="u-focus-ring flex min-h-11 w-full items-center justify-between gap-3 rounded-sm border-0 bg-white px-2 text-left hover:bg-zinc-50">
      <span>{preset.label}</span><span className="u-nums text-ink-secondary">{formatSendAt(preset.sendAt)}</span>
    </button>)}
    <button type="button" onClick={() => setPick(min)}
      className="u-focus-ring flex min-h-11 w-full items-center rounded-sm border-0 border-t-hairline border-zinc-200 bg-white px-2 text-left hover:bg-zinc-50">
      Pick date &amp; time
    </button>
  </>;
  return <div className="space-y-2 p-2">
    <Field id="schedule-send-at" label="Date and time (Eastern)">
      <Input type="datetime-local" value={pick} min={min} onChange={(event) => setPick(event.target.value)} />
    </Field>
    <div className="grid grid-cols-2 gap-2">
      <Button variant="ghost" onClick={() => setPick(null)}>Back</Button>
      <Button disabled={!pick || pick < min} onClick={() => onChoose(pick)}>{action}</Button>
    </div>
  </div>;
}
