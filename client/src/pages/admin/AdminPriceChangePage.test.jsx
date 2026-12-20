// @vitest-environment jsdom
// Notices go to real customers: one tap must never send, and a batch can only
// carry the exact list that was previewed.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminPriceChangePage from "./AdminPriceChangePage";

const PREVIEW = {
  count: 3, invalidCount: 0, overCap: false, digest: "fixture-digest", rows: [
    { customerId: "k1", name: "Avery Example", current: "$39.00", next: "$42.00", hasEmail: true, hasPhone: true },
    { customerId: "k2", name: "Jordan Sample", current: "$55.00", next: "$58.00", hasEmail: true, hasPhone: false },
    { customerId: "k3", name: "Riley Sample", current: "$60.00", next: "$63.00", hasEmail: false, hasPhone: false },
  ],
};
const response = (data, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => data });
let preview;
let send;
const bodies = (path) => fetch.mock.calls.filter(([url]) => url === `/api/admin/price-change/${path}`).map(([, options]) => JSON.parse(options.body));

beforeEach(() => {
  // 9:30 PM on Dec 19 in Florida is already Dec 20 in UTC.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T02:30:00Z") });
  preview = async () => response(PREVIEW);
  send = async () => response({ ok: true, message: "3 notices created." });
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn((url) => url.endsWith("/preview") ? preview() : send()));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const previewCustomers = async () => {
  render(<AdminPriceChangePage />);
  fireEvent.change(screen.getByLabelText("Change ($ / month)"), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview customers" }));
  await screen.findByText("Avery Example");
};
const openConfirm = async () => {
  await previewCustomers();
  fireEvent.click(screen.getByRole("button", { name: "Send 3 price notices" }));
  return screen.getByRole("dialog", { name: "Send 3 price notices?" });
};

describe("price notices", () => {
  it("sends nothing until the confirm step, which states exactly what goes out", async () => {
    const dialog = await openConfirm();
    expect(bodies("send")).toEqual([]);
    for (const fact of ["All locations", "+$3 a month", "Jan 23, 2027", "Cannot be reached", "This sends notices only. It does not change any customer's rate."]) {
      expect(within(dialog).getByText(fact)).toBeInTheDocument();
    }

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bodies("send")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Send 3 price notices" }));
    fireEvent.click(screen.getByRole("button", { name: "Send notices" }));
    expect(await screen.findByText("3 notices created.")).toBeInTheDocument();
    expect(bodies("send")).toEqual([{ increase: { type: "amount", value: 3 }, effectiveDate: "2027-01-23", cadenceLabel: "month", expectedCount: 3, expectedDigest: "fixture-digest" }]);
    expect(screen.queryByRole("button", { name: "Send 3 price notices" })).not.toBeInTheDocument();
  });

  it("sends once and cannot be closed while the send is running", async () => {
    let finish;
    send = () => new Promise((resolve) => { finish = () => resolve(response({ ok: true, message: "3 notices created." })); });
    const dialog = await openConfirm();
    const confirm = within(dialog).getByRole("button", { name: "Send notices" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    finish();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(bodies("send")).toHaveLength(1);
  });

  it("shows a refused or partly failed send as a problem and asks for a fresh preview", async () => {
    send = async () => response({ error: "The list is now 4 customers (you previewed 3)." }, false);
    fireEvent.click(within(await openConfirm()).getByRole("button", { name: "Send notices" }));
    expect((await screen.findByText(/The list is now 4 customers/)).closest('[role="alert"]')).toBeInTheDocument();
    expect(screen.queryByText("Avery Example")).not.toBeInTheDocument();

    send = async () => response({ ok: false, failed: 1, message: "2 notices created. 1 FAILED" });
    fireEvent.click(screen.getByRole("button", { name: "Preview customers" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send 3 price notices" }));
    fireEvent.click(screen.getByRole("button", { name: "Send notices" }));
    expect((await screen.findByText(/1 FAILED/)).closest('[role="alert"]')).toBeInTheDocument();
  });

  it("drops the previewed list when any field changes", async () => {
    await previewCustomers();
    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "venice" } });
    expect(screen.queryByText("Avery Example")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Send/ })).not.toBeInTheDocument();
  });

  it.each([
    ["9:30 PM in Florida, already Dec 20 in UTC", "2026-12-20T02:30:00Z"],
    ["noon in Florida", "2026-12-19T17:00:00Z"],
  ])("counts the 30 days in Florida time and refuses a sooner date before the preview, at %s", (_when, now) => {
    vi.setSystemTime(new Date(now));
    render(<AdminPriceChangePage />);
    const date = screen.getByLabelText("Effective date");
    expect(date).toHaveValue("2027-01-23");
    expect(date).toHaveAttribute("min", "2027-01-18");

    fireEvent.change(screen.getByLabelText("Change ($ / month)"), { target: { value: "3" } });
    fireEvent.change(date, { target: { value: "2027-01-17" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Choose Jan 18, 2027 or later");
    expect(screen.getByRole("button", { name: "Preview customers" })).toBeDisabled();
  });

  it.each([
    [{ count: 0, rows: [] }, "No matching recurring customers."],
    [{ overCap: true }, "This list is too long for one batch. Choose one location."],
    [{ invalidCount: 2 }, "2 customer(s) would go to $0 or below. Change the amount."],
  ])("offers no send for a list that cannot go out: %o", async (change, text) => {
    preview = async () => response({ ...PREVIEW, ...change });
    render(<AdminPriceChangePage />);
    fireEvent.change(screen.getByLabelText("Change ($ / month)"), { target: { value: "-3" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview customers" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Send/ })).not.toBeInTheDocument();
  });
});
