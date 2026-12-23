// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { Link, MemoryRouter } from "react-router-dom";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
}));
vi.mock("../../components/schedule/CreateAppointmentModal", () => ({
  default: () => null,
}));
vi.mock("./PipelineAnalytics", () => ({
  default: () => <div>Pipeline summary</div>,
  isFollowUpOverdueEstimate: () => false,
  isGoingColdEstimate: () => false,
  isPickReasonEstimate: () => false,
}));
// The page imports the Call today rule from its shared home; stubbed as the analytics mock stubbed it before.
vi.mock("@estimate-call-today", () => ({
  isCallTodayEstimate: () => false,
  lastEngagementMs: () => null,
  staffFollowedUp: () => false,
}));
vi.mock("./WinLossSlicesCard", () => ({ default: () => null }));
vi.mock("./SourcePerformanceCard", () => ({ default: () => null }));

const ESTIMATES = Array.from({ length: 26 }, (_, index) => {
  const sequence = index + 1;
  const day = sequence === 26 ? 25 : 26;
  return {
    id: `estimate-${String(sequence).padStart(3, "0")}`,
    token: `token-${sequence}`,
    status: "sent",
    customerId: `customer-${sequence}`,
    customerName: `Estimate ${String(sequence).padStart(3, "0")}`,
    customerEmail: `fixture-${sequence}@example.test`,
    customerPhone: `+1941555${String(sequence).padStart(4, "0")}`,
    address: `${sequence} Fixture Avenue`,
    monthlyTotal: 27 - sequence,
    createdAt: new Date(Date.UTC(2026, 9, day, 12, 0, -index)).toISOString(),
    serviceLines: [],
  };
});

function response(body) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    clone() {
      return this;
    },
  };
}

