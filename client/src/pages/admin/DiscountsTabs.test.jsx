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
import { DiscountsSection } from "./DiscountsTabs";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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

    render(<DiscountsSection />);
    const createButton = await screen.findByRole("button", {
      name: "+ New Discount",
    });
    expect(createButton).toHaveClass("ui-action");
    expect(
      (await screen.findByText("+ New Discount", { selector: "strong" })).parentElement,
    ).toHaveTextContent(
      "No discounts yet. Click + New Discount to add your first one.",
    );
    fireEvent.click(createButton);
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
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New Discount" }));
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Catalog", "Create", "Stats"]);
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
    render(<DiscountsSection />);
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load discount statistics.",
    );
    expect(screen.queryByText("Total Applications")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("Loading discount statistics…"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    resolveRetry({
      ok: true,
      json: async () => ({ totalApplied: 0, totalGiven: 0, discounts: [] }),
    });
    expect(await screen.findByText("$0.00")).toBeInTheDocument();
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
    render(<DiscountsSection />);
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    fireEvent.click(screen.getByRole("tab", { name: "Catalog" }));
    fireEvent.click(screen.getByRole("tab", { name: "Stats" }));
    await act(async () =>
      pending[1]({
        ok: true,
        json: async () => ({ totalApplied: 2, totalGiven: 20, discounts: [] }),
      }),
    );
    expect(await screen.findByText("$20.00")).toBeInTheDocument();
    await act(async () =>
      pending[0]({
        ok: true,
        json: async () => ({ totalApplied: 1, totalGiven: 10, discounts: [] }),
      }),
    );
    expect(screen.queryByText("$10.00")).not.toBeInTheDocument();
    expect(screen.getByText("$20.00")).toBeInTheDocument();
  });

  it("keeps the existing catalog retry label and request", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValue({ ok: true, json: async () => [] }),
    );

    render(<DiscountsSection />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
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
      render(<DiscountsSection />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      const amount = screen.getByRole("spinbutton", { name: "Amount (%)" });
      fireEvent.change(amount, { target: { value: "120" } });
      fireEvent.click(screen.getByRole("button", { name: "Update" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Percentage discounts cannot exceed 100");
      expect(amount).toHaveValue(120);
      expect(JSON.parse(writes()[0][1].body)).toEqual({ amount: "120" });
    });

    it("says when a discount could not be switched off", async () => {
      stubRefusal("Discount is locked");
      render(<DiscountsSection />);
      fireEvent.click(await screen.findByRole("button", { name: "On" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Discount is locked");
      expect(screen.getByRole("button", { name: "On" })).toBeEnabled();
    });
  });

  it("never saves a dollar amount onto a discount someone else made a percentage", async () => {
    const { saves, theySave } = stubSharedDiscount({ id: 7, discount_key: "summer", name: "Summer", discount_type: "fixed_amount", amount: "10.00", is_active: true });
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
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
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const priority = screen.getByRole("spinbutton", { name: "Priority (lower = first)" });
    expect(priority).toHaveValue(null);
    fireEvent.change(priority, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ priority: "100" }]));
  });

  it("shows a blank 'Show in Estimates' as on, as the estimator reads it, and can switch it off", async () => {
    const { saves } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true, show_in_estimates: null });
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const shown = screen.getByRole("checkbox", { name: "Show in Estimates" });
    expect(shown).toBeChecked();
    fireEvent.click(shown);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(saves).toEqual([{ show_in_estimates: false }]));
  });

  it("does not switch on a discount whose terms someone else changed, and shows the new terms", async () => {
    const { saves, theySave } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: false });
    render(<DiscountsSection />);
    const off = await screen.findByRole("button", { name: "Off" });
    theySave({ amount: "80.00" });
    fireEvent.click(off);
    expect(await screen.findByRole("alert")).toHaveTextContent("This discount changed since you opened it.");
    expect(await screen.findByText(/80/)).toBeInTheDocument();
    expect(saves).toEqual([]);

    await waitFor(() => expect(screen.getByRole("button", { name: "Off" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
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
      render(<DiscountsSection />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]);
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
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Code" }), { target: { value: "TAKEN" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("promo code already exists");
    await waitFor(() => expect(screen.getByRole("button", { name: "Update" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Load the latest" })).not.toBeInTheDocument();
  });

  it("opens no form while a discount is being switched", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, options) =>
        options?.method
          ? new Promise(() => {})
          : Promise.resolve({ ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: 8, is_active: true }] }),
      ),
    );
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "On" }));
    for (const name of ["+ New Discount", "Edit", "On"])
      expect(screen.getByRole("button", { name })).toBeDisabled();
  });

  it("creates one discount on a double tap, and locks the form until the server has answered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, options) =>
        options?.method ? new Promise(() => {}) : Promise.resolve({ ok: true, json: async () => [] }),
      ),
    );
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New Discount" }));
    const create = screen.getByRole("button", { name: "Create" });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
    for (const [role, name] of [["button", "Cancel"], ["tab", "Catalog"], ["tab", "Stats"]])
      expect(screen.getByRole(role, { name })).toBeDisabled();
  });

  it.each([["button", "Cancel"], ["tab", "Catalog"]])("leaves a refusal behind with its form (%s %s)", async (role, name) => {
    const { theySave } = stubSharedDiscount({ id: 7, name: "Summer", discount_type: "percentage", amount: "8.00", is_active: true });
    render(<DiscountsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    theySave({ amount: "9.00" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Summer Sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load the latest" })).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent("This discount changed since you opened it.");

    fireEvent.click(screen.getByRole(role, { name }));
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps an error on screen and clears a confirmation after three seconds", async () => {
    vi.useFakeTimers();
    let refuse = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => {
        if (!options?.method) return { ok: true, json: async () => [{ id: 7, name: "Summer", discount_type: "percentage", amount: 8, is_active: true }] };
        if (refuse) throw new Error("down");
        return { ok: true, json: async () => ({}) };
      }),
    );
    await act(async () => render(<DiscountsSection />));
    const tapOn = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "On" })));
    await tapOn();
    act(() => vi.advanceTimersByTime(10000));
    expect(screen.getByRole("alert")).toHaveTextContent("Error: down");

    refuse = false;
    await tapOn();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Summer is off")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText("Summer is off")).not.toBeInTheDocument();
  });
});
