// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentRequestsPage from "./DocumentRequestsPage";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

const response = (data, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  json: async () => data,
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const request = (id, title) => ({
  id,
  title,
  status: "open",
  requestStatus: "open",
  contractType: "document_template",
  customerId: `customer-${id}`,
  customer: { name: `Customer ${id}` },
  deliverySummary: {},
});

beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  adminFetch.mockReset();
});

afterEach(cleanup);

function mount() {
  return render(<MemoryRouter><DocumentRequestsPage /></MemoryRouter>);
}

it("keeps fresh request data when an older overlapping load resolves later", async () => {
  const old = deferred();
  let listCalls = 0;
  adminFetch.mockImplementation((path) => {
    if (path === "/admin/contracts/requests/stats") {
      return Promise.resolve(response({ stats: { open: 1 } }));
    }
    if (path.startsWith("/admin/contracts/requests?")) {
      listCalls += 1;
      if (listCalls === 2) return old.promise;
      return Promise.resolve(response({ requests: [request("fresh", "Fresh agreement")] }));
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  mount();
  await waitFor(() => expect(listCalls).toBe(1));
  await screen.findByText("Fresh agreement");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(listCalls).toBe(2));
  fireEvent.change(screen.getByLabelText("Search requests"), { target: { value: "fresh" } });
  await screen.findByText("Fresh agreement");
  expect(screen.queryByText("Loading document requests...")).not.toBeInTheDocument();
  fireEvent(window, new Event("online"));
  expect(listCalls).toBe(3);

  await act(async () => old.resolve(response({ requests: [request("stale", "Stale agreement")] })));
  expect(screen.getByText("Fresh agreement")).toBeInTheDocument();
  expect(screen.queryByText("Stale agreement")).not.toBeInTheDocument();
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(listCalls).toBe(4));
  expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
});

it("offers an in-page retry after a list refresh fails", async () => {
  let listCalls = 0;
  adminFetch.mockImplementation((path) => {
    if (path.endsWith("/send-email")) return Promise.resolve(response({ error: "Delivery failed" }, { ok: false }));
    if (path === "/admin/contracts/requests/stats") return Promise.resolve(response({ stats: {} }));
    if (path.startsWith("/admin/contracts/requests?")) {
      listCalls += 1;
      if (listCalls === 1) return Promise.resolve(response({ error: "Temporary outage" }, { ok: false, status: 503 }));
      return Promise.resolve(response({ requests: path.includes("search=empty") ? [] : [request("retry", "Recovered agreement")] }));
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Temporary outage");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Recovered agreement");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Email", exact: true }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Delivery failed");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(listCalls).toBe(3));
  expect(screen.getByRole("alert")).toHaveTextContent("Delivery failed");
  fireEvent.change(screen.getByLabelText("Search requests"), { target: { value: "empty" } });
  await screen.findByText("No document requests match this view.");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("omits the 5 KPI stat cards and never fetches /admin/contracts/requests/stats", async () => {
  adminFetch.mockImplementation((path) => {
    if (path.startsWith("/admin/contracts/requests?")) {
      return Promise.resolve(response({ requests: [request("r1", "Bora-Care Wood Treatment Agreement")] }));
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  mount();
  await screen.findByText("Bora-Care Wood Treatment Agreement");
  expect(screen.queryByText("Viewed unsigned")).not.toBeInTheDocument();
  expect(screen.queryByText("Expiring soon")).not.toBeInTheDocument();
  expect(screen.queryByText("Failed delivery")).not.toBeInTheDocument();
  expect(screen.queryByText("Signed this week")).not.toBeInTheDocument();
  expect(adminFetch.mock.calls.some(([p]) => p.includes("/requests/stats"))).toBe(false);
});

it("renders blank search input, preserved status tab state, primary row actions, and ghost destructive cancel flow", async () => {
  adminFetch.mockImplementation((path) => {
    if (path.startsWith("/admin/contracts/requests?")) {
      return Promise.resolve(response({ requests: [request("r1", "Bora-Care Wood Treatment Agreement")] }));
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  mount();
  await screen.findByText("Bora-Care Wood Treatment Agreement");

  const searchInput = screen.getByLabelText("Search requests");
  expect(searchInput).toHaveAttribute("type", "search");
  expect(searchInput).toHaveAttribute("placeholder", "Search");

  const openTab = screen.getByRole("button", { name: "Open" });
  expect(openTab).toHaveAttribute("aria-current", "page");
  expect(openTab).not.toHaveClass("ui-btn-primary");

  const emailBtn = screen.getByRole("button", { name: "Email", exact: true });
  expect(emailBtn).toHaveClass("ui-btn-primary");
  expect(emailBtn.parentElement).toHaveClass("u-mobile-slider");
  expect(screen.getByRole("button", { name: "SMS", exact: true })).toHaveClass("ui-btn-primary");
  expect(screen.getByRole("button", { name: "Remind", exact: true })).toHaveClass("ui-btn-primary");
  expect(screen.getByRole("button", { name: "New link", exact: true })).toHaveClass("ui-btn-primary");

  const cancelTrigger = screen.getByRole("button", { name: "Cancel", exact: true });
  expect(cancelTrigger).not.toHaveClass("ui-btn-primary");
  expect(cancelTrigger).not.toHaveClass("bg-alert-fg");

  fireEvent.click(cancelTrigger);
  const dialog = await screen.findByRole("dialog");
  const keepBtn = within(dialog).getByRole("button", { name: "Keep request" });
  const confirmCancelBtn = within(dialog).getByRole("button", { name: "Cancel request" });
  expect(keepBtn).not.toHaveClass("ui-btn-primary");
  expect(keepBtn).not.toHaveClass("ui-btn-secondary");
  expect(confirmCancelBtn).toHaveClass("ui-btn-primary");
  expect(confirmCancelBtn).not.toHaveClass("bg-alert-fg");
});
