// admin-ui-standard: v1
// Quote row actions shared by the desktop table and the phone list
// (EstimatesPageV2.jsx), so an action added here reaches both screens.
import React, { Suspense } from "react";
import {
  CalendarPlus,
  ClipboardList,
  FileText,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { lazyPanel } from "../../components/LazyPanel";

const CreateAppointmentModal = lazyPanel(
  () => import("../../components/schedule/CreateAppointmentModal"),
  { dialog: "New appointment" },
);
const ICON = { size: 16, strokeWidth: 1.75 };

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
export function canScheduleEstimate(estimate) {
  return (
    !estimate.archivedAt &&
    ["sent", "viewed", "accepted"].includes(estimate.status) &&
    !isOpenPlanStartQuote(estimate)
  );
}
function canMarkEstimateLost(estimate) {
  return (
    !estimate.archivedAt &&
    !estimate.repricePending &&
    ["sent", "viewed", "scheduled", "send_failed"].includes(estimate.status)
  );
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

// The outline entries open one composer on a service line. The server marks
// the gated ones: GATE_TS_OUTLINE, GATE_PEST_OUTLINE, GATE_MOSQUITO_OUTLINE.
export function estimateDocumentMenuItems(estimate, { hasLawnLine, onOutline, onAudit, navigate }) {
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
    {
      key: "proposal",
      label: "Commercial proposal",
      icon: <FileText {...ICON} />,
      title: "Build a multi-building line-item proposal PDF",
      onClick: () => navigate(`/admin/estimates/${estimate.id}/proposal`),
    },
    {
      key: "audit",
      label: "Audit pricing",
      icon: <SlidersHorizontal {...ICON} />,
      onClick: () => onAudit?.(estimate, "all"),
    },
  ];
}

export function markLostMenuItem(estimate, onMarkLost) {
  return (
    canMarkEstimateLost(estimate) && {
      key: "mark-lost",
      label: "Mark lost",
      icon: <X {...ICON} />,
      onClick: () => onMarkLost?.(estimate),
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
