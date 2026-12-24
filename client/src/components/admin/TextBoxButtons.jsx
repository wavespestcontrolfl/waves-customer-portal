// admin-ui-standard: v1
// Rewrite and Quick Links, the two buttons every text message box puts before
// the plus and the mic (SmsTalkComposer `extra`).
import { Link2, Loader2, Sparkles } from "lucide-react";

function RoundButton({ icon: Icon, busy, ...rest }) {
  return (
    <button type="button" className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} {...rest}>
      {busy
        ? <Loader2 size={18} strokeWidth={2.2} className="animate-spin" aria-hidden />
        : <Icon size={18} strokeWidth={2.2} aria-hidden />}
    </button>
  );
}

export function RewriteButton(props) {
  return <RoundButton icon={Sparkles} aria-label="Rewrite message in Waves tone" title="Rewrite in Waves tone" {...props} />;
}

// Focus moves to the button first, so the phone keyboard is down before the sheet opens.
export function QuickLinksButton({ open, onOpen, ...props }) {
  return (
    <RoundButton
      icon={Link2}
      aria-label="Quick Links"
      title="Quick Links — insert a link or send a prep guide"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onOpen();
      }}
      {...props}
    />
  );
}
