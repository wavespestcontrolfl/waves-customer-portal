import {
  MessageSquare,
  Phone,
  Calendar,
  FileText,
  FilePlus2,
  Edit3,
  Send,
  CheckCircle2,
  PlayCircle,
  Clock,
  Link2,
  DollarSign,
} from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import { cn } from "../ui/cn";
import { callViaBridge } from "./CallBridgeLink";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";

/**
 * Persistent bottom action bar for mobile admin detail views.
 * Default offset is 56px above the bottom safe area — a holdover from
 * the now-retired MobileAdminShell tab bar; left in place for layout
 * continuity until the mobile shell is re-thought.
 * Only activates at viewport < 768px. Desktop continues using inline actions.
 *
 * Each action is a full-height equal-width column (not a pill) — icon 20px top,
 * label 11px bottom. Primary action uses Waves primary styling; others neutral.
 */
/**
 * @param {object} p
 * @param {Array} p.actions  array of action descriptors (see variants below)
 * @param {string} [p.className]
 * @param {boolean} [p.standalone=false]  true when rendered inside a full-screen
 *   overlay (e.g. Customer360Profile). Anchors to the viewport bottom and fills
 *   the home-indicator safe area with padding so scrolling content cannot peek
 *   underneath.
 */
export default function StickyActionBar({
  actions,
  className,
  standalone = false,
}) {
  if (!actions?.length) return null;
  // --keyboard-inset (useAdminViewport) lifts the bar above the iOS keyboard
  // in the Safari-bookmark shell; 0px whenever the keyboard is closed.
  // Standalone anchors at bottom=var(--keyboard-inset) and extends its solid
  // surface across env(safe-area-inset-bottom) via paddingBottom when the
  // keyboard is closed, collapsing that pad to 0px while the keyboard is open.
  const style = standalone
    ? {
        bottom: "var(--keyboard-inset, 0px)",
        paddingBottom:
          "max(0px, calc(env(safe-area-inset-bottom, 0px) - var(--keyboard-inset, 0px)))",
      }
    : {
        bottom:
          "calc(56px + env(safe-area-inset-bottom, 0px) + var(--keyboard-inset, 0px))",
      };
  return (
    <div
      role="toolbar"
      aria-label="Actions"
      className={cn(
        "admin-sticky-action-bar md:hidden fixed left-0 right-0 bg-white border-0 border-t border-solid border-zinc-200",
        standalone ? "z-[1001]" : "z-30",
        className,
      )}
      style={style}
    >
      {" "}
      <div className="flex items-stretch h-14">
        {actions.map((a, i) => (
          <ActionColumn key={a.key || i} action={a} />
        ))}
      </div>{" "}
    </div>
  );
}

