// admin-ui-standard: v1
import { Button } from "../../../components/ui/Button";
import { Field } from "../../../components/ui/Field";
import { Input } from "../../../components/ui/Input";

// The Cc and Bcc lines of a reply or a new email. `copies` has no lines until someone opens
// them; `everyone` (a reply only) is the Cc line that answers the whole conversation.
export default function CopyFields({ id, copies, everyone, disabled, onChange }) {
  if (copies?.cc === undefined) return <div className="flex flex-wrap gap-2">
    {everyone && <Button variant="secondary" disabled={disabled} onClick={() => onChange({ cc: everyone, bcc: "" })}>Reply all</Button>}
    <Button variant="ghost" disabled={disabled} onClick={() => onChange({ cc: "", bcc: "" })}>Cc / Bcc</Button>
  </div>;
  const line = (name, label) => <Field id={`${id}-${name}`} label={label}>
    <Input inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" disabled={disabled}
      placeholder="Separate addresses with commas" value={copies[name]} onChange={(event) => onChange({ cc: copies.cc, bcc: copies.bcc, [name]: event.target.value })} />
  </Field>;
  return <div className="space-y-3">
    {line("cc", "Cc")}
    {line("bcc", "Bcc")}
    <Button variant="ghost" disabled={disabled} onClick={() => onChange(null)}>Remove Cc and Bcc</Button>
  </div>;
}
