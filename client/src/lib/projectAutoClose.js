// Shared post-send auto-close predicate and helpers for Reports page
// (ProjectsPage) and field sign step (CreateProjectModal). Keeps normal
// Send report + invoice, held sends, and report-only sends aligned on one
// set of closeout guards.

function isCloseoutEligible(project, closeoutPreview) {
  if (!project || project.status === "closed") return false;
  if (!closeoutPreview) return false;
  const service = closeoutPreview.serviceCompletion;
  const followup = closeoutPreview.followup;
  return Boolean(service && service.willCompleteService && !(followup && followup.unsupported));
}

export function willAutoCloseBeforeSend({
  project,
  closeoutPreview,
  willResolveBilling = false,
} = {}) {
  if (!isCloseoutEligible(project, closeoutPreview)) return false;
  if (closeoutPreview.canClose === true) return true;
  if (!willResolveBilling) return false;
  const billing = closeoutPreview.billing;
  return Boolean(billing && billing.required && !billing.resolved);
}

export function postSendDeliveryAllowsAutoClose(
  delivery,
  { holdReport = false } = {},
) {
  if (!delivery || delivery.sent !== true || delivery.delivery_status === "failed") {
    return false;
  }
  if (holdReport && delivery.report_held !== true) return false;
  const email = delivery.channels && delivery.channels.email;
  return !(email && email.uncertain);
}

export function shouldAutoCloseProjectAfterSend({
  holdReport = false,
  delivery,
  project,
  closeoutPreview,
} = {}) {
  return (
    postSendDeliveryAllowsAutoClose(delivery, { holdReport })
    && isCloseoutEligible(project, closeoutPreview)
    && closeoutPreview.canClose === true
  );
}

export function reportOnlyConfirmHeadline({ project, closeoutPreview }) {
  if (project.status === "sent") return "Resend report to customer?";
  if (willAutoCloseBeforeSend({ project, closeoutPreview, willResolveBilling: false })) {
    return "Send report to customer and finish this service? This generates a public link, marks the project as Sent, and completes the linked service.";
  }
  return "Send report to customer? This generates a public link and marks the project as Sent.";
}

function sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) {
  if (mode !== "send_report") return sendWithInvoiceNotice(d);
  const summary = deliverySummary(d.channels);
  if (d.channels && d.channels.email && d.channels.email.uncertain) {
    return `Report delivered. The email outcome is unknown — check that the customer got it before closing. ${summary}`.trim();
  }
  return `Report delivered. ${summary}`.trim();
}

async function refreshCloseoutAfterSend(projectId, fallbackProject, fallbackPreview, { adminFetch, readJsonResponse }) {
  try {
    const pr = await adminFetch(`/admin/projects/${projectId}`);
    const pd = await readJsonResponse(pr, "Could not refresh closeout preview");
    return {
      project: pd?.project || fallbackProject,
      closeoutPreview: pd?.closeoutPreview || fallbackPreview,
    };
  } catch {
    return { project: fallbackProject, closeoutPreview: { canClose: false } };
  }
}

async function closeProjectAfterSend(projectId, { mode, d, adminFetch, readJsonResponse, deliverySummary }) {
  const number = d.invoice?.invoice_number || "";
  const summary = deliverySummary(d.channels);
  try {
    const cr = await adminFetch(`/admin/projects/${projectId}/close`, { method: "POST" });
    const closed = await readJsonResponse(cr, "Could not close project");
    const serviceText = closed.serviceCompleted ? " and service closed" : "";
    const notice = mode === "hold_report"
      ? `Invoice ${number} sent${serviceText}. The report is held and goes out by itself once the invoice is paid. ${summary}`.trim()
      : mode === "send_report"
        ? `Report delivered${serviceText}. ${summary}`.trim()
        : `Report + invoice ${number} delivered${serviceText}. ${summary}`.trim();
    return { ok: true, visitCompleted: !!closed.serviceCompleted, notice };
  } catch {
    const error = mode === "hold_report"
      ? `Invoice ${number} was sent and the report is held, but the service could not be closed. Tap Close project to retry.`
      : mode === "send_report"
        ? "The report was delivered, but the service could not be closed. Tap Close project to retry."
        : `Report + invoice ${number} was delivered, but the service could not be closed. Tap Close project to retry.`;
    return { ok: false, error };
  }
}

export async function finishAfterProjectSend({
  projectId,
  mode,
  holdReport,
  d,
  project,
  closeoutPreview,
  adminFetch,
  readJsonResponse,
  deliverySummary,
  sendWithInvoiceNotice,
}) {
  if (d.sent === false || d.delivery_status === "failed") {
    return {
      visitCompleted: false,
      error: `Delivery failed; project remains in review. ${deliverySummary(d.channels)}`.trim(),
    };
  }
  const canTryClose =
    postSendDeliveryAllowsAutoClose(d, { holdReport })
    && project
    && project.status !== "closed"
    && Boolean(closeoutPreview && closeoutPreview.serviceCompletion && closeoutPreview.serviceCompletion.willCompleteService);
  if (!canTryClose) {
    return { visitCompleted: false, notice: sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) };
  }
  const fresh = await refreshCloseoutAfterSend(projectId, project, closeoutPreview, { adminFetch, readJsonResponse });
  if (!shouldAutoCloseProjectAfterSend({
    holdReport,
    delivery: d,
    project: fresh.project,
    closeoutPreview: fresh.closeoutPreview,
  })) {
    return { visitCompleted: false, notice: sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) };
  }
  return closeProjectAfterSend(projectId, { mode, d, adminFetch, readJsonResponse, deliverySummary });
}
