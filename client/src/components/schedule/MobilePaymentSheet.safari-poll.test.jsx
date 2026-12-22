// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockLaunchTapToPay = vi.fn();

vi.mock("../../lib/tapToPay", () => ({
  launchTapToPay: (...args) => mockLaunchTapToPay(...args),
}));

vi.mock("../../hooks/useStaffRole", () => ({
  useIsStaffAdmin: () => true,
  useCanHandleBilling: () => true,
}));

vi.mock("../../lib/adminOfflineCore", () => ({
  isBrowserOffline: () => false,
  offlineBlockMessage: () => "Offline",
  useOfflineStatus: () => false,
}));

import MobilePaymentSheet from "./MobilePaymentSheet";

describe("MobilePaymentSheet Safari Tap-to-Pay return polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.setItem("waves_admin_token", "test-token");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mockLaunchTapToPay.mockReset();
    localStorage.clear();
  });

  it("keeps Tap-to-Pay disabled while polling on Safari return and fires onChargeSuccess at most once when paid", async () => {
    mockLaunchTapToPay.mockResolvedValue({ inApp: false });
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        pollCount += 1;
        // First poll still unpaid while webhook is landing; second poll sees paid.
        const body =
          pollCount === 1
            ? { id: "inv-safari-1", status: "sent" }
            : { id: "inv-safari-1", status: "paid", stripe_payment_intent_id: "pi_safari_paid_1" };
        return { ok: true, json: async () => body };
      }),
    );

    const onChargeSuccess = vi.fn();
    const onClose = vi.fn();

    render(
      <MobilePaymentSheet
        service={{ id: "svc-1", customerName: "Test Customer" }}
        invoiceId="inv-safari-1"
        invoiceToken="tok-1"
        amount={145}
        desktopVisible
        onChargeSuccess={onChargeSuccess}
        onClose={onClose}
      />,
    );

    const tapBtn = screen.getByRole("button", { name: "Tap to Pay on iPhone" });
    await act(async () => {
      fireEvent.click(tapBtn);
    });
    expect(tapBtn).toBeDisabled();
    expect(tapBtn).toHaveTextContent("Opening Tap to Pay…");

    // Simulate iOS firing visibilitychange, pageshow, and focus back-to-back on return to Safari.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(tapBtn).toBeDisabled();
    expect(tapBtn).toHaveTextContent("Checking payment…");
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(onChargeSuccess).not.toHaveBeenCalled();

    // Advance 1500ms to the second poll step where status becomes 'paid'.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(onChargeSuccess).toHaveBeenCalledTimes(1);
    expect(onChargeSuccess).toHaveBeenCalledWith({ paymentIntentId: "pi_safari_paid_1" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("unlocks Tap-to-Pay with a clear verification warning if the invoice is still unpaid after polling", async () => {
    mockLaunchTapToPay.mockResolvedValue({ inApp: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ id: "inv-safari-unpaid", status: "sent" }),
      })),
    );

    const onChargeSuccess = vi.fn();
    render(
      <MobilePaymentSheet
        service={{ id: "svc-2", customerName: "Test Customer" }}
        invoiceId="inv-safari-unpaid"
        invoiceToken="tok-2"
        amount={89}
        desktopVisible
        onChargeSuccess={onChargeSuccess}
      />,
    );

    const tapBtn = screen.getByRole("button", { name: "Tap to Pay on iPhone" });
    await act(async () => {
      fireEvent.click(tapBtn);
    });
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    for (const ms of [1600, 2100, 3600, 5200]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    expect(onChargeSuccess).not.toHaveBeenCalled();
    expect(tapBtn).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Cash" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(tapBtn).toHaveTextContent("Tap to Pay on iPhone");
    expect(screen.getByText(/No Tap to Pay payment recorded yet/i)).toBeInTheDocument();
  });

  it("continues active Safari return polling uninterrupted when parent rerenders pass new callback references", async () => {
    mockLaunchTapToPay.mockResolvedValue({ inApp: false });
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        pollCount += 1;
        const body =
          pollCount === 1
            ? { id: "inv-safari-rerender", status: "sent" }
            : { id: "inv-safari-rerender", status: "paid", stripe_payment_intent_id: "pi_rerender_ok" };
        return { ok: true, json: async () => body };
      }),
    );

    const firstSuccess = vi.fn();
    const secondSuccess = vi.fn();
    const secondClose = vi.fn();

    const { rerender } = render(
      <MobilePaymentSheet
        service={{ id: "svc-3", customerName: "Rerender Customer" }}
        invoiceId="inv-safari-rerender"
        invoiceToken="tok-3"
        amount={125}
        desktopVisible
        onChargeSuccess={(arg) => firstSuccess(arg)}
        onClose={() => {}}
      />,
    );

    const tapBtn = screen.getByRole("button", { name: "Tap to Pay on iPhone" });
    await act(async () => {
      fireEvent.click(tapBtn);
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(tapBtn).toHaveTextContent("Checking payment…");

    // Parent rerenders with brand-new inline callbacks while poll timer is mid-flight.
    rerender(
      <MobilePaymentSheet
        service={{ id: "svc-3", customerName: "Rerender Customer" }}
        invoiceId="inv-safari-rerender"
        invoiceToken="tok-3"
        amount={125}
        desktopVisible
        onChargeSuccess={(arg) => secondSuccess(arg)}
        onClose={() => secondClose()}
      />,
    );
    expect(tapBtn).toBeDisabled();
    expect(tapBtn).toHaveTextContent("Checking payment…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(firstSuccess).not.toHaveBeenCalled();
    expect(secondSuccess).toHaveBeenCalledTimes(1);
    expect(secondSuccess).toHaveBeenCalledWith({ paymentIntentId: "pi_rerender_ok" });
    expect(secondClose).toHaveBeenCalledTimes(1);
  });
});
