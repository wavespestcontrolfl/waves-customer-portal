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
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscountsSection } from "./DiscountsTabs";
import useOpenService, { NEW } from "./service-library/useOpenService";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// The page's part: the open discount lives in the link, and a save locks the screen and Add Discount.
function Screen({ onNotice }) {
  const opened = useOpenService("discount");
  const [saving, setSaving] = React.useState(false);
  return (
    <>
      <button type="button" disabled={saving} onClick={() => opened.open(NEW)}>
        Add Discount
      </button>
      <DiscountsSection opened={opened} saving={saving} setSaving={setSaving} onNotice={onNotice} />
      <div data-testid="link">{useLocation().search}</div>
    </>
  );
}
const renderScreen = (entry = "/admin/service-library?tab=discounts", onNotice = vi.fn()) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Screen onNotice={onNotice} />
    </MemoryRouter>,
  );

// A discount opens from its row in the list. The row starts with its name.
const openRow = async (name) => fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));

// A server that refuses a save made on an older copy than its own. `theySave` is someone else's save.
function stubSharedDiscount(opened) {
  let row = { ...opened, updated_at: "2026-12-19T15:00:00.000Z" };
  const saves = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, options) => {
      if (!options?.method) return { ok: true, json: async () => [row] };
      const { expected_updated_at: version, ...body } = JSON.parse(options.body);
      if (version !== row.updated_at)
        return { ok: false, status: 409, json: async () => ({ error: "This discount changed since you opened it.", code: "record_changed" }) };
      saves.push(body);
      return { ok: true, json: async () => row };
    }),
  );
  const theySave = (patch) => {
    row = { ...row, ...patch, updated_at: "2026-12-19T15:05:00.000Z" };
  };
  return { saves, theySave };
}

