// @vitest-environment jsdom
// What a price save may do: store what the person typed, on top of what is
// stored now, and never anything else. A save that fails says so.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingLogicPanel from "./PricingLogicPanel";

const DATA = { trip: 50, rush: 20, ladder: [{ sqft: 1000, price: 10, custom: false }, { sqft: null, price: 12, custom: true }] };
const CHANGED = "This setting changed after the screen read it. Nothing was saved.";
const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

let stored; // what the server holds
let saves; // every save sent, in order
let audit; // the server's list of edits
let answer; // (body sent) => the server's reply
let reading; // a read waits for this

beforeEach(() => {
  stored = {
    setting: DATA,
    lawn: [{ sqft_bracket: 5000, tier: "standard", monthly_price: "70.00" }, { sqft_bracket: 5000, tier: "enhanced", monthly_price: "90.00" }],
    bermuda: [{ sqft_bracket: 5000, tier: "standard", monthly_price: "64.00" }],
    rule: { service_key: "lawn_care", tier_qualifier: true, max_discount_pct: "0.15", exclude_from_pct_discount: false, flat_credit: null, flat_credit_min_tier: null, notes: "" },
  };
  saves = [];
  audit = [];
  reading = Promise.resolve();
  answer = (body) => {
    if (body.data) stored.setting = body.data;
    audit.push({ config_key: "test_fees", changed_by: "Fixture operator", changed_at: "2026-12-01T12:00:00Z" });
    return reply({ success: true, data: body.data });
  };
  vi.stubGlobal("localStorage", { getItem: (key) => (key === "waves_admin_user" ? JSON.stringify({ role: "admin" }) : "synthetic-token") });
  vi.stubGlobal("fetch", vi.fn(async (url, { method = "GET", body } = {}) => {
    const path = String(url).replace("/api/admin/pricing-config", "");
    if (method === "PUT") {
      saves.push({ path, ...JSON.parse(body) });
      return answer(JSON.parse(body));
    }
    await reading;
    if (path === "/lawn-brackets") return reply({ tracks: { st_augustine: stored.lawn, bermuda: stored.bermuda } });
    if (path === "/discount-rules") return reply({ rules: [stored.rule] });
    if (path.startsWith("/audit-log")) return reply({ logs: [...audit] });
    return reply({ configs: [{ config_key: "test_fees", name: "Test fees", category: "global", data: stored.setting }] });
  }));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const tap = (name) => fireEvent.click(screen.getByRole("button", { name }));
const openService = (label) => {
  if (screen.queryByRole("button", { name: "All prices" })) tap("All prices");
  tap(label);
};
const openFees = async () => { openService("Labor & fees"); await screen.findByText("Test fees"); };
const show = () => render(<MemoryRouter><PricingLogicPanel /></MemoryRouter>);
const open = async (service, ready) => {
  show();
  openService(service);
  await screen.findByText(ready);
  await unlocked();
};
const search = (text) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: text } });
const boxes = () => screen.getAllByTitle("Click to edit");
const unlocked = () => waitFor(() => boxes().forEach((box) => expect(box).toBeEnabled()));
const expectAllLocked = () => boxes().forEach((box) => expect(box).toBeDisabled());
const cell = (label) => within(screen.getByText(label).closest("div")).getByTitle("Click to edit");
const prices = () => within(screen.getByRole("table", { name: "Monthly lawn prices" })).getAllByTitle("Click to edit");
const type = (button, value, key = "Enter") => {
  fireEvent.click(button);
  const box = screen.getByRole("spinbutton");
  if (value != null) fireEvent.change(box, { target: { value } });
  if (key) fireEvent.keyDown(box, { key }); else fireEvent.blur(box);
};
// Saves that wait until the test answers them, in order.
const heldAnswers = () => {
  const held = [];
  const save = answer;
  answer = (body) => new Promise((resolve) => held.push((refusal, status) => resolve(refusal ? reply(refusal, status) : save(body))));
  return held;
};

