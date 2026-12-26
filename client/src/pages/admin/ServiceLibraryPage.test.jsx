// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({ sections, activeKey, onSectionChange, ariaLabel, secondarySections = [], secondaryActiveKey, onSecondaryChange, secondaryAriaLabel, action, actions }) => {
    const resolvedActions = actions?.length ? actions : [action].filter(Boolean);
    return (
      <div>
        {resolvedActions.map((item) => (
          <button
            key={item.key || item.label}
            type="button"
            data-header-action="true"
            disabled={item.disabled}
            onClick={item.onClick}
          >
            {item.label}
          </button>
        ))}
        <nav aria-label={ariaLabel}>
          {sections.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              aria-current={activeKey === key ? "page" : undefined}
              onClick={() => onSectionChange(key)}
            >
              {label}
            </button>
          ))}
        </nav>
        {secondarySections.length > 0 && (
          <nav aria-label={secondaryAriaLabel}>
            {secondarySections.map(({ key, label }) => (
              <button key={key} type="button" aria-current={secondaryActiveKey === key ? "page" : undefined} onClick={() => onSecondaryChange(key)}>
                {label}
              </button>
            ))}
          </nav>
        )}
      </div>
    );
  },
}));

vi.mock("./ProtocolReferenceTabV2", () => ({ default: () => <div>Mixing screen</div> }));
// Mix safety's stand-in shows the rule its link names, and saves the way the screen does: under the page's lock.
vi.mock("./MixSafetySection", () => ({
  default: ({ opened, setSaving, onNotice }) => (
    <div>
      {`Mix safety screen${opened?.openId ? `, rule ${opened.openId}` : ""}`}
      <button type="button" onClick={() => { setSaving(true); onNotice("Rule saved"); }}>Save in Mix safety</button>
    </div>
  ),
}));
vi.mock("./TruckCardsSection", () => ({ default: () => <div>Truck cards screen</div> }));
vi.mock("../../lib/adminUsage", async (importOriginal) => ({
  ...(await importOriginal()),
  trackAdminPageView: vi.fn(),
}));

