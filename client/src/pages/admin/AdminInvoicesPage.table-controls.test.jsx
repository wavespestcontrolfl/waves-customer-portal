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
} from "@testing-library/react";
import { Link, MemoryRouter } from "react-router-dom";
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
const invoiceRequests = () =>
  requests.filter((request) => request.url.pathname === "/api/admin/invoices");

beforeEach(() => {
  requests = [];
  listResponse = (url) => {
    const page = Number(url.searchParams.get("page") || 1);
    return json({ invoices: [invoice(page)], total: 250, page });
  };
  detailResponse = () => json(invoice("deep"));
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
      if (
        method === "GET" &&
        url.pathname === "/api/admin/invoices/payment-notices"
      ) {
        return json({ notices: [] });
      }
      if (method === "GET" && url.pathname === "/api/admin/feature-flags") {
        return json({ flags: {} });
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
const loadMore = () => screen.getByRole("button", { name: "Load" });
const latest = () => invoiceRequests().at(-1).url.searchParams;

describe("invoice list paging", () => {
  it("adds the next page under the first", async () => {
    listResponse = (url) => {
      const page = Number(url.searchParams.get("page") || 1);
      return json({ invoices: [invoice(page)], total: 101, page });
    };
    await openPage("/admin/invoices");
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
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
    expect(screen.getByRole("button", { name: "Load" })).toBeInTheDocument();
  });

  it("reads each section by its own name and puts a search on top of it", async () => {
    await openPage("/admin/invoices");
    expect(latest().has("status")).toBe(false);
    for (const [name, status] of [["Overdue", "overdue"], ["Unpaid", "unpaid"], ["Drafts", "draft"], ["Receipts", "needs_receipt"], ["Paid", "paid"], ["Prepaid", "prepaid"]]) {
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

  it("opens the charts in place of the list, and a link to an invoice goes back to the list", async () => {
    const aging = { current: 0, days_30: 80, days_60: 0, days_90: 0, over_90: 0 };
    detailResponse = (url) => json(url.pathname.endsWith("/charts") ? { unit: "month", unfinished: true, buckets: [], aging } : invoice("deep"));
    render(<MemoryRouter initialEntries={["/admin/invoices"]}><AdminInvoicesPage /><Link to="/admin/invoices?invoice=invoice-1">Alert</Link></MemoryRouter>);
    const row = { name: /Customer 1.*INV-1/ };
    await screen.findByRole("button", row);
    section("Dashboard");
    expect(await screen.findByText("$80 is late")).toBeInTheDocument();
    expect(screen.queryByRole("button", row)).not.toBeInTheDocument();
    expect(invoiceRequests()).toHaveLength(1);
    fireEvent.click(screen.getByRole("link", { name: "Alert" }));
    expect(await screen.findByRole("button", row)).toBeInTheDocument();
    expect(screen.queryByText("$80 is late")).not.toBeInTheDocument();
  });

  it("filters by a status word typed in the search, whatever section is open", async () => {
    await openPage("/admin/invoices");
    const type = (value) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value } });
    type("overdue smith");
    await waitFor(() => expect([latest().get("status"), latest().get("search")]).toEqual(["overdue", "smith"]));
    section("Paid");
    type("drafts");
    await waitFor(() => expect([latest().get("status"), latest().get("search")]).toEqual(["draft", null]));
    // Only voided invoices can be archived, so the Paid filter would hide every one.
    type("archived");
    await waitFor(() => expect([latest().get("archived"), latest().get("status")]).toEqual(["only", null]));
    type("");
    await waitFor(() => expect(latest().get("status")).toBe("paid"));
  });

  it("shows only the search bar above the rows: no totals, no Select", async () => {
    await openPage("/admin/invoices");
    expect(screen.queryByText(/outstanding/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Select", exact: true })).not.toBeInTheDocument();
    expect(requests.some((request) => request.url.pathname.endsWith("/stats"))).toBe(false);
  });
});

describe("money waiting for a person", () => {
  const notice = { id: "n1", payer_name: "Pat Example", amount_cents: 52000, park_reason: "no_match", source: "bank_feed", received_at: "2026-12-24T17:00:00Z", candidates: [] };
  const showWith = async (notices) => {
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input, options) => (String(input).includes("/payment-notices") ? Promise.resolve(json({ notices })) : base(input, options))));
    await openPage("/admin/invoices");
  };

  it("shows Zelle payments to review on All only, and keeps Record check on every section", async () => {
    await showWith([notice]);
    expect(await screen.findByText("Zelle payments to review (1)")).toBeInTheDocument();
    for (const name of ["Overdue", "Unpaid", "Drafts", "Receipts", "Paid", "Prepaid", "Archived", "Dashboard"]) {
      section(name);
      expect(screen.queryByTestId("zelle-notices-card")).not.toBeInTheDocument();
    }
    // A plus marks the button that makes something new. Record check is words alone.
    expect(screen.getByRole("button", { name: "Invoice" }).querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Record check" }).querySelector("svg")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Record check" }));
    expect(await screen.findByRole("dialog", { name: "Record check" })).toBeInTheDocument();
  });

  it("offers only Ignore when no invoice can take the payment, and Apply once there is one", async () => {
    await showWith([notice]);
    expect(await screen.findByRole("button", { name: "Ignore" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Apply/ })).not.toBeInTheDocument();
    cleanup();
    await showWith([{ ...notice, candidates: [{ invoice_id: "i1", invoice_number: "INV-9", customer_name: "Pat Example", exact_amount: true }] }]);
    expect(await screen.findByRole("button", { name: "Apply & send receipt" })).toBeDisabled();
  });
});
