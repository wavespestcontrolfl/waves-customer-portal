// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2, { isWaveGuardSetupFeeCandidate } from "./EstimateToolViewV2";
import { isEstimatorManualDiscount, isServiceSpecificCredit } from "../../lib/discountCatalog";

function jsonResponse(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    clone() { return this; },
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const SAMPLE_RESULT = {
  property: { homeSqFt: 2000, lotSqFt: 8000 },
  recurring: {
    tier: "Bronze",
    grandTotal: 39,
    services: [{ service: "pest_control", name: "Quarterly Pest Control", annual: 468, visitsPerYear: 4 }],
  },
  oneTime: {
    membershipFee: 0,
    otSubtotal: 0,
    total: 0,
    items: [],
    specItems: [],
  },
  totals: { year1: 468, year2: 468 },
  operatorSetupFeeWaived: true,
};

let fetchMock;

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  fetchMock = vi.fn((url) => {
    const path = String(url);
    if (path.includes("/admin/discounts")) {
      return jsonResponse([
        { id: "d1", discount_key: "military", name: "Military Discount", discount_type: "percentage", amount: 5, show_in_estimates: true, estimatorManualEligible: true, catalogCategory: "manual_recurring_estimate_discount" },
        { id: "d2", discount_key: "prepayment", name: "Prepayment Discount", discount_type: "percentage", amount: 5, show_in_estimates: false, estimatorManualEligible: false, catalogCategory: "manual_recurring_estimate_discount" },
        { id: "d3", discount_key: "referral", name: "Referral Credit", discount_type: "fixed_amount", amount: 25, show_in_estimates: false, estimatorManualEligible: false, catalogCategory: "manual_recurring_estimate_discount" },
        { id: "d4", discount_key: "neighbor_same_street", name: "Neighbor / Same-Street Discount", discount_type: "percentage", amount: 5, show_in_estimates: true, estimatorManualEligible: true, catalogCategory: "manual_recurring_estimate_discount" },
      ]);
    }
    if (path.includes("/api/admin/estimator/calculate-estimate")) {
      return jsonResponse(SAMPLE_RESULT);
    }
    if (path.endsWith("/api/admin/estimates")) {
      return jsonResponse({
        id: "est-1",
        token: "tok-1",
        editVersion: "v1",
        status: "draft",
        viewUrl: "/estimate/tok-1",
        monthlyTotal: 39,
        annualTotal: 468,
        onetimeTotal: 0,
      }, 201);
    }
    return jsonResponse({});
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("isWaveGuardSetupFeeCandidate", () => {
  it("matches only solo residential non-member pest or mosquito quotes", () => {
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true })).toBe(true);
    expect(isWaveGuardSetupFeeCandidate({ svcMosquito: true })).toBe(true);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true, svcLawn: true })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true, svcMosquito: true })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcLawn: true })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true, isCommercial: "YES" })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true, isRecurringCustomer: "YES" })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true }, { existingCustomerMatch: { hasActivePlan: true } })).toBe(false);
    expect(isWaveGuardSetupFeeCandidate({ svcPest: true }, { moveMode: true })).toBe(false);
  });
});

describe("discountCatalog show_in_estimates filtering", () => {
  it("hides rows with show_in_estimates=false even if catalogCategory is manual_recurring_estimate_discount", () => {
    expect(isEstimatorManualDiscount({ show_in_estimates: false, catalogCategory: "manual_recurring_estimate_discount" })).toBe(false);
    expect(isEstimatorManualDiscount({ show_in_estimates: true, catalogCategory: "manual_recurring_estimate_discount" })).toBe(true);
    expect(isServiceSpecificCredit({ show_in_estimates: false, catalogCategory: "service_specific_credit", discount_type: "free_service" })).toBe(false);
  });
});

