// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MobileServiceLibrary from "./MobileServiceLibrary";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MobileServiceLibrary", () => {
  it.each([false, true])(
    "saves only intentionally changed durations (edited: %s)",
    async (editDuration) => {
      const service = {
        id: "fixture-service",
        name: "Fixture Pest Service",
        category: "pest_control",
        is_active: true,
        default_duration_minutes: 30,
        base_price: "89.00",
        pricing_type: "variable",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: true,
          json: async () => ({ services: [service] }),
        })),
      );
      render(<MobileServiceLibrary initialView="services" />);
      fireEvent.click(
        await screen.findByRole("button", { name: /Fixture Pest Service/ }),
      );
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
        target: { value: "Renamed Service" },
      });
      if (editDuration)
        fireEvent.change(
          screen.getByRole("spinbutton", { name: "Duration (min)" }),
          { target: { value: "40" } },
        );
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(
          fetch.mock.calls.some(([, options]) => options?.method === "PUT"),
        ).toBe(true),
      );
      const [url, options] = fetch.mock.calls.find(
        ([, options]) => options?.method === "PUT",
      );
      expect(url).toBe("/api/admin/services/fixture-service");
      const payload = JSON.parse(options.body);
      expect(payload).toMatchObject({
        name: "Renamed Service",
        base_price: "89.00",
      });
      if (editDuration) expect(payload.default_duration_minutes).toBe(40);
      else expect(payload).not.toHaveProperty("default_duration_minutes");
    },
  );

  it("opens directly on the active searchable catalog with secondary aria-pressed status filters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ services: [] }),
      })),
    );
    render(<MobileServiceLibrary />);

    expect(
      screen.getByRole("searchbox", { name: "Search All Services" }),
    ).toBeInTheDocument();
    const activeBtn = screen.getByRole("button", { name: "Active" });
    const inactiveBtn = screen.getByRole("button", { name: "Inactive" });
    expect(activeBtn).toHaveAttribute("aria-pressed", "true");
    expect(activeBtn.className).not.toContain("ui-btn-primary");
    expect(inactiveBtn).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(inactiveBtn);
    expect(inactiveBtn).toHaveAttribute("aria-pressed", "true");
    expect(activeBtn).toHaveAttribute("aria-pressed", "false");
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(([url]) => String(url).includes("is_active=false")),
      ).toBe(true),
    );
  });

  it("navigates back from Categories and Discounts to the catalog", async () => {
    const onBackToCatalog = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => ({
        ok: true,
        json: async () => (String(url).includes("/admin/services") ? { services: [] } : []),
      })),
    );
    render(<MobileServiceLibrary />);

    fireEvent.click(screen.getByRole("button", { name: "Categories" }));
    expect(
      await screen.findByRole("heading", { name: "Categories" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(
      await screen.findByRole("searchbox", { name: "Search All Services" }),
    ).toBeInTheDocument();
    cleanup();

    render(
      <MobileServiceLibrary
        initialView="discounts"
        onBackToCatalog={onBackToCatalog}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBackToCatalog).toHaveBeenCalledTimes(1);
  });

  it("does not expose custom category creation for the fixed taxonomy", async () => {
    const service = {
      id: "fixture-service",
      name: "Fixture Pest Service",
      category: "pest_control",
      is_active: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ services: [service] }),
      })),
    );
    render(<MobileServiceLibrary />);

    fireEvent.click(screen.getByRole("button", { name: /Categories/i }));

    expect(
      await screen.findByRole("heading", { name: "Categories" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("searchbox", { name: "Search Categories" }),
    ).toHaveAttribute("placeholder", "Search Categories");
    expect(screen.queryByText("Search Categories")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole("button", { name: /Pest Control/i }),
    );
    expect(screen.getByText("Catalog").parentElement).toHaveTextContent(
      "Categories are set per service. Edit a service from Catalog to move it.",
    );
  });

  it("distinguishes category read failures from empty results and retries", async () => {
    let resolveRetry;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          json: async () => ({}),
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveRetry = resolve;
            }),
        ),
    );
    render(<MobileServiceLibrary initialView="categories" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load categories.",
    );
    expect(screen.queryByText("No categories")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    resolveRetry({ ok: true, json: async () => ({ services: [] }) });
    expect(await screen.findByText("No categories")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      fetch.mock.calls.every(
        ([, options]) => !options.method || options.method === "GET",
      ),
    ).toBe(true);
  });

  it.each([
    ["discounts", "Add"],
    ["services", "Add Service"],
  ])("shows the existing saving label in the %s editor", async (view, openName) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options) => {
        if (options?.method === "POST") return new Promise(() => {});
        const data = String(url).includes("/admin/services")
          ? { services: [] }
          : [];
        return Promise.resolve({ ok: true, json: async () => data });
      }),
    );
    render(<MobileServiceLibrary initialView={view} />);

    fireEvent.click(screen.getByRole("button", { name: openName }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Pending fixture" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(
      await screen.findByRole("button", { name: "Saving…" }),
    ).toBeDisabled();
  });

  it("hands Add Service to the shared header on catalog subview, closes expanded rows, and clears on subview changes", async () => {
    const service = {
      id: "fixture-service",
      name: "Fixture Pest Service",
      category: "pest_control",
      is_active: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ services: [service] }),
      })),
    );
    const onSecondaryNav = vi.fn();
    const view = render(
      <MobileServiceLibrary initialView="services" onSecondaryNav={onSecondaryNav} />,
    );

    const rowToggle = await screen.findByRole("button", { name: /Fixture Pest Service/ });
    expect(screen.queryByRole("button", { name: "Add Service" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Categories" })).toBeInTheDocument();

    const lastRegistration = onSecondaryNav.mock.calls.at(-1)[0];
    expect(lastRegistration?.actions).toHaveLength(1);
    expect(lastRegistration.actions[0].label).toBe("Add Service");
    expect(lastRegistration.actions[0].icon).toBeTruthy();

    fireEvent.click(rowToggle);
    expect(rowToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(rowToggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(rowToggle);
    expect(rowToggle).toHaveAttribute("aria-expanded", "true");
    // Triggering the shared header action opens the create form and closes the expanded row.
    const { act } = await import("@testing-library/react");
    act(() => {
      lastRegistration.actions[0].onClick();
    });
    expect(rowToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();

    // Switching to Categories clears the header action; Back restores it.
    fireEvent.click(screen.getByRole("button", { name: "Categories" }));
    expect(await screen.findByRole("heading", { name: "Categories" })).toBeInTheDocument();
    expect(onSecondaryNav.mock.calls.at(-1)[0]).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("searchbox", { name: "Search All Services" });
    expect(onSecondaryNav.mock.calls.at(-1)[0]?.actions?.[0]?.label).toBe("Add Service");

    // Discounts replaces the catalog action and closes the expanded row on create.
    fetch.mockResolvedValue({
      ok: true,
      json: async () => [{ id: "fixture-discount", name: "Fixture Discount", amount: 5 }],
    });
    view.rerender(
      <MobileServiceLibrary initialView="discounts" onSecondaryNav={onSecondaryNav} />,
    );
    const discount = await screen.findByRole("button", { name: /Fixture Discount/ });
    const registration = onSecondaryNav.mock.calls.at(-1)[0];
    expect(registration?.actions).toHaveLength(1);
    expect(registration.actions[0]).toMatchObject({ key: "add-discount", label: "Add Discount" });
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
    fireEvent.click(discount);
    expect(discount).toHaveAttribute("aria-expanded", "true");
    act(() => registration.actions[0].onClick());
    expect(discount).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("New Discount")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("New Discount")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("searchbox", { name: "Search All Services" });
    expect(onSecondaryNav.mock.calls.at(-1)[0]?.actions?.[0]?.label).toBe("Add Service");
  });
});
