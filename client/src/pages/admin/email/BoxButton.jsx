// admin-ui-standard: v1
import { Loader2 } from "lucide-react";

// A round yellow button inside the email box, the same as in the Messages box.
export default function BoxButton({ label, icon: Icon, loading = false, disabled, ...rest }) {
  return <button type="button" title={label} aria-label={label} aria-busy={loading || undefined} disabled={disabled || loading}
    className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} {...rest}>
    {loading ? <Loader2 size={18} strokeWidth={2.2} className="animate-spin" aria-hidden /> : <Icon size={18} strokeWidth={2.2} aria-hidden />}
  </button>;
}
