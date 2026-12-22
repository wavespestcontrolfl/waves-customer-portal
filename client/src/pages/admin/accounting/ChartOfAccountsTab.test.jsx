// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AccountRegisterSheet from "./AccountRegisterSheet";
import ChartOfAccountsTab from "./ChartOfAccountsTab";

const account = (code, name, account_type, debit_cents, credit_cents, extra = {}) => ({
  id: code, code, name, account_type, debit_cents, credit_cents, line_count: 1, ...extra,
});
const accounts = [
  account("1500", "Service Vehicles", "asset", 1000000, 0),
  account("1590", "Accumulated Depreciation", "asset", 0, 250000),
  account("1060", "Undeposited Funds", "asset", 0, 0, { line_count: 0 }),
  account("4000", "Residential Pest Revenue", "revenue", 0, 500000),
];
let respond;

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    const { status = 200, body } = await respond(String(url), options);
    return new Response(JSON.stringify(body), { status });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("subtracts contra accounts from the group total and keeps unused accounts behind one button", async () => {
  respond = () => ({ body: { accounts } });
  render(<ChartOfAccountsTab />);
  expect(await screen.findByRole("button", { name: /^Assets/ })).toHaveTextContent("$7,500.00");
  expect(screen.getByRole("button", { name: /Accumulated Depreciation/ })).toHaveTextContent("-$2,500.00");
  expect(screen.getByRole("button", { name: /^Revenue/ })).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Undeposited Funds")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show 1 with no activity" }));
  expect(screen.getByText("Undeposited Funds")).toBeVisible();
});

it("finds closed, unused and whole account types through search", async () => {
  respond = () => ({ body: { accounts } });
  render(<ChartOfAccountsTab />);
  await screen.findByRole("button", { name: /^Assets/ });
  const search = screen.getByRole("searchbox", { name: "Search accounts" });
  fireEvent.change(search, { target: { value: "residential" } });
  expect(screen.getByText("Residential Pest Revenue")).toBeVisible();
  expect(screen.queryByText("Service Vehicles")).toBeNull();
  fireEvent.change(search, { target: { value: "assets" } });
  expect(screen.getByText("Undeposited Funds")).toBeVisible();
  expect(screen.queryByText("Residential Pest Revenue")).toBeNull();
});

it("keeps the newest register request and retries a failed one", async () => {
  const pending = [];
  respond = (url) => new Promise((resolve) => pending.push({ url, resolve }));
  const register = (memo) => ({ body: {
    closing_balance_cents: 100, total: 1,
    transactions: [{ id: memo, entry_number: 1, entry_date: "2026-11-08", memo, debit_cents: 100, credit_cents: 0, running_balance_cents: 100 }],
  } });
  const props = { account: accounts[0], onClose: vi.fn() };
  const { rerender } = render(<AccountRegisterSheet key="a" {...props} />);
  rerender(<AccountRegisterSheet key="b" {...props} initialFrom="2026-11-01" initialTo="2026-11-30" />);
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1].url).toContain("from=2026-11-01&to=2026-11-30");
  pending[1].resolve({ status: 503, body: { error: "Register unavailable" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("Register unavailable");
  pending[0].resolve(register("Old response"));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(pending).toHaveLength(3));
  pending[2].resolve(register("Current response"));
  expect(await screen.findByText("Current response")).toBeVisible();
  expect(screen.queryByText("Old response")).toBeNull();
});
