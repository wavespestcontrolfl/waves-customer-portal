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
  // The phone's discount editor against a record someone else changes while it is open.
  describe("discount editor", () => {
    const opened = { name: "Fixture Discount", discount_type: "fixed_amount", amount: "89.00", is_active: true };
    const theirs = { amount: "95.00" };
    let row;
    let saves;
    const open = async () => {
      row = { id: "fixture", ...opened, updated_at: "2026-12-19T15:00:00.000Z" };
      saves = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, options) => {
          if (options?.method) {
            expect(url).toBe("/api/admin/discounts/fixture");
            const { expected_updated_at: version, ...body } = JSON.parse(options.body);
            if (version !== row.updated_at)
              return { ok: false, status: 409, json: async () => ({ error: "It changed since you opened it.", code: "record_changed" }) };
            saves.push(body);
            return { ok: true, json: async () => row };
          }
          return { ok: true, json: async () => [row] };
        }),
      );
      render(<MobileServiceLibrary />);
      fireEvent.click(await screen.findByRole("button", { name: /Fixture Discount/ }));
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
      await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Amount" })).toHaveValue(95));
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
      await waitFor(() => expect(screen.getByRole("spinbutton", { name: "Amount" })).toHaveValue(95));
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
      // Switched off elsewhere, it stays on the list, marked off.
      expect(screen.getByRole("button", { name: /Elsewhere/ })).toHaveTextContent("Off");
    });

    it("closes without a request when nothing was changed", async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
      expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
    });
  });

  // A discount that is off was missing from the phone's list and search, so it could not be switched back on.
  it("lists a discount that is off after those that are on, finds it, and switches it back on", async () => {
    const off = { id: "off", name: "Fixture Off Discount", discount_type: "percentage", amount: "5.00", is_active: false, updated_at: "2026-12-19T15:00:00.000Z" };
    const on = { id: "on", name: "Fixture On Discount", discount_type: "percentage", amount: "10.00", is_active: true, updated_at: "2026-12-19T15:00:00.000Z" };
    const saves = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options) => {
        if (!options?.method) return { ok: true, json: async () => [off, on] };
        saves.push([String(url), JSON.parse(options.body)]);
        return { ok: true, json: async () => ({ ...off, is_active: true }) };
      }),
    );
    render(<MobileServiceLibrary />);
    const row = await screen.findByRole("button", { name: /Fixture Off Discount/ });
    expect(row).toHaveTextContent("Off");
    expect(screen.getAllByRole("button", { name: /Fixture/ }).map((button) => button.textContent)).toEqual([
      expect.stringContaining("Fixture On Discount"),
      expect.stringContaining("Fixture Off Discount"),
    ]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Fixture Off Discount" } });
    expect(screen.getAllByRole("button", { name: /Fixture/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Fixture Off Discount/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saves).toEqual([["/api/admin/discounts/off", { is_active: true, expected_updated_at: off.updated_at }]]),
    );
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
    render(<MobileServiceLibrary />);
    fireEvent.click(await screen.findByRole("button", { name: /Fixture Discount/ }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Amount" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Amount is required");
    expect(bodies).toEqual([{ amount: null }]);
  });

  it("reads only discounts, and Back asks the page for the catalog", async () => {
    const onBackToCatalog = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => [] })));
    render(<MobileServiceLibrary onBackToCatalog={onBackToCatalog} />);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBackToCatalog).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["/api/admin/discounts"]);
  });

  it("shows the existing saving label in the discount editor, and cannot be closed meanwhile", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, options) => {
        if (options?.method === "POST") return new Promise(() => {});
        return Promise.resolve({ ok: true, json: async () => [] });
      }),
    );
    render(<MobileServiceLibrary />);

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Pending fixture" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(
      await screen.findByRole("button", { name: "Saving…" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("lets nothing else on the discount screen be tapped while a save runs", async () => {
    const rows = ["First fixture", "Second fixture"].map((name, index) => (
      { id: `fixture-${index}`, name, is_active: true, updated_at: "2026-12-19T15:00:00.000Z", discount_type: "fixed_amount", amount: "50.00" }
    ));
    let answerSave;
    vi.stubGlobal("fetch", vi.fn((_url, options) => {
      if (options?.method === "PUT") {
        return new Promise((resolve) => {
          answerSave = () => resolve({ ok: true, json: async () => ({}) });
        });
      }
      return Promise.resolve({ ok: true, json: async () => rows });
    }));
    const header = vi.fn();
    render(<MobileServiceLibrary onSecondaryNav={header} />);
    fireEvent.click(await screen.findByRole("button", { name: /First fixture/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    for (const name of [/Second fixture/, "Back"]) expect(screen.getByRole("button", { name })).toBeDisabled();
    const headerAdd = () => header.mock.calls.at(-1)[0].actions[0];
    expect(headerAdd().disabled).toBe(true);
    await act(async () => answerSave());
    await waitFor(() => expect(screen.getByRole("button", { name: /Second fixture/ })).toBeEnabled());
    expect(headerAdd().disabled).toBe(false);
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
  });

  it("hands Add Discount to the shared header, closes an expanded row on create, and clears the header on leaving", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [{ id: "fixture-discount", name: "Fixture Discount", amount: 5 }],
      })),
    );
    const onSecondaryNav = vi.fn();
    const view = render(<MobileServiceLibrary onSecondaryNav={onSecondaryNav} />);
    const discount = await screen.findByRole("button", { name: /Fixture Discount/ });
    const registration = onSecondaryNav.mock.calls.at(-1)[0];
    expect(registration?.actions).toHaveLength(1);
    expect(registration.actions[0]).toMatchObject({ key: "add-discount", label: "Add Discount" });
    expect(registration.actions[0].icon).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
    fireEvent.click(discount);
    expect(discount).toHaveAttribute("aria-expanded", "true");
    act(() => registration.actions[0].onClick());
    expect(discount).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("New Discount")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("New Discount")).not.toBeInTheDocument();

    view.unmount();
    expect(onSecondaryNav).toHaveBeenLastCalledWith(null);
  });
});
