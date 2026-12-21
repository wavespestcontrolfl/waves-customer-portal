// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2, { hasAnyRecurringServiceSelected } from "./EstimateToolViewV2";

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
    grandTotal: 45,
    services: [{ service: "pest_control", name: "Quarterly Pest Control", annual: 540, visitsPerYear: 4 }],
  },
  oneTime: {
    membershipFee: 99,
    otSubtotal: 0,
    total: 99,
    items: [],
    specItems: [],
  },
  totals: { year1: 589, year2: 540, year2mo: 45 },
  firstVisitDiscount: { amount: 50, label: "$50 off first visit" },
};

let fetchMock;

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal("confirm", vi.fn(() => true));
  fetchMock = vi.fn((url) => {
    const path = String(url);
    if (path.includes("/admin/discounts")) return jsonResponse([]);
    if (path.includes("/api/admin/estimator/calculate-estimate")) {
      return jsonResponse(SAMPLE_RESULT);
    }
    if (path.endsWith("/api/admin/estimates")) {
      return jsonResponse({
        id: "est-fvd-1",
        token: "tok-fvd-1",
        editVersion: "v1",
        status: "draft",
        viewUrl: "/estimate/tok-fvd-1",
        monthlyTotal: 45,
        annualTotal: 540,
        onetimeTotal: 99,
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

describe("hasAnyRecurringServiceSelected", () => {
  it("returns true only when at least one recurring service is selected", () => {
    expect(hasAnyRecurringServiceSelected({})).toBe(false);
    expect(hasAnyRecurringServiceSelected({ svcOnetimePest: true })).toBe(false);
    expect(hasAnyRecurringServiceSelected({ svcPest: true })).toBe(true);
    expect(hasAnyRecurringServiceSelected({ svcLawn: true })).toBe(true);
    expect(hasAnyRecurringServiceSelected({ svcTermiteBait: true })).toBe(true);
  });
});

describe("EstimateToolViewV2 First-Visit-Only Discount", () => {
  it("lets an admin apply $50 off first visit, requires a reason, previews summary row, and saves estimateData.firstVisitDiscount", async () => {
    render(
      <MemoryRouter>
        <EstimateToolViewV2 initialAddress="123 Main St, Bradenton, FL 34211" />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("first-visit-discount-control")).toBeNull();

    fireEvent.click(screen.getByLabelText(/^Pest Control$/i));
    await screen.findByTestId("first-visit-discount-control");

    // Click quick preset button "$50 off first visit".
    fireEvent.click(screen.getByRole("button", { name: "$50 off first visit" }));

    const sqFtInput = document.querySelector('input[placeholder="e.g. 2000"]') || screen.getByLabelText(/Home Sq Ft/i);
    fireEvent.change(sqFtInput, { target: { value: "2000" } });

    // Missing internal reason blocks Generate cleanly.
    fireEvent.click(screen.getByRole("button", { name: /^Generate Estimate$/i }));
    expect(await screen.findByRole("dialog", { name: "Confirmation" })).toHaveTextContent(/internal reason/i);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "OK" })); });

    // Enter reason, generate, verify preview & payload.
    const reasonInput = screen.getByPlaceholderText(/Why is this first-visit discount granted/i);
    fireEvent.change(reasonInput, { target: { value: "Matched intro promo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Generate Estimate$/i }));

    await waitFor(() => {
      const row = screen.getByTestId("summary-first-visit-discount");
      expect(row).toHaveTextContent("$50 off first visit");
      expect(row).toHaveTextContent("first bill only");
      expect(row).toHaveTextContent("-$50.00");
    });

    const calcCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/calculate-estimate"));
    const calcBody = JSON.parse(calcCall[1].body);
    expect(calcBody.operatorFirstVisitDiscount).toEqual({
      amount: 50,
      label: "$50 off first visit",
      internalReason: "Matched intro promo",
    });

    fireEvent.click(screen.getByRole("button", { name: /^Save draft$/i }));
    await waitFor(() => {
      const saveCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith("/api/admin/estimates") && init?.method === "POST");
      expect(saveCall).toBeTruthy();
      const saveBody = JSON.parse(saveCall[1].body);
      expect(saveBody.estimateData.firstVisitDiscount).toEqual({
        amount: 50,
        label: "$50 off first visit",
        internalReason: "Matched intro promo",
      });
    });
  });

  it("hides the first-visit discount panel for non-admin sessions", () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    render(
      <MemoryRouter>
        <EstimateToolViewV2 />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByLabelText(/^Pest Control$/i));
    expect(screen.queryByTestId("first-visit-discount-control")).toBeNull();
  });

  it("hydrates from edit-source and omits estimateData.firstVisitDiscount after Clear", async () => {
    fetchMock.mockImplementation((url, init) => {
      const path = String(url);
      if (path.includes("/admin/discounts")) return jsonResponse([]);
      if (path.includes("/edit-source")) {
        return jsonResponse({
          id: "est-fvd-edit",
          status: "draft",
          editable: true,
          editVersion: "v1",
          customerName: "Alex",
          address: "123 Main St, Bradenton, FL 34211",
          inputs: { svcPest: true, homeSqFt: "2000", address: "123 Main St, Bradenton, FL 34211" },
          result: SAMPLE_RESULT,
          engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ["PEST"], options: {} },
          operatorFirstVisitDiscount: { amount: 50, label: "$50 off setup", internalReason: "Owner comp" },
        });
      }
      if (path.includes("/calculate-estimate")) {
        return jsonResponse({ ...SAMPLE_RESULT, firstVisitDiscount: undefined, totals: { year1: 639, year2: 540, year2mo: 45 } });
      }
      if (path.includes("/api/admin/estimates/est-fvd-edit") && init?.method === "PUT") {
        return jsonResponse({ id: "est-fvd-edit", token: "tok-1", editVersion: "v2", status: "draft", monthlyTotal: 45, annualTotal: 540, onetimeTotal: 99 });
      }
      return jsonResponse({});
    });

    render(
      <MemoryRouter>
        <EstimateToolViewV2 editEstimateId="est-fvd-edit" />
      </MemoryRouter>,
    );

    await screen.findByTestId("first-visit-discount-control");
    expect(screen.getByPlaceholderText(/Why is this first-visit discount granted/i)).toHaveValue("Owner comp");
    expect(screen.getByTestId("summary-first-visit-discount")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Generate Estimate$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("summary-first-visit-discount")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /^Save draft$/i }));
    await waitFor(() => {
      const putCalls = fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/api/admin/estimates/est-fvd-edit") && init?.method === "PUT");
      expect(putCalls.length).toBeGreaterThanOrEqual(2);
      const saveBody = JSON.parse(putCalls[putCalls.length - 1][1].body);
      expect(saveBody.estimateData.firstVisitDiscount).toBeUndefined();
    });
  });
});