describe("EstimateToolViewV2 $99 setup-fee waiver and preset list", () => {
  it("hides prepayment/referral presets and shows Neighbor / Same-Street preset", async () => {
    const { container } = render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );
    await waitFor(() => {
      const presetSelect = Array.from(container.querySelectorAll("select")).find((sel) =>
        Array.from(sel.options).some((o) => o.value === "__custom__"),
      );
      expect(presetSelect).toBeTruthy();
      const values = Array.from(presetSelect.options).map((o) => o.value);
      expect(values).toContain("military");
      expect(values).toContain("neighbor_same_street");
      expect(values).not.toContain("prepayment");
      expect(values).not.toContain("referral");
    });
  });

  it("lets an admin check the $99 waiver, requires a reason, previews waived, and saves operatorPriceAdjustment", async () => {
    render(
      <MemoryRouter>
        <EstimateToolViewV2 initialAddress="123 Main St, Bradenton, FL 34211" />
      </MemoryRouter>,
    );

    // Waiver control is hidden before solo pest/mosquito is selected.
    expect(screen.queryByTestId("waveguard-setup-waiver-control")).toBeNull();

    // Select Pest Control and enter home sq ft.
    const pestCheckbox = screen.getByLabelText(/^Pest Control$/i);
    fireEvent.click(pestCheckbox);

    const waiverWrap = await screen.findByTestId("waveguard-setup-waiver-control");
    const waiverCheckbox = waiverWrap.querySelector('[role="switch"]');
    fireEvent.click(waiverCheckbox);

    // Enter home sq ft so Generate passes property validation.
    const sqFtInput = document.querySelector('input[placeholder="e.g. 2000"]') || screen.getByLabelText(/Home sq ft/i);
    fireEvent.change(sqFtInput, { target: { value: "2000" } });

    // Blank reason blocks Generate cleanly.
    fireEvent.click(screen.getByRole("button", { name: /^Generate$/i }));
    const feedback = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(feedback).toHaveTextContent(/internal reason/i);
    await act(async () => { fireEvent.click(within(feedback).getByRole("button", { name: "OK" })); });

    // Enter reason, generate, then save.
    const reasonInput = screen.getByLabelText("Internal reason for setup fee waiver");
    fireEvent.change(reasonInput, { target: { value: "Matched Orkin offer" } });
    fireEvent.click(screen.getByRole("button", { name: /^Generate$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("operator-setup-fee-waived-banner")).toBeInTheDocument();
    });

    const calcCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/calculate-estimate"));
    const calcBody = JSON.parse(calcCall[1].body);
    expect(calcBody.operatorSetupFeeWaiver).toEqual({
      waiveSetupFee: true,
      internalReason: "Matched Orkin offer",
    });
    expect(calcBody.options.waiveSetupFee).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => {
      const saveCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith("/api/admin/estimates") && init?.method === "POST");
      expect(saveCall).toBeTruthy();
      const saveBody = JSON.parse(saveCall[1].body);
      expect(saveBody.estimateData.operatorPriceAdjustment).toEqual({
        waiveSetupFee: true,
        internalReason: "Matched Orkin offer",
      });
    });
  });

  it("hides the waiver control for non-admin sessions", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByLabelText(/^Pest Control$/i));
    expect(screen.queryByTestId("waveguard-setup-waiver-control")).toBeNull();
  });

  it("hydrates the waiver checkbox and reason from edit-source and omits operatorPriceAdjustment when unchecked", async () => {
    fetchMock.mockImplementation((url, init) => {
      const path = String(url);
      if (path.includes("/admin/discounts")) return jsonResponse([]);
      if (path.includes("/edit-source")) {
        return jsonResponse({
          id: "est-edit-1",
          status: "draft",
          editable: true,
          editVersion: "v1",
          customerName: "Jane",
          address: "123 Main St, Bradenton, FL 34211",
          inputs: { svcPest: true, homeSqFt: "2000", address: "123 Main St, Bradenton, FL 34211" },
          result: SAMPLE_RESULT,
          engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ["PEST"], options: {} },
          operatorSetupFeeWaiver: { waived: true, internalReason: "Owner comp" },
        });
      }
      if (path.includes("/calculate-estimate")) {
        return jsonResponse({ ...SAMPLE_RESULT, oneTime: { ...SAMPLE_RESULT.oneTime, membershipFee: 99, total: 99 }, operatorSetupFeeWaived: false });
      }
      if (path.includes("/api/admin/estimates/est-edit-1") && init?.method === "PUT") {
        if (JSON.parse(init.body).dryRun) return jsonResponse({ pricingAuthority: "SERVER", monthlyTotal: 51 });
        return jsonResponse({ id: "est-edit-1", token: "tok-1", editVersion: "v2", status: "draft", monthlyTotal: 39, annualTotal: 468, onetimeTotal: 99 });
      }
      return jsonResponse({});
    });

    render(
      <MemoryRouter>
        <EstimateToolViewV2 editEstimateId="est-edit-1" />
      </MemoryRouter>,
    );

    const waiverWrap = await screen.findByTestId("waveguard-setup-waiver-control");
    const checkbox = waiverWrap.querySelector('[role="switch"]');
    expect(checkbox).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText("Internal reason for setup fee waiver")).toHaveValue("Owner comp");
    expect(screen.getByTestId("operator-setup-fee-waived-banner")).toBeInTheDocument();

    // Uncheck waiver, regenerate, and save revision.
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: /^Generate$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("operator-setup-fee-waived-banner")).toBeNull();
    });

    const commits = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT" && !JSON.parse(init.body).dryRun);
    const save = () => fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    save();
    const question = await screen.findByRole("dialog", { name: "Confirmation" });
    expect(question).toHaveTextContent(/server recomputed the final price/i);
    await act(async () => { fireEvent.click(within(question).getByRole("button", { name: "Cancel" })); });
    expect(commits()).toHaveLength(0);
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Save price" }));
    await waitFor(() => {
      expect(commits()).toHaveLength(1);
      const saveBody = JSON.parse(commits()[0][1].body);
      expect(saveBody.estimateData.operatorPriceAdjustment).toBeUndefined();
    });
  });
});