// The server's rule: only a save that starts from the stored values passes.
const strictServer = () => {
  answer = ({ data, expected }) => {
    if (JSON.stringify(expected) !== JSON.stringify(stored.setting)) return reply({ error: CHANGED, data: stored.setting }, 409);
    stored.setting = data;
    return reply({ success: true, data });
  };
};

describe("a price box", () => {
  it("saves nothing when it is cleared, untouched, unchanged or cancelled, and saves a typed 0", async () => {
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "", null);
    type(cell("Trip"), null, null);
    type(cell("Trip"), "50.0", null);
    type(cell("Trip"), "70", "Escape");
    expect(saves).toEqual([]);
    expect(cell("Trip")).toHaveTextContent("50");

    type(cell("Trip"), "0", null);
    await unlocked();
    expect(cell("Trip")).toHaveTextContent(/^0$/);
    expect(saves).toEqual([{ path: "/test_fees", data: { ...DATA, trip: 0 }, expected: DATA }]);
  });

  it("shows the typed price and locks every box until the server answers, then shows the old price if it was refused", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    expect(cell("Trip")).toHaveTextContent("55");
    expectAllLocked();
    await act(async () => held[0]({ error: "trip is too high" }, 400));
    expect(await screen.findByText("Save failed: Test fees. trip is too high")).toBeInTheDocument();
    expect(cell("Trip")).toHaveTextContent("50");
    await unlocked();
  });

  it("is a switch for yes or no, and leaves out what is not stored", async () => {
    await open("Labor & fees", "Trip");
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(within(rows[2]).getAllByRole("cell")[0]).toHaveTextContent("Over 1,000 sq ft");
    expect(within(rows[2]).getAllByRole("button")).toHaveLength(1);

    fireEvent.click(within(rows[2]).getByRole("switch"));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0].data.ladder[1]).toEqual({ sqft: null, price: 12, custom: false });
    cleanup();
    await open("WaveGuard", "Lawn care");
    expect(screen.queryByText("Credit")).not.toBeInTheDocument(); // no flat credit stored, so no row for it
  });

  it("comes without a one-tap row delete or a row of zeros", async () => {
    await open("Labor & fees", "Trip");
    expect(screen.queryByRole("button", { name: /Delete row/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add row/ })).not.toBeInTheDocument();
  });
});

describe("a percent box", () => {
  it("opens with the percent it shows and stores the share", async () => {
    stored.setting = { discount: 0.15 };
    await open("Labor & fees", "Discount");
    expect(cell("Discount")).toHaveTextContent(/^15%$/);
    fireEvent.click(cell("Discount"));
    expect(screen.getByRole("spinbutton")).toHaveValue(15);
    fireEvent.blur(screen.getByRole("spinbutton")); // untouched
    expect(saves).toEqual([]);
    type(cell("Discount"), "20");
    await unlocked();
    expect(saves).toEqual([{ path: "/test_fees", data: { discount: 0.2 }, expected: { discount: 0.15 } }]);
    expect(cell("Discount")).toHaveTextContent(/^20%$/);
  });

  it("saves nothing for the old way to type it, says what to type, and takes the percent after that", async () => {
    await open("WaveGuard", "Discounts by service");
    type(screen.getByTitle("Click to edit"), "0.2");
    expect(screen.getByRole("alert")).toHaveTextContent("Type a percent, such as 20 for 20%");
    expect(screen.getByRole("spinbutton")).toHaveValue(0.2);
    expect(saves).toEqual([]);
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "20" } });
    fireEvent.keyDown(screen.getByRole("spinbutton"), { key: "Enter" });
    await waitFor(() => expect(saves).toEqual([{ path: "/discount-rules/lawn_care", max_discount_pct: 0.2 }]));
  });
});

