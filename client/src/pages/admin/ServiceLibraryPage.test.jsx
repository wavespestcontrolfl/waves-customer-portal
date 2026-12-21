// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockIsMobile = false;

vi.mock("../../hooks/useIsMobile", () => ({
  default: () => mockIsMobile,
}));

vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({ sections, activeKey, onSectionChange, ariaLabel, action, actions }) => {
    const resolvedActions = actions?.length ? actions : [action].filter(Boolean);
    return (
      <div>
        {resolvedActions.map((item) => (
          <button
            key={item.key || item.label}
            type="button"
            data-header-action="true"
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
      </div>
    );
  },
}));

vi.mock("../../components/admin/MobileServiceLibrary", () => ({
  default: ({ initialView, onBackToCatalog, onSecondaryNav }) => {
    React.useEffect(() => {
      if (!onSecondaryNav) return undefined;
      const discount = initialView === "discounts";
      onSecondaryNav({
        actions: [{
          key: discount ? "add-discount" : "add-service",
          label: discount ? "Add Discount" : "Add Service",
          onClick: () => {},
        }],
      });
      return () => onSecondaryNav(null);
    }, [initialView, onSecondaryNav]);
    return (
      <div data-testid="mobile-service-library" data-initial-view={initialView}>
        Mobile services workspace ({initialView})
        {onBackToCatalog && (
          <button type="button" onClick={onBackToCatalog}>
            Back to catalog
          </button>
        )}
      </div>
    );
  },
}));

vi.mock("./ProtocolReferenceTabV2", () => ({ default: () => <div>Mixing screen</div> }));
vi.mock("./MixSafetySection", () => ({ default: () => <div>Mix safety screen</div> }));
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

function renderServices(entry = "/admin/service-library") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/admin/service-library"
          element={(
            <>
              <ServiceLibraryPage />
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ServiceLibraryPage hub", () => {
  beforeEach(() => {
    mockIsMobile = false;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ services: [] }),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("saves only intentionally changed durations (edited: %s)", async (editDuration) => {
    const service = { id: "fixture-service", name: "Fixture Pest Service", category: "pest_control",
      is_active: true, default_duration_minutes: 30, min_duration_minutes: 30, max_duration_minutes: 40 };
    fetch.mockResolvedValue({ ok: true, json: async () => ({ services: [service] }) });
    renderServices();
    fireEvent.click(await screen.findByText(service.name));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed Service" } });
    if (editDuration) fireEvent.change(screen.getByRole("spinbutton", { name: "Duration (min)" }), { target: { value: "40" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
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

  it.each([
    ["tab=mixing", "mixing", "Mixing"],
    ["tab=mix-safety", "mix-safety", "Mix safety"],
    ["tab=truck-cards", "truck-cards", "Truck cards"],
    // Links saved before the treatment screens had their own tabs.
    ["tab=protocols", "mixing", "Mixing"],
    ["tab=protocols&protocolTab=mixing", "mixing", "Mixing"],
    ["tab=protocols&protocolTab=mix-safety", "mix-safety", "Mix safety"],
    ["tab=protocols&protocolTab=truck-cards", "truck-cards", "Truck cards"],
    ...["overview", "products", "bridges", "audit", "readiness", "gates", "calibration", "unknown"]
      .map((screenKey) => [`tab=protocols&protocolTab=${screenKey}`, "mixing", "Mixing"]),
  ])("opens ?%s on the %s screen and reports that screen as viewed", async (query, key, label) => {
    trackAdminPageView.mockClear();
    renderServices(`/admin/service-library?${query}`);

    expect(await screen.findByText(`${label} screen`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-current", "page");
    expect(trackAdminPageView.mock.calls.map(([view]) => view.search)).toEqual([`?tab=${key}`]);
  });

  it.each(["", "?tab=catalog", "?tab=constructor"])("opens the catalog for %j", (query) => {
    renderServices(`/admin/service-library${query}`);

    expect(screen.getByRole("button", { name: "Catalog" })).toHaveAttribute("aria-current", "page");
  });

  it("shows every area as a tab that menu search also finds, and switches without dropping unrelated query context", async () => {
    renderServices("/admin/service-library?source=settings&tab=protocols&protocolTab=audit");
    const tabs = ["Catalog", "Mixing", "Mix safety", "Truck cards", "Discounts"];
    for (const name of tabs) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
      const found = searchAdminWorkspacePages(getAdminWorkspaceGroups("admin"), name).map((page) => page.id);
      expect(found, `menu search for ${name}`).toContain("services");
    }

    fireEvent.click(screen.getByRole("button", { name: "Truck cards" }));
    expect(await screen.findByText("Truck cards screen")).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("?source=settings&tab=truck-cards");

    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    expect(screen.getByTestId("location-search").textContent).toBe("?source=settings");
  });

  it("keeps the exact empty-detail instruction copy", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1440,
    });
    renderServices();

    expect(screen.getByText("+ Add Service").parentElement).toHaveTextContent(
      "Or click + Add Serviceto create one.",
    );
  });

  it("keeps saved views and search copy in the stacked catalog", () => {
    renderServices();

    expect(
      screen.getByRole("searchbox", { name: "Search services" }),
    ).not.toHaveAttribute("placeholder");
    expect(
      screen.getByRole("button", { name: /Recurring/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /One-Time/ }),
    ).toBeInTheDocument();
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

  it("keeps the existing catalog retry label and request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    renderServices();

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    fireEvent.click(retry);

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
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
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Renamed Service" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(
      await screen.findByRole("button", { name: "Saving..." }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "● Active" })).toBeInTheDocument();
  });

  it("shares the header and its tabs on mobile without fetching the desktop catalog", async () => {
    mockIsMobile = true;
    renderServices("/admin/service-library?source=settings");

    expect(screen.getByRole("button", { name: "Catalog" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Mixing" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discounts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Service" })).toHaveAttribute("data-header-action", "true");
    expect(screen.getByTestId("mobile-service-library")).toHaveAttribute("data-initial-view", "services");
    expect(fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(screen.getByTestId("mobile-service-library")).toHaveAttribute("data-initial-view", "discounts");
    expect(screen.getByRole("button", { name: "Add Discount" })).toHaveAttribute("data-header-action", "true");
    expect(screen.queryByRole("button", { name: "Add Service" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent("?source=settings&tab=discounts");
    });

    fireEvent.click(screen.getByRole("button", { name: "Back to catalog" }));
    expect(screen.getByTestId("mobile-service-library")).toHaveAttribute("data-initial-view", "services");
    expect(screen.getByRole("button", { name: "Add Service" })).toHaveAttribute("data-header-action", "true");
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent("?source=settings");
    });

    fireEvent.click(screen.getByRole("button", { name: "Mixing" }));
    expect(await screen.findByText("Mixing screen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Service" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    expect(screen.getByTestId("mobile-service-library")).toHaveAttribute("data-initial-view", "services");
    expect(screen.getByRole("button", { name: "Add Service" })).toHaveAttribute("data-header-action", "true");
    expect(fetch).not.toHaveBeenCalled();
  });
});
