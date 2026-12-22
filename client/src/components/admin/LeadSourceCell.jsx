import {
  Ban, HelpCircle, Globe2, Link2, Mail, MapPin, Megaphone, MessageCircle,
  MousePointer2, PhoneOff, Search, Sparkles, UserCheck, UserPlus, Users,
} from "lucide-react";
import googleAds from "../../assets/lead-sources/google-ads.png";
import googleBusiness from "../../assets/lead-sources/google-business-profile.png";
import chatgpt from "../../assets/lead-sources/chatgpt.png";
import copilot from "../../assets/lead-sources/copilot.png";

const marks = { google_ads: googleAds, google_business: googleBusiness, chatgpt, copilot };
const icons = {
  meta_ads: Megaphone, organic_search: Search, organic_social: Users,
  direct: MousePointer2, website: Globe2, offline: MapPin, referral: Link2,
  email: Mail, other_ai: Sparkles, ai_referral: Sparkles, self_reported: MessageCircle,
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

export default function LeadSourceCell({ evidence, legacySource, compact = false }) {
  const source = evidence || (legacySource
    ? { kind: "unknown", label: legacySource, detail: "Recorded CRM source" }
    : unavailable);
  const mark = marks[source.kind];
  const Icon = callerIcons[source.caller_type] || icons[source.kind] || HelpCircle;
  const strength = strengthLines(source);
  if (compact) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        {mark
          ? <img src={mark} alt="" width="16" height="16" className="shrink-0" />
          : <Icon size={16} aria-hidden className="shrink-0" />}
        <span>{[source.label, ...strength].join(" · ")}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-zinc-50 text-zinc-600">
        {mark
          ? <img src={mark} alt="" width="26" height="26" className="h-[26px] w-[26px] object-contain" />
          : <Icon size={18} strokeWidth={1.7} />}
      </span>
      <span className="min-w-0 text-14 leading-snug">
        <span className="block font-medium text-ink-primary">{source.label}</span>
        {source.detail && <span className="block text-ink-secondary">{source.detail}</span>}
        {strength.map((line) => <span key={line} className="block text-ink-secondary">{line}</span>)}
      </span>
    </span>
  );
}
