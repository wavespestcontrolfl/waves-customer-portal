// admin-ui-standard: v1
// Quote row actions shared by the desktop table and the phone list
// (EstimatesPageV2.jsx), so an action added here reaches both screens.
import React, { Suspense, useCallback, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  CalendarCheck,
  CalendarPlus,
  Check,
  ClipboardList,
  FileText,
  Flag,
  Link as LinkIcon,
  MessageSquare,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { lazyPanel } from "../../components/LazyPanel";
import { isPickReasonEstimate } from "./PipelineAnalytics";
import { canFollowUp, isOutWithCustomer } from "./quotes/quote-people";

const CreateAppointmentModal = lazyPanel(
  () => import("../../components/schedule/CreateAppointmentModal"),
  { dialog: "New appointment" },
);
const ICON = { size: 16, strokeWidth: 1.75 };

// The server refuses an in-place edit of a customer's own mint
// (admin-estimate-persistence.js REVISE_REFUSED_MINT_SOURCES), so the menus
// never offer one. It refuses any change to the one-time option or bill by invoice too.
export const EDIT_REFUSED_SOURCES = ["plan_restart", "plan_start"];
// An open portal plan-start quote is the customer's own booking: the server
// refuses a staff accept and an accept-on-book on it (409
// plan_start_self_serve), so its row offers neither Schedule nor Mark Won nor
// Annual Prepay. Once the customer accepts it, it books like any accepted
// estimate.
export function isOpenPlanStartQuote(estimate) {
  return estimate.source === "plan_start" && estimate.status !== "accepted";
}
// Schedule also covers a verbal "yes" before formal acceptance: it books the
// visit and records the win on book (POST /admin/schedule accept-on-book). For
// a lead's quote (no customer yet) the modal stages the customer from the
// quote's contact and the estimate is attached to them on book.
// An accepted quote whose own visit is on the calendar is already scheduled.
function acceptedAndBooked(estimate) {
  return (
    estimate.status === "accepted" &&
    Boolean(estimate.confirmedAppointment?.linked) &&
    !estimate.needsScheduling
  );
}
export function canScheduleEstimate(estimate) {
  return (
    !estimate.archivedAt &&
    !acceptedAndBooked(estimate) &&
    ["sent", "viewed", "accepted"].includes(estimate.status) &&
    !isOpenPlanStartQuote(estimate)
  );
}
function canToggleEstimateOptions(estimate) {
  return (
    !estimate.archivedAt &&
    ["draft", "sent", "viewed"].includes(estimate.status) &&
    !EDIT_REFUSED_SOURCES.includes(estimate.source)
  );
}
export function canMarkEstimateLost(estimate) {
  return (
    !estimate.archivedAt &&
    !estimate.repricePending &&
    ["sent", "viewed", "scheduled", "send_failed"].includes(estimate.status)
  );
}

// Urgent, one-time option and bill by invoice: PATCH /admin/estimates/:id, one request
// per quote and switch at a time. `applyToRows` takes a rows updater.
export function useEstimateToggles({
  adminFetch,
  applyToRows,
  refreshEstimates,
  confirm,
  notify,
}) {
  const [pendingKeys, setPendingKeys] = useState(() => new Set());
  const patchToggle = useCallback(
    async (estimate, field, failure) => {
      const key = `${estimate.id}:${field}`;
      if (pendingKeys.has(key)) return false;
      const value = !estimate[field];
      setPendingKeys((prev) => new Set(prev).add(key));
      try {
        await adminFetch(`/admin/estimates/${estimate.id}`, {
          method: "PATCH",
          body: JSON.stringify({ [field]: value }),
        });
        applyToRows((prev) =>
          prev.map((est) => (est.id === estimate.id ? { ...est, [field]: value } : est)),
        );
        return true;
      } catch (err) {
        notify({ error: true, text: `Failed to update ${failure}: ${err.message}` });
        return false;
      } finally {
        setPendingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [adminFetch, applyToRows, notify, pendingKeys],
  );
  const toggleBillByInvoice = async (e) => {
    if (
      !e.billByInvoice &&
      !(await confirm(
        "Bill by invoice? When the customer accepts, an invoice due right away is created and we try to send them the pay link. They aren’t asked for onboarding or a payment method first.",
        { confirmLabel: "Turn on" },
      ))
    )
      return true; // nothing was refused
    const saved = await patchToggle(e, "billByInvoice", "bill by invoice");
    // Bill by invoice decides whether "Send booking link" applies: the list asks the server again.
    if (saved) refreshEstimates({ silent: true });
    return saved;
  };
  return {
    isPending: (estimate, field) => pendingKeys.has(`${estimate.id}:${field}`),
    togglePriority: (e) => patchToggle(e, "isPriority", "priority"),
    toggleOneTimeOption: (e) => patchToggle(e, "showOneTimeOption", "one-time option"),
    toggleBillByInvoice,
  };
}

// The phone row has no room for the desktop's Schedule button, so it leads the
// phone's actions menu.
export function scheduleMenuItem(estimate, onSchedule) {
  return (
    canScheduleEstimate(estimate) && {
      key: "schedule",
      label: "Schedule",
      icon: <CalendarPlus {...ICON} />,
      onClick: () => onSchedule?.(estimate),
    }
  );
}

// An accepted sale has nothing left to hurry: the flag can only be taken off.
export function canFlagEstimate(estimate) {
  return estimate.status !== "accepted" || Boolean(estimate.isPriority);
}

// The desktop row carries its own flag button; the phone's is in the menu.
export function priorityMenuItem(estimate, toggles) {
  return canFlagEstimate(estimate) && {
    key: "priority",
    label: estimate.isPriority ? "Remove urgent flag" : "Flag as urgent",
    icon: <Flag {...ICON} />,
    disabled: toggles?.isPending(estimate, "isPriority"),
    onClick: () => toggles?.togglePriority(estimate),
  };
}

// A customer's own mint takes no staff delivery option change in either
// direction (server 409).
export function estimateOptionMenuItems(estimate, toggles) {
  if (!canToggleEstimateOptions(estimate)) return [];
  const { showOneTimeOption: oneTime, billByInvoice: invoice } = estimate;
  return [
    {
      key: "one-time",
      label: "Offer one-time option",
      on: Boolean(oneTime),
      title: oneTime
        ? "The customer can pick one-time"
        : "Let the customer pick one-time instead of recurring",
      disabled: toggles?.isPending(estimate, "showOneTimeOption"),
      onClick: () => toggles?.toggleOneTimeOption(estimate),
    },
    {
      key: "invoice",
      label: "Bill by invoice, due when they accept",
      on: Boolean(invoice),
      title: invoice
        ? "An invoice is made when the customer accepts"
        : "Skip onboarding and make an invoice when the customer accepts",
      disabled: toggles?.isPending(estimate, "billByInvoice"),
      onClick: () => toggles?.toggleBillByInvoice(estimate),
    },
  ];
}

// The outline entries open one composer on a service line. The server marks
// the gated ones: GATE_TS_OUTLINE, GATE_PEST_OUTLINE, GATE_MOSQUITO_OUTLINE.
export function estimateDocumentMenuItems(estimate, { hasLawnLine, onOutline, onAudit, navigate }) {
  const accepted = estimate.status === "accepted";
  const outline = (key, label, serviceLine) => ({
    key,
    label,
    icon: <ClipboardList {...ICON} />,
    onClick: () =>
      onOutline?.(serviceLine ? { ...estimate, outlineServiceLine: serviceLine } : estimate),
  });
  return [
    hasLawnLine && outline("lawn-outline", "Lawn service outline"),
    estimate.treeShrubOutlineAvailable &&
      outline("tree-shrub-outline", "Tree & Shrub service outline", "tree_shrub"),
    estimate.pestOutlineAvailable &&
      outline("pest-outline", "Pest service outline", "pest_control"),
    estimate.mosquitoOutlineAvailable &&
      outline("mosquito-outline", "Mosquito service outline", "mosquito"),
    // A closed sale cannot become a proposal (the server refuses the save), and
    // its price audit opens from the accepted estimate.
    (!accepted || estimate.isCommercialProposal) && {
      key: "proposal",
      label: "Commercial proposal",
      icon: <FileText {...ICON} />,
      title: "Build a multi-building line-item proposal PDF",
      onClick: () => navigate(`/admin/estimates/${estimate.id}/proposal`),
    },
    !accepted && {
      key: "audit",
      label: "Audit pricing",
      icon: <SlidersHorizontal {...ICON} />,
      onClick: () => onAudit?.(estimate, "all"),
    },
  ];
}

// Leads an accepted quote's menu: the price they agreed to, beside the bill.
export function acceptedEstimateMenuItem(estimate, onViewAccepted) {
  return (
    estimate.status === "accepted" && {
      key: "accepted-estimate",
      label: "View accepted estimate",
      icon: <FileText {...ICON} />,
      onClick: () => onViewAccepted?.(estimate),
    }
  );
}

export function markLostMenuItem(estimate, onMarkLost) {
  return (
    canMarkEstimateLost(estimate) && {
      key: "mark-lost",
      label: "Lost",
      icon: <X {...ICON} />,
      onClick: () => onMarkLost?.(estimate),
    }
  );
}

export function archiveMenuItem(estimate, on) {
  if (estimate.archivedAt) {
    return { key: "unarchive", label: "Unarchive", icon: <ArrowLeft {...ICON} />, onClick: () => on.unarchive(estimate) };
  }
  return (
    ["sent", "viewed", "declined", "expired", "accepted"].includes(estimate.status) && {
      key: "archive",
      label: "Archive",
      icon: <Archive {...ICON} />,
      onClick: () => on.archive(estimate),
    }
  );
}

export function ScheduleEstimateDialog({ estimate, onClose, refreshEstimates }) {
  if (!estimate) return null;
  const [firstName, ...rest] = (estimate.customerName || "").split(" ");
  return (
    <Suspense fallback={null}>
      <CreateAppointmentModal
        open
        onClose={onClose}
        onChange={(appointment, outcome = {}) => {
          if (!outcome.background) onClose();
          refreshEstimates({ silent: !!outcome.background });
        }}
        defaultCustomer={{
          id: estimate.customerId,
          first_name: firstName,
          last_name: rest.join(" "),
          phone: estimate.customerPhone || "",
          email: estimate.customerEmail || "",
        }}
        defaultEstimateId={estimate.id}
      />
    </Suspense>
  );
}

export function bookingLinkMenuItem(estimate, onLink) {
  const offered = !estimate.archivedAt && ["sent", "viewed", "accepted"].includes(estimate.status) && estimate.bookingLinkEligible === true;
  return offered && {
    key: "send-booking",
    label: "Send booking link",
    icon: <CalendarCheck size={16} strokeWidth={1.75} />,
    disabled: !estimate.customerPhone,
    title: estimate.customerPhone ? "Text the customer a link to self-schedule" : "No phone on file",
    onClick: () => onLink(estimate),
  };
}

export function canExtendEstimate(estimate) {
  if (estimate.archivedAt || estimate.fixedBidValidity) return false;
  if (typeof estimate.extendEligible === "boolean") return estimate.extendEligible;
  return (
    ["sent", "viewed", "expired"].includes(estimate.status) &&
    Boolean(estimate.sentAt || estimate.viewedAt)
  );
}

export function extendMenuItem(estimate, onExtend) {
  return canExtendEstimate(estimate) && {
    key: "extend",
    label: estimate.status === "expired" ? "Reopen and extend" : "Extend estimate",
    icon: <CalendarCheck size={16} strokeWidth={1.75} />,
    onClick: () => onExtend(estimate),
  };
}

// Said after an extension meant to reach the customer that reached them neither way.
export const extendedNotice = ({ silent, sms, email }) => (silent || sms?.sent || email?.sent
  ? null : { text: "Extended. No text or email is confirmed as sent." });

// An estimate already out, and an unsent draft: the actions the office and a technician share (the technician's own Estimates
// list, TechEstimatesPage.jsx). What a technician may do is the server's (services/tech-estimate-actions.js).
export const canTextFollowUp = (e) => Boolean(e.customerPhone) && canFollowUp(e);
export const followUpMenuItem = (estimate, onFollow) => canTextFollowUp(estimate) && {
  key: "follow-up",
  label: "Follow up",
  icon: <MessageSquare size={16} strokeWidth={1.75} />,
  onClick: () => onFollow(estimate),
};

export const pickReasonMenuItem = (estimate, onReason) => isPickReasonEstimate(estimate) && {
  key: "pick-reason",
  label: "Pick reason",
  icon: <Flag {...ICON} />,
  onClick: () => onReason(estimate),
};
export function canMarkEstimateWon(estimate) {
  if (estimate.archivedAt) return false;
  if (!["sent", "viewed"].includes(estimate.status)) return false;
  if (isOpenPlanStartQuote(estimate)) return false;
  if (estimate.riskTypeNeedsReview) return false;
  if (estimate.expiresAt && new Date(estimate.expiresAt).getTime() <= Date.now()) {
    return false;
  }
  // The server rejects any estimate with a one-time option from manual accept
  // (recurring-vs-one-time must be recorded via the customer link) — proposals
  // included. Don't offer a Mark Won that always 400s.
  if (estimate.showOneTimeOption) return false;
  // Commercial proposals are won manually even with no linked customer or in
  // invoice mode — the win auto-creates/promotes the customer and (in invoice
  // mode) builds the first invoice from the proposal lines (#1917).
  if (estimate.isCommercialProposal) return true;
  return !!estimate.customerId && !estimate.billByInvoice;
}
export const markWonMenuItem = (estimate, onWon) => canMarkEstimateWon(estimate) && {
  key: "mark-won",
  label: "Mark won",
  icon: <Check {...ICON} />,
  onClick: () => onWon(estimate),
};
// What Mark won does. A commercial proposal win creates the customer when none is linked. It makes no invoice.
export const wonQuestion = (e) => {
  const billed = e.isCommercialProposal && e.billByInvoice ? " Each visit is billed when it is done." : "";
  return `Mark ${e.customerName || "this quote"} won?\n\nTurns on the customer. A new plan sends its welcome email. A termite plan can also send its state notice by email and text. No invoice is made. When a visit is already booked on it, the plan's next visits are added.${billed}`;
};
// No token, no customer link.
export const copyLinkMenuItem = (estimate, onCopy) => isOutWithCustomer(estimate) && Boolean(estimate.token) && {
  key: "copy-link",
  label: "Copy",
  icon: <LinkIcon {...ICON} />,
  onClick: () => onCopy(estimate),
};
// The menus offer this on live sent or viewed quotes only: an archived quote's link no longer opens, and a quote
// without a token has no customer link (/estimate/<id> 404s for customers).
export async function copyEstimateLink(estimate, notify) {
  if (!estimate.token) return;
  try {
    await navigator.clipboard.writeText(`${window.location.origin}/estimate/${estimate.token}`);
    notify({ text: "Estimate link copied." });
  } catch {
    notify({ error: true, text: "The estimate link could not be copied." });
  }
}
export const deleteDraftMenuItem = (estimate, onRemove) => estimate.status === "draft" && {
  key: "delete",
  label: "Delete draft",
  icon: <Trash2 {...ICON} />,
  onClick: () => onRemove(estimate),
};
export async function deleteDraftEstimate({ estimate, actionLocks, performDelete, onDeleted, confirm, notify }) {
  if (
    !(await confirm(
      `Delete draft estimate for ${estimate.customerName || "this customer"}?\n\nThis is permanent.`,
      { confirmLabel: "Delete draft" },
    ))
  ) {
    return;
  }
  const lockKey = `delete:${estimate.id}`;
  if (!actionLocks.enter(lockKey)) return;
  try {
    await performDelete();
    onDeleted?.();
  } catch (err) {
    notify({ error: true, text: "Delete failed: " + err.message });
  } finally {
    actionLocks.leave(lockKey);
  }
}
// One action at a time per estimate.
export function useActionLocks() {
  const ref = useRef(new Set());
  const [keys, setKeys] = useState(() => new Set());
  const enter = useCallback((key) => {
    if (ref.current.has(key)) return false;
    ref.current.add(key);
    setKeys(new Set(ref.current));
    return true;
  }, []);
  const leave = useCallback((key) => {
    if (ref.current.delete(key)) setKeys(new Set(ref.current));
  }, []);
  const isBusy = useCallback((key) => keys.has(key), [keys]);
  return useMemo(() => ({ enter, leave, isBusy }), [enter, leave, isBusy]);
}
