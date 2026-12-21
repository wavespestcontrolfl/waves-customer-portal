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
        updated_at: "2026-12-19T15:00:00.000Z",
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
      expect(payload).toEqual({
        name: "Renamed Service",
        expected_updated_at: "2026-12-19T15:00:00.000Z",
        ...(editDuration && { default_duration_minutes: 40 }),
      });
    },
  );

  // The phone's two editors against a record someone else changes while it is open.
  describe.each([
    {
      view: "services",
      opened: { name: "Fixture Pest Service", category: "pest_control", pricing_type: "fixed", base_price: "89.00", default_duration_minutes: 30, is_active: true },
      theirs: { base_price: "95.00" },
      box: "Base price ($)",
      path: "/api/admin/services/fixture",
    },
    {
      view: "discounts",
      opened: { name: "Fixture Discount", discount_type: "fixed_amount", amount: "89.00", is_active: true },
      theirs: { amount: "95.00" },
      box: "Amount",
      path: "/api/admin/discounts/fixture",
    },
  ])("$view editor", ({ view, opened, theirs, box, path }) => {
    let row;
    let saves;
    const open = async () => {
      row = { id: "fixture", ...opened, updated_at: "2026-12-19T15:00:00.000Z" };
      saves = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, options) => {
          if (options?.method) {
            expect(url).toBe(path);
            const { expected_updated_at: version, ...body } = JSON.parse(options.body);
            if (version !== row.updated_at)
              return { ok: false, status: 409, json: async () => ({ error: "It changed since you opened it.", code: "record_changed" }) };
            saves.push(body);
            return { ok: true, json: async () => row };
          }
          const left = String(url).includes("is_active=true") && !row.is_active;
          const rows = left ? [] : [row];
          return { ok: true, json: async () => (view === "services" ? { services: rows, total: 1 } : rows) };
        }),
      );
      render(<MobileServiceLibrary initialView={view} />);
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(opened.name) }));
    };
    const rename = (name) => {
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    };

    it("never puts an old amount back over someone else's", async () => {
      await open();
      row = { ...row, ...theirs, updated_at: "2026-12-19T15:05:00.000Z" };
      rename("Renamed");
      expect(await screen.findByRole("alert")).toHaveTextContent("It changed since you opened it.");
      expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
      await waitFor(() => expect(screen.getByRole("spinbutton", { name: box })).toHaveValue(95));
      expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(opened.name);
      rename("Renamed");
      await waitFor(() => expect(saves).toEqual([{ name: "Renamed" }]));
    });

    it("keeps what was typed until the latest copy is here", async () => {
      await open();
      row = { ...row, ...theirs, updated_at: "2026-12-19T15:05:00.000Z" };
      rename("Renamed");
      const name = () => screen.getByRole("textbox", { name: "Name" });
      const loadLatest = async () => fireEvent.click(await screen.findByRole("button", { name: "Load the latest" }));
      let fail;
      fetch.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));

      await loadLatest();
      expect(name()).toHaveValue("Renamed");
      expect(name()).toBeDisabled(); // so nothing is typed that the latest copy would wipe
      await act(async () => fail(new Error("No connection")));
      expect(screen.getByRole("alert")).toHaveTextContent("The latest values did not load. Try again.");
      expect(name()).toHaveValue("Renamed");
      expect(name()).toBeEnabled();

      await loadLatest();
      await waitFor(() => expect(screen.getByRole("spinbutton", { name: box })).toHaveValue(95));
      expect(name()).toHaveValue(opened.name);
      expect(name()).toBeEnabled();
    });

    it("keeps the editor open on a latest copy that no longer fits the list", async () => {
      await open();
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Fixture" } });
      row = { ...row, name: "Elsewhere", is_active: false, updated_at: "2026-12-19T15:05:00.000Z" };
      rename("Renamed");
      fireEvent.click(await screen.findByRole("button", { name: "Load the latest" }));

      await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Elsewhere"));
      expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked();
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("button", { name: /Elsewhere/ })).not.toBeInTheDocument();
    });

    it("closes without a request when nothing was changed", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
      expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
    });
  });

  it("shows no list until the newest read is here, so no editor opens on a copy about to be replaced", async () => {
    const opened = { id: "fixture", name: "Fixture Pest Service", pricing_type: "fixed", base_price: "89.00", is_active: true, updated_at: "2026-12-19T15:00:00.000Z" };
    const replies = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => replies.push(resolve))));
    const answer = (index, service) =>
      act(async () => replies[index]({ ok: true, json: async () => ({ services: [service], total: 1 }) }));
    render(<MobileServiceLibrary initialView="services" />);
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(replies).toHaveLength(2);

    await answer(0, opened);
    expect(screen.queryByRole("button", { name: /Fixture Pest Service/ })).not.toBeInTheDocument();
    await answer(1, { ...opened, base_price: "95.00", updated_at: "2026-12-19T15:05:00.000Z" });
    fireEvent.click(screen.getByRole("button", { name: /Fixture Pest Service/ }));
    expect(screen.getByRole("spinbutton", { name: "Base price ($)" })).toHaveValue(95);
  });

  it("does not turn a cleared discount amount into zero", async () => {
    const bodies = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => {
        if (!options?.method)
          return { ok: true, json: async () => [{ id: "fixture", name: "Fixture Discount", discount_type: "percentage", amount: "15.00", is_active: true }] };
        bodies.push(JSON.parse(options.body));
        return { ok: false, status: 400, json: async () => ({ error: "Amount is required" }) };
      }),
    );
    render(<MobileServiceLibrary initialView="discounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Fixture Discount/ }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Amount" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Amount is required");
    expect(bodies).toEqual([{ amount: null }]);
  });

  it("opens directly on the active searchable catalog with secondary aria-pressed status filters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ services: [] }),
      })),
    );
    render(<MobileServiceLibrary />);

    const search = screen.getByRole("searchbox", { name: "Search All Services" });
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(search.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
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

  it("drops a category filter that none of the shown services has", async () => {
    const active = [{ id: "lawn", name: "Fixture Lawn Service", category: "lawn_care", is_active: true }];
    const inactive = [{ id: "pest", name: "Fixture Pest Service", category: "pest_control", is_active: false }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => ({
        ok: true,
        json: async () => ({ services: String(url).includes("is_active=false") ? inactive : active }),
      })),
    );
    render(<MobileServiceLibrary />);
    await screen.findByRole("button", { name: /Fixture Lawn Service/ });
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Category" }), { target: { value: "lawn_care" } });

    fireEvent.click(screen.getByRole("button", { name: "Inactive" }));
    expect(await screen.findByRole("button", { name: /Fixture Pest Service/ })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveValue("");
    expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("1");
  });

  it("clears category and archived status filters back to active without clearing search", async () => {
    const active = [
      { id: "lawn", name: "Fixture Lawn Care", category: "lawn_care", is_active: true, is_archived: false },
      { id: "pest", name: "Fixture Pest Control", category: "pest_control", is_active: true, is_archived: false },
    ];
    const archived = [
      { id: "arch", name: "Fixture Archived Lawn", category: "lawn_care", is_active: false, is_archived: true },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => ({
        ok: true,
        json: async () => ({ services: String(url).includes("is_archived=true") ? archived : active }),
      })),
    );
    render(<MobileServiceLibrary />);
    await screen.findByRole("button", { name: /Fixture Lawn Care/ });

    const search = screen.getByRole("searchbox", { name: "Search All Services" });
    fireEvent.change(search, { target: { value: "Fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Category" }), { target: { value: "lawn_care" } });
    fireEvent.click(screen.getByRole("button", { name: "Archived" }));
    expect(await screen.findByRole("button", { name: /Fixture Archived Lawn/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("2");

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("Fixture");
    expect(await screen.findByRole("button", { name: /Fixture Pest Control/ })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Active" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("navigates back from Discounts to the catalog", async () => {
    const onBackToCatalog = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => ({
        ok: true,
        json: async () => (String(url).includes("/admin/services") ? { services: [] } : []),
      })),
    );
    render(
      <MobileServiceLibrary
        initialView="discounts"
        onBackToCatalog={onBackToCatalog}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBackToCatalog).toHaveBeenCalledTimes(1);
  });

  it("filters the catalog by category in place of a separate Categories screen", async () => {
    const services = [
      { id: "pest", name: "Fixture Pest Service", category: "pest_control", is_active: true },
      { id: "lawn", name: "Fixture Lawn Service", category: "lawn_care", is_active: true },
      { id: "none", name: "Fixture Loose Service", category: null, is_active: true },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ services }) })),
    );
    render(<MobileServiceLibrary initialView="categories" />);

    const pestRow = await screen.findByRole("button", { name: /Fixture Pest Service/ });
    expect(pestRow).toHaveTextContent("Pest Control");
    expect(screen.queryByRole("button", { name: "Categories" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const filter = screen.getByRole("combobox", { name: "Category" });
    expect([...filter.options].map((option) => option.textContent)).toEqual([
      "All Categories (3)",
      "Pest Control (1)",
      "Lawn Care (1)",
      "Other (1)",
    ]);

    fireEvent.change(filter, { target: { value: "lawn_care" } });
    expect(screen.getByRole("button", { name: /Fixture Lawn Service/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Fixture Pest Service/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Fixture Loose Service/ })).not.toBeInTheDocument();

    fireEvent.change(filter, { target: { value: "" } });
    expect(screen.getByRole("button", { name: /Fixture Pest Service/ })).toBeInTheDocument();
  });

  it.each([
    ["discounts", "Add"],
    ["services", "Add Service"],
  ])("shows the existing saving label in the %s editor, and cannot be closed meanwhile", async (view, openName) => {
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
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it.each([
    ["discounts", { discount_type: "fixed_amount", amount: "50.00" }, ["Back"]],
    ["services", { pricing_type: "variable" }, ["Filters", "Archived"]],
  ])("lets nothing else on the %s screen be tapped while a save runs", async (view, fields, others) => {
    const rows = ["First fixture", "Second fixture"].map((name, index) => (
      { id: `fixture-${index}`, name, is_active: true, updated_at: "2026-12-19T15:00:00.000Z", ...fields }
    ));
    let answerSave;
    vi.stubGlobal("fetch", vi.fn((_url, options) => {
      if (options?.method === "PUT") {
        return new Promise((resolve) => {
          answerSave = () => resolve({ ok: true, json: async () => ({}) });
        });
      }
      return Promise.resolve({ ok: true, json: async () => (view === "services" ? { services: rows, total: 2 } : rows) });
    }));
    const header = vi.fn();
    render(<MobileServiceLibrary initialView={view} onSecondaryNav={header} />);
    fireEvent.click(await screen.findByRole("button", { name: /First fixture/ }));
    if (view === "services") fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    for (const name of [/Second fixture/, ...others]) expect(screen.getByRole("button", { name })).toBeDisabled();
    const headerAdd = () => header.mock.calls.at(-1)[0].actions[0];
    expect(headerAdd().disabled).toBe(true);
    await act(async () => answerSave());
    await waitFor(() => expect(screen.getByRole("button", { name: /Second fixture/ })).toBeEnabled());
    expect(headerAdd().disabled).toBe(false);
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
  });

  it("opens a service without a duration as a blank, and sends nothing until something is edited", async () => {
    const service = { id: "fixture", name: "Fixture Foam Service", default_duration_minutes: null, pricing_type: "variable", is_active: true, updated_at: "2026-12-19T15:00:00.000Z" };
    const saves = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, options) => {
      if (options?.method === "PUT") saves.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ services: [service], total: 1 }) };
    }));
    render(<MobileServiceLibrary initialView="services" />);
    const row = await screen.findByRole("button", { name: /Fixture Foam Service/ });
    fireEvent.click(row);
    expect(screen.getByRole("spinbutton", { name: "Duration (min)" })).toHaveValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(saves).toEqual([]);

    fireEvent.click(row);
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves).toEqual([{ name: "Renamed", expected_updated_at: service.updated_at }]));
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
    act(() => {
      lastRegistration.actions[0].onClick();
    });
    expect(rowToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();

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