describe("one save at a time", () => {
  it("opens no second box during a save, and builds the next edit on the saved one", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    fireEvent.click(cell("Rush"));
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    await act(async () => held[0]());
    await unlocked();

    type(cell("Rush"), "25");
    await act(async () => held[1]());
    await unlocked();
    expect(saves.map(({ data }) => [data.trip, data.rush])).toEqual([[55, 20], [55, 25]]);
    expect(saves[1].expected).toEqual({ ...DATA, trip: 55 });
    expect([cell("Trip").textContent, cell("Rush").textContent]).toEqual(["55", "25"]);
  });

  it("does not carry a refused value into the next save", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "9999");
    await act(async () => held[0]({ error: "trip is too high" }, 400));
    await unlocked();
    type(cell("Rush"), "25");
    expect(saves[1].data).toEqual({ ...DATA, rush: 25 });
  });

  it("stays locked when the service is closed and opened again during a save", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    openService("Pest");
    await openFees();
    expectAllLocked();
    await act(async () => held[0]());
    await unlocked();
    expect(cell("Trip")).toHaveTextContent("55");
  });

  it("is locked while prices are being read again, so no open box changes underneath", async () => {
    await open("Labor & fees", "Trip");
    let land;
    reading = new Promise((resolve) => { land = resolve; });
    stored.setting = { ...DATA, rush: 22 }; // changed elsewhere
    openService("Pest");
    await openFees();
    expectAllLocked();
    await act(async () => land());
    await unlocked();
    expect(cell("Rush")).toHaveTextContent("22");
  });
});

describe("a setting that changed elsewhere", () => {
  it("shows the current values, writes back nothing old, and takes the edit when it is made again", async () => {
    strictServer();
    await open("Labor & fees", "Trip");
    stored.setting = { ...DATA, trip: 60, rush: 22 };
    type(cell("Trip"), "55");

    expect(await screen.findByText(`Save failed: Test fees. ${CHANGED} The current values are shown now.`)).toBeInTheDocument();
    expect(cell("Trip")).toHaveTextContent("60");
    expect(cell("Rush")).toHaveTextContent("22");
    expect(stored.setting).toEqual({ ...DATA, trip: 60, rush: 22 });

    await unlocked();
    type(cell("Trip"), "55");
    await unlocked();
    expect(stored.setting).toEqual({ ...DATA, trip: 55, rush: 22 });
    expect(screen.queryByText(/Save failed/)).not.toBeInTheDocument();
  });

  it.each([["a setting", DATA], ["an empty setting", null]])("keeps text edited from an older copy of %s, and refuses it however often it is saved", async (_name, older) => {
    strictServer();
    stored.setting = older;
    show();
    await openFees();
    fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
    const box = screen.getByLabelText("Setting as text");
    fireEvent.change(box, { target: { value: '{"trip":51}' } });
    stored.setting = { ...DATA, trip: 60 };
    for (const sent of [1, 2]) {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(box).toBeDisabled(); // typing now would be lost when the save closes the box
      await waitFor(() => expect(saves).toHaveLength(sent));
      await waitFor(() => expect(box).toBeEnabled());
    }
    expect(screen.getByText(`Save failed: Test fees. ${CHANGED} Cancel to see the current values.`)).toBeInTheDocument();
    expect(box).toHaveValue('{"trip":51}');
    expect(stored.setting).toEqual({ ...DATA, trip: 60 });
  });

  it("keeps the text when its save is refused after the person has opened another service", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
    fireEvent.change(screen.getByLabelText("Setting as text"), { target: { value: '{"trip":51}' } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    openService("Pest");
    await act(async () => held[0]({ error: CHANGED, data: DATA }, 409));
    expect(await screen.findByText(/Cancel to see the current values/)).toBeInTheDocument();

    await openFees();
    expect(screen.getByLabelText("Setting as text")).toHaveValue('{"trip":51}');
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cell("Trip")).toHaveTextContent("50");
  });
});