import { getAdminWorkspaceGroups, searchAdminWorkspacePages } from "../../config/adminNavigation";
import { trackAdminPageView } from "../../lib/adminUsage";
import ServiceLibraryPage from "./ServiceLibraryPage";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function renderServices(entry = "/admin/service-library", role) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Outlet context={{ user: { role } }} />}>
        <Route
          path="/admin/service-library"
          element={(
            <>
              <ServiceLibraryPage />
              <LocationProbe />
            </>
          )}
        />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("ServiceLibraryPage hub", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ services: [] }),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the office the charts, how the second service came in and who has pest control alone", async () => {
    const lines = [{ line: "Pest Control", revenue: 5000, visits: 40, costed: 40, margin: 52 }];
    const more = { months: [{ month: "2026-12-01", today: true, customers: 100, withMore: 34 }], sources: { app: 2, office: 31 }, pestOnly: [{ id: "c1", firstName: "Sample", lastName: "Customer", city: "Parrish" }], pestOnlyTotal: 66 };
    fetch.mockImplementation(async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes("/charts") ? { unit: "month", buckets: [], lines, more, zips: [] } : { services: [] }) }));
    renderServices("/admin/service-library?tab=dashboard", "admin");
    expect(await screen.findByText("Pest control keeps the most of each dollar")).toBeInTheDocument();
    expect(screen.getByText("34% of customers have 2 or more services")).toBeInTheDocument();
    expect(screen.getByText("How the second service came in")).toBeInTheDocument();
    expect(screen.getByText("Pest-only customers (66)")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Sample Customer/ })).toHaveAttribute("href", "/admin/customers?customerId=c1");
  });

  it("never offers or opens the money charts to a technician", async () => {
    renderServices("/admin/service-library?tab=dashboard", "technician");
    expect(await screen.findByRole("button", { name: "Catalog" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "Dashboard" })).not.toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/charts"))).toBe(false);
  });

  it.each([false, true])("saves only intentionally changed durations (edited: %s)", async (editDuration) => {
    const service = { id: "fixture-service", name: "Fixture Pest Service", category: "pest_control",
      is_active: true, default_duration_minutes: 30, min_duration_minutes: 30, max_duration_minutes: 40 };
    fetch.mockResolvedValue({ ok: true, json: async () => ({ services: [service] }) });
    renderServices();
    fireEvent.click(await screen.findByText(service.name));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed Service" } });
    if (editDuration) fireEvent.change(screen.getByRole("spinbutton", { name: "Duration (min)" }), { target: { value: "40" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(true));
    const [url, options] = fetch.mock.calls.find(([, options]) => options?.method === "PUT");
    expect(url).toBe("/api/admin/services/fixture-service");
    const payload = JSON.parse(options.body);
    expect(payload.name).toBe("Renamed Service");
    expect(payload).not.toHaveProperty("min_duration_minutes");
    expect(payload).not.toHaveProperty("max_duration_minutes");
    if (editDuration) expect(payload.default_duration_minutes).toBe(40);
    else expect(payload).not.toHaveProperty("default_duration_minutes");
  });

  it("shows the close-out rules a visit is held to and where they come from; a box change sends only that box", async () => {
    // A guessed service's stored boxes can lag the guess its visits are held to (owner 2026-12-21).
    const stale = { requires_service_report: true, requires_application_log: false, required_photo_count: 0,
      requires_customer_signature: false, requires_customer_notice: false };
    const guessed = { id: "fixture-foam", name: "Fixture Foam Service", category: "termite", is_active: true,
      closeout_requirements_source: "inferred_v1", ...stale,
      closeout_in_force: { ...stale, requires_application_log: true, required_photo_count: 2,
        requires_customer_notice: true, guessed: true } };
    const updated = { id: "fixture-sweep", name: "Fixture Sweep Service", category: "pest_control", is_active: true,
      closeout_requirements_source: "audit_closeout_truth_v1", ...stale, closeout_in_force: { ...stale, guessed: false } };
    fetch.mockImplementation(async (url, options) => ({
      ok: true,
      json: async () => (options?.method === "PUT" ? guessed : { services: [guessed, updated] }),
    }));
    renderServices();
    fireEvent.click(await screen.findByText(updated.name));
    expect(await screen.findByRole("textbox", { name: "Where these rules come from" }))
      .toHaveValue("Set by a system update");
    expect(screen.queryByText("audit_closeout_truth_v1")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText(guessed.name));
    await screen.findByRole("heading", { name: guessed.name });
    const summary = screen.getAllByRole("heading", { name: "Closeout Requirements" })[0].closest("section");
    for (const rule of ["Service report", "Application/material log", "2 photos", "Customer notice",
      "Guessed from the service type"]) expect(within(summary).getByText(rule)).toBeInTheDocument();
    expect(screen.queryByText("inferred_v1")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Application/material log" })).toBeChecked();
    expect(screen.getByRole("spinbutton", { name: "Required Photos" })).toHaveValue(2);
    const from = screen.getByRole("textbox", { name: "Where these rules come from" });
    expect(from).toHaveValue("Guessed from the service type");
    expect(from).toHaveAccessibleDescription("Changing any box sets all of them by hand.");

    fireEvent.click(screen.getByRole("checkbox", { name: "Customer signature" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(true));
    const [, options] = fetch.mock.calls.find(([, options]) => options?.method === "PUT");
    const sent = JSON.parse(options.body);
    delete sent.expected_updated_at;
    expect(sent).toEqual({ requires_customer_signature: true });
  });

  it.each([
    ["tab=mixing", "mixing", "Mixing", "Calculator"],
    ["tab=mix-safety", "mix-safety", "Mix safety", "Safety"],
    ["tab=truck-cards", "truck-cards", "Truck cards", "Cards"],
    // Links saved before the treatment screens had their own tabs.
    ["tab=protocols", "mixing", "Mixing", "Calculator"],
    ["tab=protocols&protocolTab=mixing", "mixing", "Mixing", "Calculator"],
    ["tab=protocols&protocolTab=mix-safety", "mix-safety", "Mix safety", "Safety"],
    ["tab=protocols&protocolTab=truck-cards", "truck-cards", "Truck cards", "Cards"],
    ...["overview", "products", "bridges", "audit", "readiness", "gates", "calibration", "unknown"]
      .map((screenKey) => [`tab=protocols&protocolTab=${screenKey}`, "mixing", "Mixing", "Calculator"]),
  ])("opens ?%s on the %s screen and reports that screen as viewed", async (query, key, screenName, label) => {
    trackAdminPageView.mockClear();
    renderServices(`/admin/service-library?${query}`);

    expect(await screen.findByText(`${screenName} screen`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mixing" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-current", "page");
    expect(trackAdminPageView.mock.calls.map(([view]) => view.search)).toEqual([`?tab=${key}`]);
  });

  it.each(["", "?tab=catalog", "?tab=constructor"])("opens the catalog for %j", (query) => {
    renderServices(`/admin/service-library${query}`);

    expect(screen.getByRole("button", { name: "Catalog" })).toHaveAttribute("aria-current", "page");
  });

  it("shows every area as a tab that menu search also finds, and switches without dropping unrelated query context", async () => {
    renderServices("/admin/service-library?source=settings&tab=protocols&protocolTab=audit");
    const tabs = ["Catalog", "Mixing", "Safety", "Cards", "Discounts"];
    for (const name of tabs) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
      const found = searchAdminWorkspacePages(getAdminWorkspaceGroups("admin"), name).map((page) => page.id);
      expect(found, `menu search for ${name}`).toContain("services");
    }

    fireEvent.click(screen.getByRole("button", { name: "Cards" }));
    expect(await screen.findByText("Truck cards screen")).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("?source=settings&tab=truck-cards");

    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    expect(screen.getByTestId("location-search").textContent).toBe("?source=settings");
  });

  it("keeps unsaved detail fields mounted during a catalog refresh", async () => {
    const service = {
      id: "fixture-service",
      name: "Fixture Pest Service",
      category: "pest_control",
      billing_type: "recurring",
      is_active: true,
    };
    let catalogRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options) => {
        if (options?.method === "PUT") {
          return Promise.resolve({ ok: true, json: async () => ({}) });
        }
        if (String(url).includes("/admin/services")) {
          catalogRequests += 1;
          if (catalogRequests > 1) return new Promise(() => {});
          return Promise.resolve({
            ok: true,
            json: async () => ({ services: [service] }),
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    renderServices();
    fireEvent.click(await screen.findByText(service.name));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Unsaved service name" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Active/ }));
    await waitFor(() => expect(catalogRequests).toBe(2));

    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(
      "Unsaved service name",
    );
  });

  it("keeps the existing service saving label", async () => {
    const service = {
      id: "fixture-service",
      name: "Fixture Pest Service",
      category: "pest_control",
      is_active: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options) => {
        if (options?.method === "PUT") return new Promise(() => {});
        return Promise.resolve({
          ok: true,
          json: async () => ({ services: [service] }),
        });
      }),
    );
    renderServices();
    fireEvent.click(await screen.findByText(service.name));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByRole("button", { name: "Saving..." }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "● Active" })).toBeInTheDocument();
  });

  it("puts Add Discount in the header on Discounts, and takes Discounts tapped beside an open discount as its Back", async () => {
    renderServices("/admin/service-library?source=settings");
    const headerAction = (name) => screen.queryByRole("button", { name });
    const link = () => screen.getByTestId("location-search").textContent;
    expect(headerAction("Add Service")).toHaveAttribute("data-header-action", "true");

    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(await screen.findByRole("searchbox", { name: "Search discounts" })).toBeInTheDocument();
    expect(headerAction("Add Discount")).toHaveAttribute("data-header-action", "true");
    expect(headerAction("Add Service")).not.toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=discounts");

    fireEvent.click(headerAction("Add Discount"));
    expect(await screen.findByText("New Discount")).toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=discounts&discount=new");
    // An open discount has Back, not a second way to add one.
    expect(headerAction("Add Discount")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(await screen.findByRole("searchbox", { name: "Search discounts" })).toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=discounts");

    fireEvent.click(screen.getByRole("button", { name: "Mixing" }));
    expect(await screen.findByText("Mixing screen")).toBeInTheDocument();
    expect(headerAction("Add Discount")).not.toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=mixing");
  });

  it("puts Add Rule in the header on Mix safety, and takes Mix safety tapped beside an open rule as its Back", async () => {
    renderServices("/admin/service-library?source=settings&tab=mix-safety");
    const headerAction = (name) => screen.queryByRole("button", { name });
    const link = () => screen.getByTestId("location-search").textContent;
    expect(await screen.findByText("Mix safety screen")).toBeInTheDocument();
    expect(headerAction("Add Rule")).toHaveAttribute("data-header-action", "true");

    fireEvent.click(headerAction("Add Rule"));
    expect(await screen.findByText("Mix safety screen, rule new")).toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=mix-safety&rule=new");
    // An open rule has Back, not a second way to add one.
    expect(headerAction("Add Rule")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Safety" }));
    expect(await screen.findByText("Mix safety screen")).toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=mix-safety");

    // Another tab takes the open rule out of the link.
    fireEvent.click(headerAction("Add Rule"));
    await screen.findByText("Mix safety screen, rule new");
    fireEvent.click(screen.getByRole("button", { name: "Cards" }));
    expect(await screen.findByText("Truck cards screen")).toBeInTheDocument();
    expect(headerAction("Add Rule")).not.toBeInTheDocument();
    expect(link()).toBe("?source=settings&tab=truck-cards");
  });

  it("holds the page while a rule saves, and shows Mix safety's answer", async () => {
    renderServices("/admin/service-library?tab=mix-safety");
    fireEvent.click(await screen.findByRole("button", { name: "Save in Mix safety" }));
    expect(screen.getByRole("button", { name: "Add Rule" })).toBeDisabled();
    expect(await screen.findByText("Rule saved")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    expect(screen.getByTestId("location-search").textContent).toBe("?tab=mix-safety");
  });

  it("holds the page on a discount while it saves, then shows the list and says it was created", async () => {
    let answer;
    vi.stubGlobal("fetch", vi.fn((url, options) => {
      if (options?.method === "POST") return new Promise((resolve) => { answer = resolve; });
      return Promise.resolve({ ok: true, json: async () => (String(url).includes("/discounts") ? [] : { services: [] }) });
    }));
    renderServices("/admin/service-library?tab=discounts&discount=new");
    fireEvent.change(await screen.findByRole("textbox", { name: "Name" }), { target: { value: "Fixture Spring" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
    expect(screen.getByTestId("location-search").textContent).toBe("?tab=discounts&discount=new");

    await act(async () => answer({ ok: true, json: async () => ({ id: 9 }) }));
    expect(await screen.findByText("Discount created")).toBeInTheDocument();
    expect(await screen.findByRole("searchbox", { name: "Search discounts" })).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("?tab=discounts");
  });
});
