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
  within,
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
    sentAt: new Date(Date.UTC(2026, 9, day, 12, 0, -index)).toISOString(),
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
        if (parsed.searchParams.get("list") === "quotes") {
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
        estimates: parsed.searchParams.get("list") === "quotes" ? rows : [],
        truncated: false,
      });
    }
    return response({ resolved: 0, drafted: 0, sources: [] });
  });
  renderPage("/admin/pipeline?tab=estimates");
  const menuFor = async (name) => {
    const row = () => screen.findByRole("button", { name, exact: true });
    fireEvent.click(await row());
    fireEvent.click(await screen.findByRole("button", { name: /^Actions for estimate / }));
  };
  const closeMenu = () =>
    fireEvent.click(screen.getByRole("button", { name: "Close actions menu" }));

  await menuFor("Own Mint");
  expect(screen.queryByRole("switch", { name: "Offer one-time option" })).not.toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: "Bill by invoice, due when they accept" })).not.toBeInTheDocument();
  closeMenu();
  fireEvent.click(screen.getByRole("button", { name: "Own Mint", exact: true }));
  // The server refuses turning one back off too, so an option already on is not listed either.
  await menuFor("Own Mint On");
  expect(screen.queryByRole("switch", { name: "Offer one-time option" })).not.toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: "Bill by invoice, due when they accept" })).not.toBeInTheDocument();
  closeMenu();
  fireEvent.click(screen.getByRole("button", { name: "Own Mint On", exact: true }));
  await menuFor("Staff Quote");
  expect(screen.getByRole("switch", { name: "Offer one-time option" })).not.toBeChecked();
  // Saved at once, so PageSwipe must not count it as a form's unsaved switch.
  expect(screen.getByRole("switch", { name: "Offer one-time option" }).closest(".ui-switch-row")).toBeNull();
  expect(screen.getByRole("switch", { name: "Bill by invoice, due when they accept" })).not.toBeChecked();
});

const names = (container) => Array.from(container.querySelectorAll("[data-person]")).map((row) => within(row).getAllByRole("button")[0].textContent);
const search = () => screen.getByRole("searchbox", { name: "Search" });
const type = (value) => fireEvent.change(search(), { target: { value } });

it("finds a list, a period and an order by typing, with no row of buttons", async () => {
  const quote = (name, status, days, extra = {}) => {
    const at = new Date(Date.now() - days * 86400000).toISOString();
    return { ...ESTIMATES[0], id: name, customerId: name, customerName: name, customerPhone: null, status, createdAt: at, sentAt: at, monthlyTotal: 50, ...extra };
  };
  const rows = [quote("New", "sent", 0), quote("Old", "sent", 40), quote("Win", "accepted", 5, { monthlyTotal: 70 }), quote("Loss", "declined", 45)];
  fetch.mockImplementation(async (url) => response({ estimates: String(url).includes("list=quotes") ? rows : [] }));
  const { container } = renderPage("/admin/pipeline");
  await waitFor(() => expect(names(container)).toEqual(["New", "Old"])); // what is still open
  expect(screen.queryByRole("button", { name: /^(All|Drafts|Awaiting|Won|Lost|Archived|Date|Sort)$/ })).toBeNull();
  type("lost");
  expect(names(container)).toEqual(["Loss"]);
  type("won");
  expect(names(container)).toEqual(["Win"]);
  type("sent today");
  expect(names(container)).toEqual(["New"]);
  type("oldest");
  expect(names(container)).toEqual(["Loss", "Old", "Win", "New"]);
  type("highest");
  expect(names(container)[0]).toBe("Win");
  type("");
  await waitFor(() => expect(names(container)).toEqual(["New", "Old"]));
});

it("opens ?filter=drafts directly on Drafts with a summary banner and 1-tap Send and Delete buttons ", async () => {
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
      if (parsed.searchParams.get("list") === "quotes") {
        return response({
          estimates: [sentRow, ...drafts.filter((d) => !deletedIds.includes(d.id))],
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

it("opens one exact quote a link names, outside a narrowed, capped list", async () => {
  const { container } = renderPage("/admin/pipeline?tab=estimates");
  await screen.findByText("Estimate 001");
  type("26 Fixture Avenue");
  await waitFor(() => expect(names(container)).toEqual(["Estimate 026"]));
  fireEvent.click(screen.getByText("Find older quote"));
  await waitFor(() => expect(names(container)).toEqual(["Older quote"]));
  expect(screen.getByRole("button", { name: "Older quote" })).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(screen.getByText("Find removed quote"));
  await screen.findByText("This estimate is gone.");
  expect(names(container)).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "All leads" }));
  expect(await screen.findByText("Estimate 001")).toBeInTheDocument();
});