function renderPage(path, width = 1440) {
  window.innerWidth = width;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <EstimatesPageV2 />
      <Link to="/admin/pipeline?tab=estimates&selectedQuote=older">Find older quote</Link>
      <Link to="/admin/pipeline?tab=estimates&selectedQuote=gone">Find removed quote</Link>
      <Link to="/admin/pipeline?tab=estimates">Exit preview</Link>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      const parsed = new URL(String(url), "http://fixture.invalid");
      if (parsed.pathname === "/api/admin/estimates") {
        if (parsed.searchParams.has("selectedQuote")) {
          const row = { ...ESTIMATES[0], id: "older", customerName: "Older quote" };
          return response({ estimates: parsed.searchParams.get("selectedQuote") === "older" ? [row] : [ESTIMATES[1]] });
        }
        if (parsed.searchParams.get("sentOnly") === "1") {
          return response({ estimates: ESTIMATES, truncated: true });
        }
        return response({ estimates: [], truncated: false });
      }
      return response({ resolved: 0, drafted: 0, sources: [] });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("offers no 1× option or invoice mode on a customer's own plan quote, even one already on (codex pre-push r29 on #8132; tenth pre-push audit)", async () => {
  const rows = [
    { ...ESTIMATES[0], id: "estimate-own", customerName: "Own Mint", source: "plan_restart" },
    {
      ...ESTIMATES[1],
      id: "estimate-own-on",
      customerName: "Own Mint On",
      source: "plan_start",
      showOneTimeOption: true,
      billByInvoice: true,
    },
    { ...ESTIMATES[2], id: "estimate-staff", customerName: "Staff Quote", source: "admin" },
  ];
  fetch.mockImplementation(async (url) => {
    const parsed = new URL(String(url), "http://fixture.invalid");
    if (parsed.pathname === "/api/admin/estimates") {
      return response({
        estimates: parsed.searchParams.get("sentOnly") === "1" ? rows : [],
        truncated: false,
      });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  });
  renderPage("/admin/pipeline?tab=estimates");
  const menuFor = async (name) => {
    fireEvent.click(
      await screen.findByRole("button", { name: `Actions for ${name}` }),
    );
  };
  const closeMenu = () =>
    fireEvent.click(screen.getByRole("button", { name: "Close actions menu" }));

  await menuFor("Own Mint");
  expect(screen.queryByRole("button", { name: "1× Option: Off" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Invoice mode: Off" })).not.toBeInTheDocument();
  closeMenu();
  // The server refuses turning one back off too, so an option already on is not listed either.
  await menuFor("Own Mint On");
  expect(screen.queryByRole("button", { name: "1× Option: On" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Invoice mode: On" })).not.toBeInTheDocument();
  closeMenu();
  await menuFor("Staff Quote");
  expect(screen.getByRole("button", { name: "1× Option: Off" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Invoice mode: Off" })).toBeInTheDocument();
});

it.each([
  "/admin/pipeline?tab=estimates",
  "/admin/pipeline?tab=estimates&tableControls=0",
])("keeps the existing controls when the preview is off: %s", async (path) => {
  renderPage(path);
  await screen.findByText("Estimate 001");
  expect(
    screen.getByRole("searchbox", { name: "Search estimates" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("searchbox", { name: "Estimates search" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("navigation", { name: "Estimates pagination" }),
  ).not.toBeInTheDocument();
});

it("pages, sorts, searches, and resets the desktop loaded batch", async () => {
  const { container } = renderPage(
    "/admin/pipeline?tab=estimates&tableControls=1",
  );
  await screen.findByText("Estimate 001");
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
  expect(screen.getByText("1–25 of 26 loaded estimates")).toBeInTheDocument();
  expect(container.querySelectorAll("[data-estimate-id]")).toHaveLength(25);

  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(await screen.findByText("Estimate 026")).toBeInTheDocument();
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();

  fireEvent.change(
    screen.getByRole("searchbox", { name: "Estimates search" }),
    { target: { value: "Estimate 001" } },
  );
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  expect(container.querySelectorAll("[data-estimate-id]")).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
  fireEvent.change(screen.getByLabelText("Estimates sort"), {
    target: { value: "amount-asc" },
  });
  expect(await screen.findByText("Estimate 026")).toBeInTheDocument();
  expect(container.querySelector("[data-estimate-id]")).toHaveAttribute(
    "data-estimate-id",
    "estimate-026",
  );

  fireEvent.change(screen.getByLabelText("Estimates rows per page"), {
    target: { value: "500" },
  });
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  expect(container.querySelectorAll("[data-estimate-id]")).toHaveLength(26);

  fireEvent.click(screen.getByRole("link", { name: "Exit preview" }));
  await waitFor(() =>
    expect(screen.queryByLabelText("Estimates sort")).not.toBeInTheDocument(),
  );
  expect(container.querySelector("[data-estimate-id]")).toHaveAttribute(
    "data-estimate-id",
    "estimate-001",
  );
});

it("opens the preview page containing an estimate notification target", async () => {
  const { container } = renderPage(
    "/admin/pipeline?tab=estimates&tableControls=1&estimateId=estimate-026",
  );
  await waitFor(() =>
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument(),
  );
  const target = container.querySelector('[data-estimate-id="estimate-026"]');
  expect(target).toBeInTheDocument();
  await waitFor(() => expect(target).toHaveClass("ring-2"));
  expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
});

it("globally sorts named mobile cards before paging and searching", async () => {
  const { container } = renderPage(
    "/admin/pipeline?tab=estimates&tableControls=1",
    390,
  );
  await screen.findByText("Estimate 001");
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
  expect(container.querySelectorAll("[data-estimate-id]")).toHaveLength(25);
  expect(screen.getByText(/loaded list hit its size cap/i)).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Estimates sort"), {
    target: { value: "amount-asc" },
  });
  expect(await screen.findByText("Estimate 026")).toBeInTheDocument();
  expect(container.querySelector("[data-estimate-id]")).toHaveAttribute(
    "data-estimate-id",
    "estimate-026",
  );
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(await screen.findByText("Estimate 001")).toBeInTheDocument();

  fireEvent.change(
    screen.getByRole("searchbox", { name: "Estimates search" }),
    { target: { value: "26 Fixture Avenue" } },
  );
  expect(await screen.findByText("Estimate 026")).toBeInTheDocument();
  expect(screen.getByText("1 result")).toBeInTheDocument();
  expect(
    screen.getByRole("button", {
      name: "Open Estimate 026 customer estimate history",
    }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
});

it("opens ?filter=drafts directly on Drafts with a summary banner and 1-tap Send and Delete buttons on desktop", async () => {
  const drafts = [
    {
      ...ESTIMATES[0],
      id: "draft-1",
      status: "draft",
      customerName: "Draft One",
      monthlyTotal: 50,
      annualTotal: 600,
    },
    {
      ...ESTIMATES[1],
      id: "draft-2",
      status: "draft",
      customerName: "Draft Two",
      monthlyTotal: 0,
      onetimeTotal: 250,
    },
  ];
  const sentRow = {
    ...ESTIMATES[2],
    id: "sent-1",
    status: "sent",
    customerName: "Already Sent Row",
  };
  const deletedIds = [];
  fetch.mockImplementation(async (url, opts = {}) => {
    const parsed = new URL(String(url), "http://fixture.invalid");
    if (parsed.pathname === "/api/admin/estimates" && (!opts.method || opts.method === "GET")) {
      if (parsed.searchParams.get("sentOnly") === "1") {
        return response({ estimates: [sentRow], truncated: false });
      }
      if (parsed.searchParams.get("status") === "draft") {
        return response({
          estimates: drafts.filter((d) => !deletedIds.includes(d.id)),
          truncated: false,
        });
      }
      return response({ estimates: [], truncated: false });
    }
    if (parsed.pathname === "/api/admin/estimates/draft-1" && opts.method === "DELETE") {
      deletedIds.push("draft-1");
      return response({ ok: true });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  });
  renderPage("/admin/pipeline?tab=estimates&filter=drafts", 1440);
  await screen.findByText("Draft One");
  expect(screen.queryByText("Already Sent Row")).not.toBeInTheDocument();

  const banner = screen.getByTestId("drafts-triage-banner");
  expect(banner).toHaveTextContent("2 unsent drafts · $850 waiting. Send or delete to clear.");
  expect(banner.textContent).not.toContain("—");

  expect(screen.getAllByRole("button", { name: "Send" })).toHaveLength(2);
  const deleteButtons = screen.getAllByRole("button", { name: "Delete" });
  expect(deleteButtons).toHaveLength(2);

  fireEvent.click(deleteButtons[0]);
  fireEvent.click(await screen.findByRole("button", { name: "Delete draft" }));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      "/api/admin/estimates/draft-1",
      expect.objectContaining({ method: "DELETE" }),
    ),
  );
  await waitFor(() =>
    expect(screen.queryByText("Draft One")).not.toBeInTheDocument(),
  );
  expect(screen.getByTestId("drafts-triage-banner")).toHaveTextContent(
    "1 unsent draft · $250 waiting. Send or delete to clear.",
  );
});

it("opens ?filter=drafts directly on Drafts with banner and neutral Send and Delete buttons on mobile", async () => {
  const draftRow = {
    ...ESTIMATES[0],
    id: "draft-m-1",
    status: "draft",
    customerName: "Mobile Draft Customer",
    monthlyTotal: 45,
  };
  const sentRow = {
    ...ESTIMATES[1],
    id: "sent-m-1",
    status: "sent",
    customerName: "Mobile Sent Customer",
  };
  fetch.mockImplementation(async (url, opts = {}) => {
    const parsed = new URL(String(url), "http://fixture.invalid");
    if (parsed.pathname === "/api/admin/estimates" && (!opts.method || opts.method === "GET")) {
      if (parsed.searchParams.get("sentOnly") === "1") {
        return response({ estimates: [sentRow], truncated: false });
      }
      if (parsed.searchParams.get("status") === "draft") {
        return response({ estimates: [draftRow], truncated: false });
      }
      return response({ estimates: [], truncated: false });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  });

  renderPage("/admin/pipeline?tab=estimates&filter=drafts", 375);
  await screen.findByText("Mobile Draft Customer");
  expect(screen.queryByText("Mobile Sent Customer")).not.toBeInTheDocument();
  expect(screen.getByTestId("drafts-triage-banner")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  const deleteBtn = screen.getByRole("button", { name: "Delete" });
  expect(deleteBtn).toBeEnabled();
  expect(deleteBtn).not.toHaveClass("text-alert-fg");
});

it("ignores unsupported ?filter= values such as ?filter=won and falls back to all", async () => {
  const acceptedRow = {
    ...ESTIMATES[0],
    id: "accepted-u-1",
    status: "accepted",
    customerName: "Accepted Fallback Customer",
  };
  const sentRow = {
    ...ESTIMATES[1],
    id: "sent-u-1",
    status: "sent",
    customerName: "Sent Fallback Customer",
  };
  fetch.mockImplementation(async (url, opts = {}) => {
    const parsed = new URL(String(url), "http://fixture.invalid");
    if (parsed.pathname === "/api/admin/estimates" && (!opts.method || opts.method === "GET")) {
      return response({ estimates: [acceptedRow, sentRow], truncated: false });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  });

  renderPage("/admin/pipeline?tab=estimates&filter=won", 375);
  await screen.findByText("Accepted Fallback Customer");
  expect(screen.getByText("Sent Fallback Customer")).toBeInTheDocument();
});

it.each([390, 1440])("opens one exact finder quote outside a narrowed, capped list at %i px", async (width) => {
  const { container } = renderPage("/admin/pipeline?tab=estimates&tableControls=1", width);
  await screen.findByText("Estimate 001");
  fireEvent.change(screen.getByRole("searchbox", { name: "Estimates search" }), { target: { value: "26 Fixture Avenue" } });
  await screen.findByText("Estimate 026");
  fireEvent.click(screen.getByText("Find older quote"));
  await screen.findByText("Older quote");
  expect(container.querySelectorAll("[data-estimate-id]")).toHaveLength(1);
  expect(container.querySelector("[data-estimate-id]")).toHaveAttribute("data-estimate-id", "older");
  expect(screen.queryByRole("searchbox")).toBeNull();
  fireEvent.click(screen.getByText("Find removed quote"));
  await screen.findByText("Quote unavailable");
  expect(container.querySelector("[data-estimate-id]")).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "All quotes" }));
  expect(await screen.findByText("Estimate 001")).toBeInTheDocument();
});
