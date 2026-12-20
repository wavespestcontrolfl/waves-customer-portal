// Shared post-send auto-close predicate and helpers for Reports page
// (ProjectsPage) and field sign step (CreateProjectModal). Keeps normal
// Send report + invoice, held sends, and report-only sends aligned on one
// set of closeout guards.

function isCloseoutEligible(project, closeoutPreview) {
  if (!project || project.status === "closed") return false;
  if (!closeoutPreview) return false;
  const service = closeoutPreview.serviceCompletion;
  const followup = closeoutPreview.followup;
  if (!service || !service.willCompleteService) return false;
  if (String(service.status || "").toLowerCase() === "rescheduled") return false;
  return !(followup && followup.unsupported);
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

export function isDeliveryEmailUncertain(delivery) {
  return Boolean(delivery && delivery.channels && delivery.channels.email && delivery.channels.email.uncertain);
}

// A send with no clean answer (a dropped connection, a server error part way) may still have
// reached the customer. Only a refusal (4xx) or the server's own "nothing was sent" proves it
// did not, so only those may leave a send button on screen.
export function sendMayHaveGoneOut(error) {
  if (error?.definiteNotSent === true || error?.payload?.code === "nothing_sent") return false;
  return !(error?.status >= 400 && error.status < 500);
}

// Who gets what from an invoice + report send. When a third party pays, the server sends the
// invoice and pay link to that payer and the report alone to the customer.
export function invoiceDeliveryNote(preview, reportNoun) {
  const routing = preview?.email_routing;
  if (!routing?.payer_billed) return `The customer receives the invoice, payment link, and ${reportNoun} now.`;
  const invoice = routing.payer
    ? `The invoice goes to ${routing.payer}, who pays for this service.`
    : "A third party pays for this service, but has no email address on file for the invoice.";
  return `${invoice} The customer gets only the ${reportNoun}.`;
}

export function postSendDeliveryAllowsAutoClose(
  delivery,
  { holdReport = false } = {},
) {
  if (isDeliveryEmailUncertain(delivery)) return false;
  if (!delivery || delivery.sent !== true || delivery.delivery_status === "failed") {
    return false;
  }
  if (holdReport && delivery.report_held !== true) return false;
  return true;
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
  if (isDeliveryEmailUncertain(d)) {
    return `The report email outcome is unknown — check that the customer got it before resending or closing. ${summary}`.trim();
  }
  return `Report delivered. ${summary}`.trim();
}

async function refreshCloseoutAfterSend(loadProjectDetail) {
  try {
    const pd = await loadProjectDetail();
    if (!pd || !pd.project || !pd.closeoutPreview) {
      return { project: null, closeoutPreview: null };
    }
    return { project: pd.project, closeoutPreview: pd.closeoutPreview };
  } catch {
    return { project: null, closeoutPreview: null };
  }
}

async function closeProjectAfterSend({ mode, d, postCloseProject, readJsonResponse, deliverySummary }) {
  const number = d.invoice?.invoice_number || "";
  const summary = deliverySummary(d.channels);
  try {
    const cr = await postCloseProject();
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
  mode,
  holdReport,
  confirmedAutoClose = false,
  d,
  project,
  closeoutPreview,
  loadProjectDetail,
  postCloseProject,
  readJsonResponse,
  deliverySummary,
  sendWithInvoiceNotice,
}) {
  // Check email uncertainty BEFORE d.sent === false: a normal WDO email timeout
  // returns sent=false with email.uncertain=true and must not prompt a duplicate resend.
  if (isDeliveryEmailUncertain(d)) {
    return { visitCompleted: false, notice: sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) };
  }
  if (d.sent === false || d.delivery_status === "failed") {
    return {
      visitCompleted: false,
      error: `Delivery failed; project remains in review. ${deliverySummary(d.channels)}`.trim(),
    };
  }
  const canTryClose =
    confirmedAutoClose === true
    && postSendDeliveryAllowsAutoClose(d, { holdReport })
    && isCloseoutEligible(project, closeoutPreview);
  if (!canTryClose) {
    return { visitCompleted: false, notice: sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) };
  }
  const fresh = await refreshCloseoutAfterSend(loadProjectDetail);
  if (!shouldAutoCloseProjectAfterSend({
    holdReport,
    delivery: d,
    project: fresh.project,
    closeoutPreview: fresh.closeoutPreview,
  })) {
    return { visitCompleted: false, notice: sendFallbackNotice(mode, d, { deliverySummary, sendWithInvoiceNotice }) };
  }
  return closeProjectAfterSend({ mode, d, postCloseProject, readJsonResponse, deliverySummary });
}