describe("rows replaced by a text save", () => {
  it("puts the next edit on the row the screen shows, never on the row that used to be there", async () => {
    strictServer();
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
    const replaced = { ...DATA, ladder: [{ sqft: 500, price: 8, custom: false }, ...DATA.ladder] };
    fireEvent.change(screen.getByLabelText("Setting as text"), { target: { value: JSON.stringify(replaced) } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled(); // the save is already on its way

    openService("Pest");
    await openFees();
    expect(screen.getByLabelText("Setting as text")).toBeDisabled(); // still the text, not the old rows
    await act(async () => held[0]());
    await unlocked();
    const row = screen.getByText("501 to 1,000 sq ft").closest("tr");
    type(within(row).getByText("$10"), "82");
    await act(async () => held[1]());
    expect(stored.setting.ladder.map(({ sqft, price }) => [sqft, price])).toEqual([[500, 8], [1000, 82], [null, 12]]);
  });
});

describe("a save and the rest of the tab", () => {
  it("still reports a failure after the person has opened another service", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    openService("Pest");
    await act(async () => held[0]({ error: "The server is busy" }, 500));
    expect(await screen.findByText("Save failed: Test fees. The server is busy")).toBeInTheDocument();
  });

  it("reads the prices again when a service opens, after the save before it", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    openService("Pest");
    await openFees();
    await act(async () => held[0]());
    await waitFor(() => expect(cell("Trip")).toHaveTextContent("55"));

    stored.setting = { ...DATA, trip: 61 }; // changed elsewhere
    openService("Pest");
    await openFees();
    await waitFor(() => expect(cell("Trip")).toHaveTextContent("61"));
  });
});

describe("a closed row", () => {
  const twoFees = () => {
    const lists = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => String(url).endsWith("/pricing-config")
      ? reply({ configs: [{ config_key: "test_fees", name: "Test fees", category: "global", data: stored.setting }, { config_key: "other_fees", name: "Other fees", category: "global", data: { fee: 7 } }] })
      : lists(url, options)));
  };
  const row = (name) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

  it("saves the price that was being typed when its row closes, also when the tap does not move the focus", async () => {
    twoFees();
    show();
    await openFees();
    await waitFor(() => expect(screen.queryAllByTitle("Click to edit")).toHaveLength(0)); // a list starts closed
    fireEvent.click(row("Test fees"));
    await unlocked();
    type(cell("Trip"), "55", "a");
    fireEvent.click(row("Other fees"));
    await waitFor(() => expect(saves.map(({ data }) => data.trip)).toEqual([55]));
    expect(row("Test fees")).toHaveAttribute("aria-expanded", "false");
  });

  it("says that it holds a text edit that is not saved", async () => {
    twoFees();
    show();
    await openFees();
    fireEvent.click(row("Test fees"));
    await unlocked();
    tap("Edit as text");
    fireEvent.change(screen.getByLabelText("Setting as text"), { target: { value: '{"trip":51}' } });
    fireEvent.click(row("Other fees"));
    expect(row("Test fees")).toHaveTextContent("Text edit not saved");
    fireEvent.click(row("Test fees"));
    expect(screen.getByLabelText("Setting as text")).toHaveValue('{"trip":51}');
  });

  it.each([
    [{}, "Up to 15% off · Counts toward tier"],
    [{ max_discount_pct: null }, "Full tier discount · Counts toward tier"],
    [{ exclude_from_pct_discount: true, tier_qualifier: false, flat_credit: "10.00", flat_credit_min_tier: "gold" }, "No percent off · $10 credit, Gold and up"],
  ])("names what a discount does: %j", async (change, facts) => {
    stored.rule = { ...stored.rule, ...change };
    show();
    openService("WaveGuard");
    fireEvent.click(await screen.findByRole("button", { name: "Lawn care" })); // the only rule starts open
    expect(screen.getByText(facts)).toBeInTheDocument();
  });
});

