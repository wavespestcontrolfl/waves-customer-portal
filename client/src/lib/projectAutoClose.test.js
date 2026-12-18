import { describe, expect, it } from "vitest";
import {
  willAutoCloseBeforeSend,
  postSendDeliveryAllowsAutoClose,
  shouldAutoCloseProjectAfterSend,
} from "./projectAutoClose";

describe("projectAutoClose shared predicate", () => {
  const openProject = { id: "p-1", status: "draft" };
  const closedProject = { id: "p-1", status: "closed" };
  const readyPreview = {
    canClose: true,
    billing: { required: true, resolved: true },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true },
  };
  const billingBlockedPreview = {
    canClose: false,
    billing: { required: true, resolved: false },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true },
  };
  const nonBillingBlockedPreview = {
    canClose: false,
    billing: { required: false, resolved: true },
    followup: { required: false, unsupported: false },
    serviceCompletion: { willCompleteService: true },
  };

  it("allows pre-send auto-close for billing-only block only when send resolves billing", () => {
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: billingBlockedPreview, willResolveBilling: true })).toBe(true);
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: billingBlockedPreview, willResolveBilling: false })).toBe(false);
    expect(willAutoCloseBeforeSend({ project: openProject, closeoutPreview: nonBillingBlockedPreview, willResolveBilling: true })).toBe(false);
    expect(willAutoCloseBeforeSend({ project: closedProject, closeoutPreview: readyPreview, willResolveBilling: true })).toBe(false);
  });

  it("blocks auto-close on uncertain email for both normal and held sends", () => {
    expect(postSendDeliveryAllowsAutoClose({ sent: true, channels: { email: { ok: true } } })).toBe(true);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, channels: { email: { ok: false, uncertain: true } } })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: false, channels: { email: { ok: true } } }, { holdReport: true })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: true, channels: { email: { ok: true } } }, { holdReport: true })).toBe(true);
    expect(postSendDeliveryAllowsAutoClose({ sent: true, report_held: true, channels: { email: { ok: false, uncertain: true } } }, { holdReport: true })).toBe(false);
    expect(postSendDeliveryAllowsAutoClose({ sent: false, channels: { email: { ok: false } } })).toBe(false);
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
});
