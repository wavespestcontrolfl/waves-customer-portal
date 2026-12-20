// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminInvoicesPage from "./AdminInvoicesPage";

const json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const invoice = (id, status = "sent") => ({
  id: `invoice-${id}`,
  invoice_number: `INV-${id}`,
  customer_id: `customer-${id}`,
  first_name: "Customer",
  last_name: String(id),
  status,
  total: 100 + Number(id || 0),
  due_date: "2099-12-31",
  service_date: "2026-10-20",
  line_items: [],
});

let requests;
let listResponse;
let detailResponse;
let batchResponse;
const invoiceRequests = () =>
  requests.filter((request) => request.url.pathname === "/api/admin/invoices");

beforeEach(() => {
  requests = [];
  listResponse = (url) => {
    const page = Number(url.searchParams.get("page") || 1);
    return json({ invoices: [invoice(page)], total: 250, page });
  };
  detailResponse = () => json(invoice("deep"));
  batchResponse = () =>
    json({
      total: 1,
      sent_count: 1,
      failed_count: 0,
      held_count: 0,
    });
  localStorage.clear();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem(
    "waves_admin_user",
    JSON.stringify({ id: "fixture-user", role: "admin" }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, options = {}) => {
      const url = new URL(String(input), "http://localhost");
      const method = options.method || "GET";
      requests.push({ method, url });
      if (method === "GET" && url.pathname === "/api/admin/invoices") {
        return listResponse(url);
      }
      if (method === "GET" && url.pathname === "/api/admin/invoices/stats") {
        return json({ paid: 0, outstanding: 250, overdue: 0 });
      }
      if (
        method === "GET" &&
        url.pathname === "/api/admin/invoices/payment-notices"
      ) {
        return json({ notices: [] });
      }
      if (method === "GET" && url.pathname === "/api/admin/feature-flags") {
        return json({ flags: {} });
      }
      if (
        method === "POST" &&
        url.pathname === "/api/admin/invoices/batch/send"
      ) {
        return batchResponse();
      }
      if (method === "GET" && url.pathname.startsWith("/api/admin/invoices/")) {
        return detailResponse(url);
      }
      return json({});
    }),
  );
});

afterEach(cleanup);
afterEach(() => vi.unstubAllGlobals());

async function openPage(path) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <AdminInvoicesPage />
    </MemoryRouter>,
  );
  await screen.findByRole("button", { name: /Customer 1.*INV-1/ });
}

const section = (name) => fireEvent.click(screen.getByRole("button", { name, exact: true }));
const loadMore = () => screen.getByRole("button", { name: /^Load more/ });
const latest = () => invoiceRequests().at(-1).url.searchParams;