function ActionColumn({ action }) {
  const inRouter = useInRouterContext();
  const {
    icon: Icon,
    label,
    onClick,
    href,
    disabled,
    primary,
    danger,
  } = action;
  const cls = cn(
    "flex-1 flex flex-col items-center justify-center gap-1 transition-colors no-underline appearance-none",
    "border-0 border-r border-solid border-zinc-200 last:border-r-0",
    primary && !disabled && "ui-btn-primary bg-zinc-900 text-white",
    !primary && !danger && !disabled && "bg-transparent text-zinc-900 active:bg-zinc-50",
    danger && !disabled && "bg-transparent text-alert-fg active:bg-alert-bg",
    disabled && "bg-transparent text-zinc-300",
  );

  const content = (
    <>
      {Icon ? <Icon size={20} strokeWidth={primary ? 2.25 : 1.75} /> : null}
      <span className="text-[11px] leading-none tracking-label font-medium uppercase">
        {label}
      </span>{" "}
    </>
  );

  if (href && !disabled) {
    if (inRouter && href.startsWith("/")) {
      return (
        <Link to={href} className={cls}>
          {content}
        </Link>
      );
    }
    return (
      <a href={href} className={cls}>
        {content}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={cls}>
      {content}
    </button>
  );
}

// ─── Prebuilt variants ────────────────────────────────────────────────────

export function customerEstimateHref(customer) {
  const params = new URLSearchParams();
  const customerId = customer?.id || customer?.customerId;
  if (customerId) params.set("customerId", customerId);
  const fullName = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim() || customer?.name || "";
  if (customer?.address) params.set("address", customer.address);
  if (fullName) params.set("customerName", fullName);
  if (customer?.phone) params.set("customerPhone", customer.phone);
  if (customer?.email) params.set("customerEmail", customer.email);
  const query = params.toString();
  return query ? `/admin/estimates?${query}` : "/admin/estimates";
}

// The staff page for one estimate (the Estimates workspace, scrolled to it).
// Staff-only: it is an admin route, never the customer's token link.
export function adminEstimateHref(estimateId) {
  return `/admin/estimates?estimateId=${encodeURIComponent(estimateId)}`;
}

export function CustomerActionBar({ customer, standalone }) {
  // The call bridge is owner-only: a technician login gets no Call action. Invoices, estimates and booking are
  // office pages too, so the same login gets no Invoice, Estimate or Book (they lead to a bounce or a 403). The
  // role is the shell's; unknown (a unit test) counts as the office, as useCanAccessCalls does.
  const isOffice = useCanAccessCalls();
  const canCall = isOffice;
  const phone = customer?.phone;
  const customerId = customer?.id || customer?.customerId;

  // Hoisted so both the Estimate prefill URL and the Call action can use it
  // (the Call onClick below references fullName).
  const fullName =
    `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim() ||
    customer?.name ||
    "";

  // Build the Estimate prefill URL from whatever customer fields we have.
  // Falls back to /admin/estimates with no params (lands on Leads tab) when
  // the caller didn't pass enriched customer data.
  const estimateHref = customerEstimateHref(customer);

  return (
    <StickyActionBar
      standalone={standalone}
      actions={[
        {
          key: "text",
          icon: MessageSquare,
          label: "Text",
          // A technician's text names the customer: the server refuses a technician's text with no customer.
          href: phone
            ? `/admin/communications?phone=${encodeURIComponent(phone)}&action=sms${!isOffice && customerId ? `&customerId=${encodeURIComponent(customerId)}&thread=${encodeURIComponent(customerId)}` : ""}`
            : undefined,
          disabled: !phone,
        },
        ...(canCall ? [{
          key: "call",
          icon: Phone,
          label: "Call",
          onClick: phone ? () => callViaBridge(phone, fullName, undefined, customerId) : undefined,
          disabled: !phone,
        }] : []),
        ...(isOffice ? [
          {
            key: "estimate",
            icon: FilePlus2,
            label: "Estimate",
            href: estimateHref,
          },
          {
            key: "book",
            icon: Calendar,
            label: "Book",
            href: customerId
              ? `/admin/schedule?customer=${customerId}`
              : undefined,
            primary: true,
            disabled: !customerId,
          },
          {
            key: "invoice",
            icon: FileText,
            label: "Invoice",
            href: customerId
              ? `/admin/invoices?customer=${customerId}`
              : undefined,
            disabled: !customerId,
          },
        ] : []),
      ]}
    />
  );
}

export function EstimateActionBar({
  estimateId,
  onEdit,
  onSend,
  onConvert,
  status,
}) {
  const canSend =
    status !== "sent" && status !== "accepted" && status !== "declined";
  const canConvert = status === "accepted";
  return (
    <StickyActionBar
      actions={[
        { key: "edit", icon: Edit3, label: "Edit", onClick: onEdit },
        {
          key: "send",
          icon: Send,
          label: "Send",
          onClick: onSend,
          disabled: !canSend,
          primary: !canConvert,
        },
        {
          key: "convert",
          icon: CheckCircle2,
          label: "Convert",
          onClick: onConvert,
          disabled: !canConvert,
          primary: canConvert,
        },
      ]}
    />
  );
}

export function JobActionBar({ status, onStart, onReschedule, onComplete }) {
  const canStart = status === "scheduled" || status === "pending";
  const canComplete = status === "in_progress" || status === "started";
  return (
    <StickyActionBar
      actions={[
        {
          key: "start",
          icon: PlayCircle,
          label: "Start",
          onClick: onStart,
          disabled: !canStart,
          primary: canStart,
        },
        {
          key: "reschedule",
          icon: Clock,
          label: "Reschedule",
          onClick: onReschedule,
        },
        {
          key: "complete",
          icon: CheckCircle2,
          label: "Complete",
          onClick: onComplete,
          disabled: !canComplete,
          primary: canComplete,
        },
      ]}
    />
  );
}

export function InvoiceActionBar({
  invoiceId,
  onTextLink,
  onMarkPaid,
  onEdit,
  status,
}) {
  const canMarkPaid = status !== "paid" && status !== "voided";
  return (
    <StickyActionBar
      actions={[
        { key: "text", icon: Link2, label: "Text Link", onClick: onTextLink },
        {
          key: "paid",
          icon: DollarSign,
          label: "Mark Paid",
          onClick: onMarkPaid,
          disabled: !canMarkPaid,
          primary: canMarkPaid,
        },
        { key: "edit", icon: Edit3, label: "Edit", onClick: onEdit },
      ]}
    />
  );
}
