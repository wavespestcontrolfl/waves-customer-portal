import { HelpCircle, Link2, MapPin, MousePointer2, Search, Sparkles, Users } from "lucide-react";
import { sourceMark } from "./brandMarks";

const icons = {
  organic_search: Search, organic_social: Users,
  direct: MousePointer2, offline: MapPin, referral: Link2, other_ai: Sparkles, ai_referral: Sparkles,
};
const unavailable = { kind: "unknown", label: "Source unknown", detail: "No verified source on file" };

export default function LeadSourceCell({ evidence, legacySource, compact = false }) {
  const source = evidence || (legacySource
    ? { kind: "unknown", label: legacySource, detail: "Recorded CRM source" }
    : unavailable);
  const Mark = sourceMark(source);
  const Icon = icons[source.kind] || HelpCircle;
  if (compact) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        {Mark
          ? <Mark size={20} />
          : <Icon size={16} aria-hidden className="shrink-0" />}
        <span>{source.label}</span>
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
        {source.detail && <span className="block text-ink-secondary">{source.detail}</span>}
      </span>
    </span>
  );
}
