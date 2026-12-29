// @vitest-environment jsdom
// A saved estimate the office reopens starts on Quick (owner 2026-12-29), unless Quick could not show it whole.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

const PEST = { service: "pest_control", name: "Pest Control", mo: 40, annual: 480, annualAfterDiscount: 480, visitsPerYear: 4 };
const result = (...services) => ({ recurring: { tier: "Bronze", serviceCount: 1, discount: 0, savings: 0, grandTotal: 40, annualAfterDiscount: 480, services }, oneTime: { total: 0, items: [], specItems: [] }, results: {}, totals: { year2mo: 40, year1: 480 } });
const SAVED = {
  id: "est-1", status: "sent", editVersion: "1", editable: true, customerId: "cust-1", customerName: "Jordan Sample",
  address: "100 Example Way, Venice, FL 34285", inputs: { svcPest: true, homeSqFt: "2000", lotSqFt: "9000" }, engineProfile: null, result: result(PEST),
};

let answer;
beforeEach(() => {
  localStorage.setItem("waves_admin_token", "test-token");
  answer = { ok: true, status: 200, body: SAVED };
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url);
    const { ok, status, body } = path.includes("/edit-source") ? answer : { ok: true, status: 200, body: path.includes("/admin/discounts") ? [] : {} };
    return { ok, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body), clone() { return this; } };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const open = () => render(
  <MemoryRouter initialEntries={["/admin/pipeline?tab=new&editEstimateId=est-1"]}>
    <Routes><Route path="/admin/pipeline" element={<EstimatesPageV2 />} /></Routes>
  </MemoryRouter>,
);
const onDetails = () => waitFor(() => expect(screen.getByText(/Editing existing estimate/i)).toBeVisible(), { timeout: 10000 });
const called = (part) => vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes(part));

it("opens on Quick at its saved price, with no paid lookup and no new price", async () => {
  open();
  expect(await screen.findByText("$120.00", {}, { timeout: 10000 })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Edit estimate" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  expect(screen.getByText(/Editing existing estimate/i)).not.toBeVisible();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  expect(called("/property-lookup")).toBe(false);
  expect(called("/calculate-estimate")).toBe(false);
});

it.each([
  ["has no service Quick knows", { inputs: { homeSqFt: "2000" } }],
  ["has a price Quick cannot place", { result: result({ ...PEST, service: "older_plan" }) }],
  ["would be asked for a size again", { inputs: { ...SAVED.inputs, svcRodentSanitation: true } }],
  ["needs its address confirmed", { addressUnverified: { reason: "Not on the county roll." } }],
])("opens on Details when it %s", async (_why, over) => {
  answer.body = { ...SAVED, ...over };
  open();
  await onDetails();
});

it("opens Details from a link to one section of the form", async () => {
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has none
  window.location.hash = "#estimate-services";
  open();
  await onDetails();
  // The form scrolls to the section on the next frame, while the link still names it.
  await new Promise((done) => requestAnimationFrame(done));
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  delete Element.prototype.scrollIntoView;
});

it("never offers the customer search while it loads, and says why it cannot be edited", async () => {
  answer.body = { ...SAVED, editable: false, blockReason: "This estimate was accepted." };
  open();
  expect(screen.getAllByText("Loading estimate…").some((el) => el.closest("[hidden]") === null)).toBe(true);
  expect(screen.queryByRole("button", { name: "New customer" })).toBeNull();
  await waitFor(() => expect(screen.getAllByText("This estimate was accepted.").some((el) => el.closest("[hidden]") === null)).toBe(true));
  expect(screen.queryByRole("button", { name: "New customer" })).toBeNull();
});

it("asks for a size an added service needs, and only then", async () => {
  answer.body = { ...SAVED, inputs: { svcPest: true, homeSqFt: "2000" } };
  open();
  expect(await screen.findByText("$120.00", {}, { timeout: 10000 })).toBeVisible();
  expect(screen.queryByText("How many sq ft is the lawn?")).toBeNull();
  fireEvent.focus(screen.getByLabelText("Search services"));
  fireEvent.click(screen.getByRole("tab", { name: "Lawn" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Recurring lawn care" }));
  expect(await screen.findByText("How many sq ft is the lawn?")).toBeVisible();
  expect(called("/property-lookup")).toBe(false);
});

it("stays on Details once the office goes there", async () => {
  open();
  await screen.findByText("$120.00", {}, { timeout: 10000 });
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  await onDetails();
});
