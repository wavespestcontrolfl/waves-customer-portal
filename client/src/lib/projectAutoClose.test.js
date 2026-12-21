import { describe, expect, it, vi } from "vitest";
import {
  willAutoCloseBeforeSend,
  isDeliveryEmailUncertain,
  postSendDeliveryAllowsAutoClose,
  shouldAutoCloseProjectAfterSend,
  finishAfterProjectSend,
  sendMayHaveGoneOut,
  invoiceDeliveryNote,
} from "./projectAutoClose";

describe("sendMayHaveGoneOut", () => {
  it.each([
    ["a dropped connection", new TypeError("Failed to fetch"), true],
    ["an answer nobody could read", { status: 200 }, true],
    ["a server error part way", { status: 500, payload: { error: "Internal server error" } }, true],
    ["a gateway timeout", { status: 504 }, true],
    ["a refusal", { status: 409 }, false],
    ["a failure before anything was sent", { status: 500, payload: { code: "nothing_sent" } }, false],
    ["an answer of not sent", { definiteNotSent: true }, false],
  ])("%s", (_label, error, expected) => {
    expect(sendMayHaveGoneOut(error)).toBe(expected);
  });
});

describe("invoiceDeliveryNote", () => {
  it("names the third party that pays, and says when that payer has no email", () => {
    const usual = "The customer receives the invoice, payment link, and report now.";
    expect(invoiceDeliveryNote({ email_routing: { recipient: "buyer@example.com" } }, "report")).toBe(usual);
    expect(invoiceDeliveryNote(null, "report")).toBe(usual);
    expect(invoiceDeliveryNote({ email_routing: { payer_billed: true, payer: "ap@example.com" } }, "report"))
      .toBe("The invoice goes to ap@example.com, who pays for this service. The customer gets only the report.");
    expect(invoiceDeliveryNote({ email_routing: { payer_billed: true, payer: null } }, "report")).toMatch(/has no email address on file for the invoice/);
  });
});

describe("projectAutoClose shared predicate", () => {
  const openProject = { id: "p-1", status: "draft" };
  const closedProject = { id: "p-1", status: "closed" };
  const readyPreview = {
    canClose: true,
    billing: { required: true, resolved: true },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true, status: "on_site" },
  };
  const billingBlockedPreview = {
    canClose: false,
    billing: { required: true, resolved: false },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true, status: "on_site" },
  };
  const nonBillingBlockedPreview = {
    canClose: false,
    billing: { required: false, resolved: true },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true, status: "cancelled" },
  };
  const rescheduledPreview = {
    canClose: true,
    billing: { required: false, resolved: true },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true, status: "rescheduled" },
  };

  it("allows pre-send auto-close for billing-only block only when send resolves billing", () => {
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: billingBlockedPreview, willResolveBilling: true })).toBe(true);
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: billingBlockedPreview, willResolveBilling: false })).toBe(false);
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: nonBillingBlockedPreview, willResolveBilling: true })).toBe(false);
    expect(willAutoCloseBeforeSend({ project: closedProject, closeoutPreview: readyPreview, willResolveBilling: true })).toBe(false);
  });

  it("excludes rescheduled visits from pre-send and post-send auto-close", () => {
    const cleanDelivery = { sent: true, channels: { email: { ok: true } } };
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: rescheduledPreview, willResolveBilling: true })).toBe(false);
    expect(shouldAutoCloseProjectAfterSend({ delivery: cleanDelivery, project: openProject, closeoutPreview: rescheduledPreview })).toBe(false);
  });

  it("blocks auto-close on uncertain email for both normal and held sends (including sent=false)", () => {
    expect(isDeliveryEmailUncertain({ sent: false, channels: { email: { ok: false, uncertain: true } } })).toBe(true);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, channels: { email: { ok: true } } })).toBe(true);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, channels: { email: { ok: false, uncertain: true } } })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: false, channels: { email: { ok: false, uncertain: true } } })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: false, channels: { email: { ok: true } } }, { holdReport: true })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: true, channels: { email: { ok: true } } }, { holdReport: true })).toBe(true);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: true, channels: { email: { ok: false, uncertain: true } } }, { holdReport: true })).toBe(false);
  });

  it("requires fresh canClose === true, open project, and supported follow-up after send", () => {
    const cleanDelivery = { sent: true, channels: { email: { ok: true } } };
    expect(shouldAutoCloseProjectAfterSend({ delivery: cleanDelivery, project: openProject, closeoutPreview: readyPreview })).toBe(true);
    expect(shouldAutoCloseProjectAfterSend({ delivery: cleanDelivery, project: openProject, closeoutPreview: billingBlockedPreview })).toBe(false);
    expect(shouldAutoCloseProjectAfterSend({ delivery: cleanDelivery, project: closedProject, closeoutPreview: readyPreview })).toBe(false);
    expect(shouldAutoCloseProjectAfterSend({
      delivery: cleanDelivery,
      project: openProject,
      closeoutPreview: { ...readyPreview, followup: { unsupported: true } },
    })).toBe(false);
  });

  it("finishAfterProjectSend handles sent=false + email.uncertain as uncertain notice, requires confirmedAutoClose, and fails closed when fresh preview is null", async () => {
    const loadProjectDetail = vi.fn(async () => ({ project: openProject, closeoutPreview: null }));
    const postCloseProject = vi.fn(async () => ({ ok: true, json: async () => ({ serviceCompleted: true }) }));
    const readJsonResponse = async (r) => r.json();
    const deliverySummary = () => "";
    const sendWithInvoiceNotice = () => "Uncertain invoice outcome.";

    // 1. sent=false with email.uncertain=true must NOT return a retry-prompting error
    const uncertainRes = await finishAfterProjectSend({
      mode: "send_with_invoice",
      holdReport: false,
      confirmedAutoClose: true,
      d: { sent: false, channels: { email: { ok: false, uncertain: true } } },
      project: openProject,
      closeoutPreview: readyPreview,
      loadProjectDetail,
      postCloseProject,
      readJsonResponse,
      deliverySummary,
      sendWithInvoiceNotice,
    });
    expect(uncertainRes.error).toBeUndefined();
    expect(uncertainRes.notice).toBe("Uncertain invoice outcome.");
    expect(loadProjectDetail).not.toHaveBeenCalled();

    // 2. confirmedAutoClose=false (e.g. Resend) must NOT close
    const resendRes = await finishAfterProjectSend({
      mode: "send_report",
      holdReport: false,
      confirmedAutoClose: false,
      d: { sent: true, channels: { email: { ok: true } } },
      project: openProject,
      closeoutPreview: readyPreview,
      loadProjectDetail,
      postCloseProject,
      readJsonResponse,
      deliverySummary,
      sendWithInvoiceNotice,
    });
    expect(resendRes.visitCompleted).toBe(false);
    expect(loadProjectDetail).not.toHaveBeenCalled();

    // 3. HTTP 200 with closeoutPreview=null must NOT fall back to pre-send readyPreview
    const nullPreviewRes = await finishAfterProjectSend({
      mode: "send_with_invoice",
      holdReport: false,
      confirmedAutoClose: true,
      d: { sent: true, channels: { email: { ok: true } } },
      project: openProject,
      closeoutPreview: readyPreview,
      loadProjectDetail,
      postCloseProject,
      readJsonResponse,
      deliverySummary,
      sendWithInvoiceNotice,
    });
    expect(nullPreviewRes.visitCompleted).toBe(false);
    expect(loadProjectDetail).toHaveBeenCalledTimes(1);
    expect(postCloseProject).not.toHaveBeenCalled();
  });
});
