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

it("renders blank search input, status under Filters, one yellow row action, and ghost destructive cancel flow", async () => {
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

  // Open is the page's own view: no count on Filters, no Clear.
  const filters = screen.getByRole("button", { name: "Filters" });
  expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  fireEvent.click(filters);
  expect(screen.getByLabelText("Status")).toHaveValue("open");

  const emailBtn = screen.getByRole("button", { name: "Email", exact: true });
  expect(emailBtn).toHaveClass("ui-btn-primary");
  expect(emailBtn.parentElement).toHaveClass("u-mobile-slider");
  expect(screen.getByRole("button", { name: "SMS", exact: true })).not.toHaveClass("ui-btn-primary");
  expect(screen.getByRole("button", { name: "Remind", exact: true })).not.toHaveClass("ui-btn-primary");
  expect(screen.getByRole("button", { name: "New link", exact: true })).not.toHaveClass("ui-btn-primary");

  // Words only on the row buttons.
  expect(emailBtn.parentElement.querySelector("svg")).toBeNull();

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

it("a picked status shows on Filters while it is closed, and Clear goes back to Open", async () => {
  adminFetch.mockImplementation(() => Promise.resolve(response({ requests: [request("r1", "Example agreement")] })));
  render(<MemoryRouter initialEntries={["/admin/contracts?tab=requests&status=signed"]}><DocumentRequestsPage /></MemoryRouter>);
  await screen.findByText("Example agreement");
  expect(adminFetch.mock.calls[0][0]).toContain("status=signed");
  expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("1");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  await waitFor(() => expect(adminFetch.mock.calls.at(-1)[0]).toContain("status=open"));
  expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
});

it("says what was sent in words, leaves out a channel with nothing sent, and names a failure once", async () => {
  adminFetch.mockImplementation(() => Promise.resolve(response({ requests: [
    { ...request("sent", "Sent agreement"), deliverySummary: { emailSent: 1, smsSent: 0, remindersSent: 2, deliveryFailures: 3 } },
    { ...request("quiet", "Quiet agreement"), deliverySummary: { emailSent: 0, smsSent: 0 } },
  ] })));
  mount();
  const sent = (await screen.findByText("Sent agreement")).closest("tr");
  expect(within(sent).getByText("1 email sent")).toBeInTheDocument();
  expect(within(sent).getByText("2 reminders sent")).toBeInTheDocument();
  expect(within(sent).getAllByText(/^Failed/)).toHaveLength(1);
  expect(within(sent).getByText("Failed 3")).toBeInTheDocument();
  expect(within(sent).queryByText(/SMS sent/)).not.toBeInTheDocument();
  expect(within(screen.getByText("Quiet agreement").closest("tr")).queryByText(/ sent$/)).not.toBeInTheDocument();
});

it("rows from the last status never stand under one that failed to load", async () => {
  adminFetch.mockImplementation((path) => Promise.resolve(path.includes("status=signed")
    ? response({ error: "Temporary outage" }, { ok: false, status: 503 })
    : response({ requests: [request("r1", "Example agreement")], total: 1 })));
  mount();
  await screen.findByText("Example agreement");
  fireEvent.click(screen.getByRole("button", { name: "Filters" }));
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "signed" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("Temporary outage");
  expect(screen.queryByText("Example agreement")).not.toBeInTheDocument();
  expect(screen.queryByText(/^Showing/)).not.toBeInTheDocument();
  expect(screen.queryByText("No document requests match this view.")).not.toBeInTheDocument();
});

it.each([
  ["Email", "/admin/contracts/r1/send-email", {}],
  ["SMS", "/admin/contracts/r1/send-sms", {}],
  ["Remind", "/admin/contracts/r1/remind", { channel: "email" }],
  ["New link", "/admin/contracts/r1/share-link", undefined],
])("%s sends the one request it always sent", async (name, path, body) => {
  adminFetch.mockImplementation((_path, options) => Promise.resolve(response(options?.method === "POST" ? {} : { requests: [request("r1", "Example agreement")] })));
  mount();
  await screen.findByText("Example agreement");
  fireEvent.click(screen.getByRole("button", { name, exact: true }));
  await waitFor(() => expect(adminFetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1));
  const [sentPath, options] = adminFetch.mock.calls.find(([, sent]) => sent?.method === "POST");
  expect([sentPath, options.body]).toEqual([path, body]);
  await waitFor(() => expect(screen.getByRole("button", { name, exact: true })).toBeEnabled());
});
