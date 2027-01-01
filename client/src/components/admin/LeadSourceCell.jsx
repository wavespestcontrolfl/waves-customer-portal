import {
  Ban, HelpCircle, Link2, MapPin, MessageCircle, MousePointer2, PhoneOff, Search, Sparkles, UserCheck, UserPlus, Users,
} from "lucide-react";
import { sourceMark } from "./brandMarks";

const icons = {
  organic_search: Search, organic_social: Users,
  direct: MousePointer2, offline: MapPin, referral: Link2,
  other_ai: Sparkles, ai_referral: Sparkles, self_reported: MessageCircle,
};
// A call with no proven source says who called (call-caller-type.js).
const callerIcons = {
  existing_customer: UserCheck, new_lead: UserPlus, spam_vendor: Ban, short_call: PhoneOff,
};
const unavailable = { kind: "unknown", label: "Source unknown", detail: "No verified source on file" };

// Leads only: how sure we are of how they found us (sourceStrengthForLead). Nothing
// is added when the label already says it ("... (customer said)", "Source unknown").
function strengthLines({ kind, strength, said }) {
  if (!strength || kind === "self_reported" || (strength === "unknown" && kind === "unknown")) return [];
  if (strength === "unknown") return ["How they found us: unknown"];
  return [
    strength === "proven" && "Proven",
    said && `${said.who === "caller" ? "Caller" : "Customer"} said: ${said.answer}`,
  ].filter(Boolean);
}

/** The town of a Google Business Profile ("GBP — Parrish" is stored; staff see "Parrish"), or "". */
export function profileTown(source) {
  return (source?.kind === "google_business" && /^GBP\s*[—–-]\s*(.+)$/.exec(source.detail || "")?.[1]) || "";
}

export default function LeadSourceCell({ evidence, legacySource, compact = false }) {
  const source = evidence || (legacySource
    ? { kind: "unknown", label: legacySource, detail: "Recorded CRM source" }
    : unavailable);
  const Mark = sourceMark(source);
  const Icon = callerIcons[source.caller_type] || icons[source.kind] || HelpCircle;
  const strength = strengthLines(source);
  const town = profileTown(source);
  if (compact) {
    // Nothing to say on a lead's row. The open lead says why the source is not known.
    if (source.kind === "unknown" && source.label === unavailable.label) return null;
    return (
      <span className="flex min-w-0 items-center gap-1">
        {Mark
          ? <Mark size={20} />
          : <Icon size={16} aria-hidden className="shrink-0" />}
        <span>{[source.label, town, ...strength].filter(Boolean).join(" · ")}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-zinc-50 text-zinc-600">
        {Mark
          ? <Mark size={26} />
          : <Icon size={18} strokeWidth={1.7} />}
      </span>
      <span className="min-w-0 text-14 leading-snug">
        <span className="block font-medium text-ink-primary">{source.label}</span>
        {source.detail && <span className="block text-ink-secondary">{town || source.detail}</span>}
        {strength.map((line) => <span key={line} className="block text-ink-secondary">{line}</span>)}
      </span>
    </span>
  );
}