describe("DiscountsSection", () => {
  it("keeps the complete create payload while using the shared form controls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => ({
        ok: true,
        json: async () => (options?.method === "POST" ? { id: 44 } : []),
      })),
    );

    renderScreen();
    expect(await screen.findByRole("status")).toHaveTextContent("No discounts found");
    fireEvent.click(screen.getByRole("button", { name: "Add Discount" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Key" }), {
      target: { value: "summer-25" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Summer 25" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Military" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(
        fetch.mock.calls.some(([, options]) => options?.method === "POST"),
      ).toBe(true),
    );
    const [url, options] = fetch.mock.calls.find(
      ([, request]) => request?.method === "POST",
    );
    expect(url).toBe("/api/admin/discounts");
    const sent = JSON.parse(options.body);
    expect(sent).toMatchObject({
      discount_key: "summer-25",
      name: "Summer 25",
      discount_type: "percentage",
      amount: 0,
      applies_to: "all",
      requires_military: true,
      is_stackable: true,
      is_active: true,
      show_in_estimates: true,
      show_in_invoices: true,
    });
    // Nothing reads these three, so the form neither shows nor sends them.
    for (const key of ["show_in_scheduling", "color", "icon"]) expect(sent).not.toHaveProperty(key);
  });

  // Preview could only answer "No applicable discounts": it counted auto-apply and assigned
  // discounts, and Waves has neither. The form has no boxes for fields nothing reads.
  it("has no Preview, and no Color, Icon or Show in Scheduling boxes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => [] })));
    renderScreen();
    expect((await screen.findAllByRole("tab")).map((tab) => tab.textContent)).toEqual(["List", "Stats"]);
    fireEvent.click(screen.getByRole("button", { name: "Add Discount" }));
    // The form takes the list's place, its tabs included.
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Color")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Icon (emoji)")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Show in Scheduling" })).not.toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/calculate"))).toBe(false);
  });

  it("shows a statistics failure and retries to genuine zero results", async () => {
    let attempts = 0;
    let resolveRetry;
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        if (String(url).endsWith("/admin/discounts/stats")) {
          attempts += 1;
          if (attempts === 1)
            return Promise.resolve({ ok: false, status: 503 });
          return new Promise((resolve) => {
            resolveRetry = resolve;
          });
        }
        return Promise.resolve({ ok: true, json: async () => [] });
      }),
    );
    renderScreen();
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load discount statistics.",
    );
    expect(screen.queryByText(/we gave away|No discounts given/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("Loading discount statistics…"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();
    resolveRetry({
      ok: true,
      json: async () => ({ totalApplied: 0, totalGiven: 0, discounts: [] }),
    });
    expect(await screen.findByText("No discounts given yet")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  it("ignores an older statistics response after leaving and reopening the tab", async () => {
    const pending = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) =>
        String(url).endsWith("/admin/discounts/stats")
          ? new Promise((resolve) => pending.push(resolve))
          : Promise.resolve({ ok: true, json: async () => [] }),
      ),
    );
    renderScreen();
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    await act(async () =>
      pending[1]({
        ok: true,
        json: async () => ({ totalApplied: 2, totalGiven: 20, discounts: [] }),
      }),
    );
    expect(await screen.findByText("We gave away $20 in discounts")).toBeInTheDocument();
    await act(async () =>
      pending[0]({
        ok: true,
        json: async () => ({ totalApplied: 1, totalGiven: 10, discounts: [] }),
      }),
    );
    expect(screen.queryByText("We gave away $10 in discounts")).not.toBeInTheDocument();
    expect(screen.getByText("We gave away $20 in discounts")).toBeInTheDocument();
  });

  it("says when the discounts did not load, and reads them again on Try again", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValue({ ok: true, json: async () => [] }),
    );

    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent("Discounts unavailable: down");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("status")).toHaveTextContent("No discounts found");
  });

  // The list was a table that faded a discount that is off, its working buttons too, and had no search.
  it("lists the discounts that are on first, says which one is off, and finds it by name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          { id: 1, name: "Fixture Off", discount_type: "fixed_amount", amount: "5.00", is_active: false, times_applied: 2, total_discount_given: "10.00" },
          { id: 2, name: "Fixture On", discount_type: "percentage", amount: "15.00", is_active: true, requires_military: true },
        ],
      })),
    );
    renderScreen();
    const rows = await screen.findAllByRole("button", { name: /^Fixture/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      "Fixture On15% · Military · Used 0 · $0.00 given",
      "Fixture OffOff · −$5.00 · Used 2 · $10.00 given",
    ]);
    expect(rows[1].closest(".opacity-50")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search discounts" }), { target: { value: "fixture off" } });
    expect(screen.getAllByRole("button", { name: /^Fixture/ })).toHaveLength(1);
    await openRow("Fixture Off");
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Fixture Off");
    expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked();
  });

  it("opens the discount a link names, and the list for a link to one it does not have", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true }] })));
    renderScreen("/admin/service-library?tab=discounts&discount=7");
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Summer");
    cleanup();
    renderScreen("/admin/service-library?tab=discounts&discount=99");
    expect(await screen.findByRole("button", { name: /^Summer/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("link").textContent).toBe("?tab=discounts"));
  });

  it("keeps a discount's link when the list did not load, and opens the discount on Try again", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValue({ ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true }] }),
    );
    renderScreen("/admin/service-library?tab=discounts&discount=7");
    expect(await screen.findByRole("alert")).toHaveTextContent("Discounts unavailable: down");
    expect(screen.getByTestId("link").textContent).toBe("?tab=discounts&discount=7");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Summer");
  });

  it("asks before an edited discount is left, stays on No, and asks nothing after a save", async () => {
    const { saves } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true });
    vi.stubGlobal("confirm", vi.fn(() => false));
    renderScreen();
    await openRow("Summer");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /^Summer/ })).toBeInTheDocument();

    await openRow("Summer");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Summer Sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Summer Sale");
    expect(screen.getByTestId("link").textContent).toBe("?tab=discounts&discount=7");

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ name: "Summer Sale" }]));
    expect(await screen.findByRole("button", { name: /^Summer/ })).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("comes back from a discount to its own row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          { id: 1, name: "Fixture Autumn", discount_type: "percentage", amount: "5.00", is_active: true },
          { id: 2, name: "Fixture Winter", discount_type: "percentage", amount: "9.00", is_active: true },
        ],
      })),
    );
    renderScreen();
    await openRow("Fixture Winter");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: /^Fixture Winter/ })).toHaveFocus();
  });

  describe("when the server refuses", () => {
    const summer = { id: 7, discount_key: "summer", name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true };
    const writes = () => fetch.mock.calls.filter(([, options]) => options?.method);
    function stubRefusal(error) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, options) =>
          options?.method
            ? { ok: false, status: 400, json: async () => ({ error }) }
            : { ok: true, json: async () => [summer] },
        ),
      );
    }

    it("shows why a save failed and keeps the edits open", async () => {
      stubRefusal("Percentage discounts cannot exceed 100");
      renderScreen();
      await openRow("Summer");
      const amount = screen.getByRole("spinbutton", { name: "Amount (%)" });
      fireEvent.change(amount, { target: { value: "120" } });
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Percentage discounts cannot exceed 100");
      expect(amount).toHaveValue(120);
      expect(JSON.parse(writes()[0][1].body)).toEqual({ amount: "120" });
    });

    it("says when a discount could not be switched off", async () => {
      stubRefusal("Discount is locked");
      renderScreen();
      await openRow("Summer");
      fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Discount is locked");
      expect(screen.getByRole("checkbox", { name: "Active" })).not.toBeChecked();
      expect(JSON.parse(writes()[0][1].body)).toEqual({ is_active: false });
    });
  });

  it("never saves a dollar amount onto a discount someone else made a percentage", async () => {
    const { saves, theySave } = stubSharedDiscount({ id: 7, discount_key: "summer", name: "Summer", discount_type: "fixed_amount", amount: "10.00", is_active: true });
    renderScreen();
    await openRow("Summer");
    theySave({ discount_type: "percentage" });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Amount ($)" }), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    // The typed 50 cannot be sent again: loading the latest is the only way on.
    expect(await screen.findByRole("alert")).toHaveTextContent("This discount changed since you opened it.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    const amount = await screen.findByRole("spinbutton", { name: "Amount (%)" });
    expect(amount).toHaveValue(10);
    expect(screen.getByRole("button", { name: "Update" })).toBeDisabled();
    expect(saves).toEqual([]);

    fireEvent.change(amount, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ amount: "5" }]));
  });

  it("shows a cleared priority as a blank, so 100 can be saved again", async () => {
    const { saves } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true, priority: null });
    renderScreen();
    await openRow("Summer");
    const priority = screen.getByRole("spinbutton", { name: "Priority (lower = first)" });
    expect(priority).toHaveValue(null);
    fireEvent.change(priority, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ priority: "100" }]));
  });

  it("shows a blank 'Show in Estimates' as on, as the estimator reads it, and can switch it off", async () => {
    const { saves } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true, show_in_estimates: null });
    renderScreen();
    await openRow("Summer");
    const shown = screen.getByRole("checkbox", { name: "Show in Estimates" });
    expect(shown).toBeChecked();
    fireEvent.click(shown);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ show_in_estimates: false }]));
  });

  it("does not switch on a discount whose terms someone else changed, and shows the new terms", async () => {
    const { saves, theySave } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: false });
    renderScreen();
    await openRow("Summer");
    theySave({ amount: "80.00" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This discount changed since you opened it.");
    expect(saves).toEqual([]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    expect(await screen.findByRole("spinbutton", { name: "Amount (%)" })).toHaveValue(80);
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ is_active: true }]));
  });

  describe("while the latest values are being read", () => {
    const discount = (id, name) => ({ id, name, discount_key: name.toLowerCase(), discount_type: "percentage", amount: "8.00", is_active: true, updated_at: "2026-12-19T15:00:00.000Z" });
    let answerList;
    async function refuseThenReload() {
      let held = false;
      vi.stubGlobal(
        "fetch",
        vi.fn((_url, options) => {
          if (options?.method)
            return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: "It changed.", code: "record_changed" }) });
          const list = { ok: true, json: async () => [discount(7, "Summer"), discount(8, "Winter")] };
          return held ? new Promise((resolve) => { answerList = (reply = list) => act(async () => resolve(reply)); }) : Promise.resolve(list);
        }),
      );
      renderScreen();
      await openRow("Summer");
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Summer sale" } });
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      const loadLatest = await screen.findByRole("button", { name: "Load the latest" });
      await waitFor(() => expect(loadLatest).toBeEnabled());
      held = true;
      fireEvent.click(loadLatest);
    }

    it("does not bring back a form that was closed", async () => {
      await refuseThenReload();
      expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
      vi.stubGlobal("confirm", vi.fn(() => true));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await answerList();
      expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
      expect(screen.queryByText("Latest values loaded")).not.toBeInTheDocument();
    });

    it.each([
      ["could not be read", { ok: false, status: 503, json: async () => ({ error: "Down" }) }],
      ["came without this discount", { ok: true, json: async () => [] }],
    ])("keeps the form and says so when they %s", async (_case, reply) => {
      await refuseThenReload();
      await answerList(reply);
      expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Summer sale");
      expect(screen.getByRole("alert")).toHaveTextContent("the latest values did not load");
      expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled();
    });
  });

  it("lets a promo code that is already taken be corrected and saved again", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) =>
        options?.method
          ? { ok: false, status: 409, json: async () => ({ error: "Discount key or promo code already exists" }) }
          : { ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: 8, is_active: true }] },
      ),
    );
    renderScreen();
    await openRow("Summer");
    fireEvent.change(screen.getByRole("textbox", { name: "Code" }), { target: { value: "TAKEN" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("promo code already exists");
    await waitFor(() => expect(screen.getByRole("button", { name: "Update" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Load the latest" })).not.toBeInTheDocument();
  });

  it("creates one discount on a double tap, and locks the form until the server has answered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, options) =>
        options?.method ? new Promise(() => {}) : Promise.resolve({ ok: true, json: async () => [] }),
      ),
    );
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: "Add Discount" }));
    // A new discount with nothing typed has nothing to create.
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Fixture Spring" } });
    const create = screen.getByRole("button", { name: "Create" });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
    for (const name of ["Back", "Cancel"]) expect(screen.getByRole("button", { name })).toBeDisabled();
  });

  it.each([["button", "Cancel"], ["button", "Back"]])("leaves a refusal behind with its form (%s %s)", async (role, name) => {
    const { theySave } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true });
    renderScreen();
    await openRow("Summer");
    theySave({ amount: "9.00" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Summer Sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent("This discount changed since you opened it.");

    // The typed name is not saved, so leaving asks first.
    vi.stubGlobal("confirm", vi.fn(() => true));
    fireEvent.click(screen.getByRole(role, { name }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: /^Summer/ })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps an error on screen, and a save that goes through closes the form and says so", async () => {
    vi.useFakeTimers();
    const onNotice = vi.fn();
    let refuse = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => {
        if (!options?.method) return { ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: 8, is_active: true }] };
        if (refuse) throw new Error("down");
        return { ok: true, json: async () => ({}) };
      }),
    );
    await act(async () => renderScreen(undefined, onNotice));
    fireEvent.click(screen.getByRole("button", { name: /^Summer/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Active" }));
    const update = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Update" })));
    await update();
    act(() => vi.advanceTimersByTime(10000));
    expect(screen.getByRole("alert")).toHaveTextContent("Error: down");

    refuse = false;
    await update();
    expect(onNotice).toHaveBeenCalledWith("Discount updated");
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