describe("invoice list paging", () => {
  it("adds the next page under the first", async () => {
    listResponse = (url) => {
      const page = Number(url.searchParams.get("page") || 1);
      return json({ invoices: [invoice(page)], total: 101, page });
    };
    await openPage("/admin/invoices");
    fireEvent.click(screen.getByRole("button", { name: "Load more (1 of 101)" }));
    await screen.findByRole("button", { name: /Customer 2.*INV-2/ });
    expect(screen.getByText("#INV-1")).toBeInTheDocument();
    expect([latest().get("page"), latest().get("limit")]).toEqual(["2", "100"]);
  });

  it("drops the next page of a section that was left before it arrived", async () => {
    let releasePageTwo;
    listResponse = (url) => {
      if (url.searchParams.get("status") === "paid") {
        return json({ invoices: [invoice(8, "paid")], total: 1, page: 1 });
      }
      if (url.searchParams.get("page") === "2") {
        return new Promise((resolve) => {
          releasePageTwo = resolve;
        });
      }
      return json({ invoices: [invoice(1)], total: 200, page: 1 });
    };
    await openPage("/admin/invoices");
    fireEvent.click(loadMore());
    await waitFor(() => expect(releasePageTwo).toBeTypeOf("function"));
    section("Paid");
    await screen.findByRole("button", { name: /Customer 8.*INV-8/ });
    await act(async () => {
      releasePageTwo(json({ invoices: [invoice(2)], total: 200, page: 2 }));
    });
    expect(screen.queryByText("#INV-2")).not.toBeInTheDocument();
    expect(screen.getByText("#INV-8")).toBeInTheDocument();
  });

  it("keeps an off-page deep link outside the count", async () => {
    listResponse = () => json({ invoices: [invoice(1)], total: 125, page: 1 });
    await openPage("/admin/invoices?invoice=invoice-deep");
    expect(
      await screen.findByRole("button", { name: /Customer deep.*INV-deep/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load more (1 of 125)" })).toBeInTheDocument();
  });

  it("never sends a ticked invoice that left the list", async () => {
    listResponse = () => json({ invoices: [invoice(1)], total: 125, page: 1 });
    await openPage("/admin/invoices?invoice=invoice-deep");
    const linked = await screen.findByRole("button", { name: /Customer deep.*INV-deep/ });
    section("Select");
    fireEvent.click(screen.getByLabelText("Select invoice INV-deep"));
    expect(screen.getByRole("button", { name: "Send 1" })).toBeEnabled();
    fireEvent.click(linked);
    await waitFor(() => expect(screen.queryByText("#INV-deep")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Send 0" })).toBeDisabled();
    // Nor is it ticked again when a later page brings it back.
    listResponse = () => json({ invoices: [invoice("deep")], total: 125, page: 2 });
    fireEvent.click(loadMore());
    expect(await screen.findByLabelText("Select invoice INV-deep")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send 0" })).toBeDisabled();
  });

  it("keeps an invoice opened from a link out of the receipts, where its customer may want none", async () => {
    listResponse = () => json({ invoices: [invoice(1, "paid")], total: 1, page: 1 });
    detailResponse = () => json(invoice("deep", "paid"));
    await openPage("/admin/invoices?invoice=invoice-deep");
    section("Needs receipt");
    await waitFor(() => expect(latest().get("status")).toBe("needs_receipt"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Select", exact: true })).toBeEnabled());
    section("Select");
    fireEvent.click(screen.getByRole("checkbox", { name: "All 1" }));
    expect(screen.getByLabelText("Select invoice INV-1")).toBeChecked();
    expect(screen.getByLabelText("Select invoice INV-deep")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send 1 receipt" })).toBeEnabled();
  });

  it("counts an invoice opened from a link among the rows to pick", async () => {
    listResponse = () => json({ invoices: [invoice(1, "paid")], total: 125, page: 1 });
    await openPage("/admin/invoices?invoice=invoice-deep");
    await screen.findByRole("button", { name: /Customer deep.*INV-deep/ });
    section("Select");
    fireEvent.click(screen.getByRole("checkbox", { name: "All 1" }));
    expect(screen.getByLabelText("Select invoice INV-deep")).toBeChecked();
    expect(screen.getByRole("button", { name: "Send 1" })).toBeEnabled();
  });

  it("reads each section by its own name and puts a search on top of it", async () => {
    await openPage("/admin/invoices");
    expect(latest().has("status")).toBe(false);
    for (const [name, status] of [["Overdue", "overdue"], ["Unpaid", "unpaid"], ["Drafts", "draft"], ["Needs receipt", "needs_receipt"], ["Paid", "paid"], ["Prepaid", "prepaid"]]) {
      section(name);
      await waitFor(() => expect(latest().get("status")).toBe(status));
      expect(screen.getByRole("button", { name, exact: true })).toHaveAttribute("aria-current", "page");
    }
    section("Archived");
    await waitFor(() => expect(latest().get("archived")).toBe("only"));
    expect(latest().has("status")).toBe(false);
    section("Unpaid");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "needle" } });
    await waitFor(() => expect([latest().get("status"), latest().get("search"), latest().get("page")]).toEqual(["unpaid", "needle", "1"]));
  });

  it("forgets picked invoices when the section changes, and locks the list while a batch goes out", async () => {
    await openPage("/admin/invoices");
    section("Select");
    fireEvent.click(screen.getByLabelText("Select invoice INV-1"));
    expect(screen.getByRole("button", { name: "Send 1" })).toBeEnabled();
    let releaseList;
    const answerNow = listResponse;
    listResponse = () => new Promise((resolve) => { releaseList = resolve; });
    section("Unpaid");
    await waitFor(() => expect(releaseList).toBeTypeOf("function"));
    // The old rows are still on screen, but nothing can be picked from them.
    expect(screen.getByLabelText("Select invoice INV-1")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send 0" })).toBeDisabled();
    listResponse = answerNow;
    await act(async () => releaseList(json({ invoices: [invoice(1)], total: 1, page: 1 })));

    let releaseBatch;
    batchResponse = () => new Promise((resolve) => { releaseBatch = resolve; });
    fireEvent.click(screen.getByLabelText("Select invoice INV-1"));
    fireEvent.click(screen.getByRole("button", { name: "Send 1" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Send 1" }));
    await waitFor(() => expect(releaseBatch).toBeTypeOf("function"));
    expect(screen.getByRole("searchbox", { name: "Search" })).toBeDisabled();
    expect(screen.getByLabelText("Select invoice INV-1")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => releaseBatch(json({ total: 1, sent_count: 1 })));
    expect(await screen.findByRole("button", { name: "Select", exact: true })).toBeInTheDocument();
    expect(screen.queryByLabelText("Select invoice INV-1")).not.toBeInTheDocument();
  });
});
