// admin-ui-standard: v1
// Shared pieces of the Referrals tabs.
import { MobileActionScope } from "../../../components/admin/AdminMobileActionSlot";
import { PhoneMark } from "../../../components/admin/brandMarks";
import { ActionFeedback, Badge, Card, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { formatPhone } from "../../../lib/formatPhone";

const MILESTONE_LABELS = {
  advocate: "Advocate",
  ambassador: "Ambassador",
  champion: "Champion",
};

const ATTENTION = new Set(["sms_failed", "rejected"]);

const STATUS_LABELS = { sms_failed: "Text failed", signed_up: "Signed up", pending_service: "Waiting for service" };

export const words = (value) => {
  const text = String(value || "").replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

// "$1,416.00" from dollars (fd) or cents (fc). A missing amount reads as $0.00, never $NaN.
export const fd = (d) => (Number(d) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });

export const fc = (c) => fd((Number(c) || 0) / 100);

export const friendName = (r) =>
  r.referee_name || `${r.referral_first_name || ""} ${r.referral_last_name || ""}`.trim();

// "" when the referral has no promoter on record.
export const promoterName = (r) => [r.promoter_first, r.promoter_last].filter(Boolean).join(" ");

// A phone number as the other admin sections show one: the green phone, then (941) 555-0100.
export const Phone = ({ number }) => <span className="inline-flex items-center gap-2 u-nums"><PhoneMark size={20} />{formatPhone(number)}</span>;

// An overlay's opener takes focus before it opens: WebKit does not always focus a tapped button, and the overlay
// hands focus back to whatever held it.
export const opening = (open) => (event) => {
  event.currentTarget.focus({ preventScroll: true });
  open();
};

export const ROW = "border-b border-hairline border-zinc-200 px-4 py-3 last:border-b-0 [overflow-wrap:anywhere]";

export const LINK = "inline-flex min-h-11 items-center font-medium text-[var(--waves-ocean)] underline [overflow-wrap:anywhere] u-focus-ring";

export function PageFrame({ children }) {
  return <UiSurface className="mx-auto max-w-[1300px] pb-6 text-14 text-zinc-800">
    <MobileActionScope>{children}</MobileActionScope>
  </UiSurface>;
}

// "Pending" is the normal case in the queue and the payouts, so it is not printed.
export function StatusTag({ status }) {
  if (status === "pending") return null;
  return <Badge tone={ATTENTION.has(status) ? "alert" : "neutral"}>{STATUS_LABELS[status] || words(status)}</Badge>;
}

export function MilestoneTag({ level }) {
  if (!level || level === "none") return null;
  return <Badge tone="accent">{MILESTONE_LABELS[level] || words(level)}</Badge>;
}

export function Section({ title, children }) {
  return <Card className="min-w-0 self-start overflow-hidden">
    <CardHeader><CardTitle className="m-0">{title}</CardTitle></CardHeader>
    {children}
  </Card>;
}

export const Empty = ({ children }) => <ActionFeedback className="px-4 py-3">{children}</ActionFeedback>;

export const ErrorRow = ({ what, onRetry }) => <ActionFeedback error onRetry={onRetry}>Could not load {what}.</ActionFeedback>;