describe("a save seen from another list", () => {
  it("shows one policy in the rules and in the setting that the server keeps equal, whichever was saved", async () => {
    stored.setting = { tier_qualifier: true };
    answer = (body) => {
      const { tier_qualifier } = body.data || body;
      stored.setting = { tier_qualifier };
      stored.rule = { ...stored.rule, tier_qualifier };
      return reply({ success: true });
    };
    show();
    search("tier qualifier");
    await screen.findByRole("button", { name: "Test fees", expanded: true });
    expect(screen.getByRole("button", { name: "Lawn care", expanded: true })).toBeInTheDocument();
    const rule = () => screen.getByRole("switch", { name: "Lawn care: Counts toward tier" });
    const setting = () => screen.getByRole("switch", { name: "Tier qualifier" });
    const policies = () => [rule(), setting()].map((box) => box.getAttribute("aria-checked"));
    await waitFor(() => expect(rule()).toBeEnabled());

    fireEvent.click(rule());
    await waitFor(() => expect(setting()).toBeEnabled());
    expect(policies()).toEqual(["false", "false"]);

    fireEvent.click(setting());
    await waitFor(() => expect(rule()).toBeEnabled());
    expect(policies()).toEqual(["true", "true"]);
    expect(saves).toHaveLength(2);
  });

  it("is in Price history, also when history was opened before the save had landed", async () => {
    const held = heldAnswers();
    await open("Labor & fees", "Trip");
    type(cell("Trip"), "55");
    openService("Price history");
    await act(async () => {}); // a read that does not wait for the save ends here, without it
    await act(async () => held[0]());
    expect(await screen.findByText("Test fees")).toBeInTheDocument();
  });
});

describe("lawn prices and discount rules", () => {
  it("keeps a row that a search found by its old price, until the next search", async () => {
    show();
    search("70");
    await screen.findByRole("table", { name: "Monthly lawn prices" });
    await unlocked();
    answer = () => { stored.lawn = [{ ...stored.lawn[0], monthly_price: "75.00" }, stored.lawn[1]]; return reply({ success: true }); };
    type(prices()[0], "75");
    await waitFor(() => expect(saves).toHaveLength(1));
    await unlocked();
    expect(prices().map((button) => button.textContent)).toEqual(["$75", "$90"]);
    search("75");
    expect(prices()).toHaveLength(2);
    search("70");
    expect(screen.getByText("No prices match.")).toBeInTheDocument();
  });

  it("shows the stored lawn prices after a save, and a box cannot open before that", async () => {
    const held = heldAnswers();
    await open("Lawn", "Monthly lawn prices");
    type(prices()[0], "51");
    fireEvent.click(prices()[1]);
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    stored.lawn = [{ ...stored.lawn[0], monthly_price: "51.00" }, { ...stored.lawn[1], monthly_price: "95.00" }];
    await act(async () => held[0]());
    await waitFor(() => expect(prices()).toHaveLength(2));
    expect(prices().map((button) => button.textContent)).toEqual(["$51", "$95"]);
    expect(saves).toHaveLength(1);
  });

  it("keeps a price that is still being saved with its own grass type", async () => {
    const held = heldAnswers();
    await open("Lawn", "Monthly lawn prices");
    type(prices()[0], "55");
    fireEvent.click(screen.getByRole("tab", { name: "Bermuda" }));
    expect(prices().map((button) => button.textContent)).toEqual(["$64"]);
    await act(async () => held[0]());
    expect(saves).toEqual([{ path: "/lawn-brackets/st_augustine", brackets: [{ sqft_bracket: 5000, tier: "standard", monthly_price: 55 }] }]);
  });

  it("does not show a refused lawn price as saved", async () => {
    answer = () => reply({ error: "must be a positive number" }, 400);
    await open("Lawn", "Monthly lawn prices");
    type(prices()[0], "0");
    expect(await screen.findByText("Save failed: Lawn prices. must be a positive number")).toBeInTheDocument();
    expect(prices()[0]).toHaveTextContent("70");
  });

  it("shows the discount the database kept, and a refused one not at all", async () => {
    await open("WaveGuard", "Discounts by service");
    answer = () => { stored.rule = { ...stored.rule, max_discount_pct: "0.13" }; return reply({ success: true }); };
    type(screen.getByTitle("Click to edit"), "12.5");
    await waitFor(() => expect(screen.getByTitle("Click to edit")).toHaveTextContent("13%"));

    answer = () => reply({ error: "tier_qualifier must be a boolean" }, 400);
    fireEvent.click(screen.getByRole("switch", { name: "Lawn care: Counts toward tier" }));
    expect(await screen.findByText("Save failed: Discount rules. tier_qualifier must be a boolean")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Lawn care: Counts toward tier" })).toBeChecked();
  });
});
