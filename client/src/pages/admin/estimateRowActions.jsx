// admin-ui-standard: v1
// Quote row actions shared by the desktop table and the phone list
// (EstimatesPageV2.jsx), so an action added here reaches both screens.
import React, { Suspense, useCallback, useState } from "react";
import {
  Archive,
  ArrowLeft,
  CalendarCheck,
  CalendarPlus,
  Check,
  ClipboardList,
  FileText,
  Flag,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { lazyPanel } from "../../components/LazyPanel";

const CreateAppointmentModal = lazyPanel(
  () => import("../../components/schedule/CreateAppointmentModal"),
  { dialog: "New appointment" },
);
const ICON = { size: 16, strokeWidth: 1.75 };

// The server refuses an in-place edit of a customer's own mint
// (admin-estimate-persistence.js REVISE_REFUSED_MINT_SOURCES), so the menus
// never offer one. It refuses any change to the 1× option or invoice mode too.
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

// Urgent, 1× option and invoice mode: PATCH /admin/estimates/:id, one request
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
        "Turn on invoice mode? When the customer accepts, an invoice due right away is created and we try to send them the pay link. They aren’t asked for onboarding or a payment method first.",
        { confirmLabel: "Turn on invoice mode" },
      ))
    )
      return;
    // Invoice mode decides whether "Send booking link" applies: the list asks the server again.
    if (await patchToggle(e, "billByInvoice", "invoice mode")) {
      refreshEstimates({ silent: true });
    }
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
      label: `1× Option: ${oneTime ? "On" : "Off"}`,
      icon: oneTime ? <Check {...ICON} /> : <Plus {...ICON} />,
      title: oneTime
        ? "One-time option is visible to the customer"
        : "Let the customer pick one-time instead of recurring",
      disabled: toggles?.isPending(estimate, "showOneTimeOption"),
      onClick: () => toggles?.toggleOneTimeOption(estimate),
    },
    {
      key: "invoice",
      label: `Invoice mode: ${invoice ? "On" : "Off"}`,
      icon: invoice ? <Check {...ICON} /> : <Plus {...ICON} />,
      title: invoice
        ? "Customer acceptance creates an invoice immediately"
        : "Switch to invoice mode (skip onboarding, invoice on accept)",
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
    label: estimate.status === "expired" ? "Reopen + extend" : "Extend estimate",
    icon: <CalendarCheck size={16} strokeWidth={1.75} />,
    onClick: () => onExtend(estimate),
  };
}
