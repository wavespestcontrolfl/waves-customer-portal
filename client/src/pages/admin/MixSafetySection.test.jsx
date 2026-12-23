// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import MixSafetySection, { sourceLabel, staysOnMixSafety } from "./MixSafetySection";
import useOpenService, { NEW } from "./service-library/useOpenService";

const CELSIUS = { id: "11111111-1111-4111-8111-111111111111", name: "Celsius WG", category: "herbicide" };
const CERTAINTY = { id: "22222222-2222-4222-8222-222222222222", name: "Certainty Turf Herbicide", category: "herbicide" };
const LIST = {
  rules: [
    { id: "r1", productAId: CELSIUS.id, productAName: "Celsius WG", productBId: null, productBName: null, groupB: "fertilizer", groupLabel: "Fertilizer", verdict: "never", reason: "Do not tank mix Celsius with fertilizer.", source: "Catalog row Celsius WG", jarTestRequired: false, version: 3 },
    { id: "r2", productAId: CELSIUS.id, productAName: "Celsius WG", productBId: CERTAINTY.id, productBName: "Certainty Turf Herbicide", groupB: null, verdict: "caution", reason: "Approved weed mix.", source: "card", jarTestRequired: true, version: 7 },
  ],
  products: [CELSIUS, CERTAINTY],
  groups: [{ key: "fertilizer", label: "Fertilizer" }],
};
const CHECK = {
  pairs: [{
    productAId: CELSIUS.id, productAName: "Celsius WG", productBId: CERTAINTY.id, productBName: "Certainty Turf Herbicide",
    verdict: "caution", reason: "Approved weed mix.", jarTestRequired: false,
    entries: [{ kind: "pair", verdict: "caution", reason: "Approved weed mix." }, { kind: "catalog", verdict: "caution", reason: "Label note: Requires NIS surfactant." }],
  }],
};
const STALE = { error: "This rule changed since you opened it. Check the latest values, then make your change again.", code: "record_changed" };

function respond(body, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => body };
}

// The server: the list (or a function that gives it), the tank check, and an answer for every write.
function stubServer({ list = LIST, check = CHECK, write = () => respond({ rule: {} }) } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    if (String(url).includes("/check?")) return respond(check);
    if (opts.method) return write(String(url), opts);
    return respond(typeof list === "function" ? list() : list);
  }));
}
const writes = () => fetch.mock.calls.filter(([, opts]) => opts?.method);

// The page's part: the open rule lives in the link, and a save locks the screen and Add Rule.
function Screen({ onNotice }) {
  const opened = useOpenService("rule");
  const [saving, setSaving] = React.useState(false);
  return (
    <>
      <button type="button" disabled={saving} onClick={() => opened.open(NEW)}>
        Add Rule
      </button>
      <MixSafetySection opened={opened} saving={saving} setSaving={setSaving} onNotice={onNotice} />
      <div data-testid="link">{useLocation().search}</div>
    </>
  );
}
const renderScreen = (entry = "/admin/service-library?tab=mix-safety", onNotice = vi.fn()) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Screen onNotice={onNotice} />
    </MemoryRouter>,
  );

// A rule opens from its row. The row starts with both sides of the rule.
const PAIR_ROW = /^Celsius WG \+ Certainty Turf Herbicide/;
const GROUP_ROW = /^Celsius WG \+ Group: Fertilizer/;
const openRow = async (name) => fireEvent.click(await screen.findByRole("button", { name }));
const openTank = async () => {
  await screen.findByRole("button", { name: PAIR_ROW });
  fireEvent.click(screen.getByRole("tab", { name: "Tank check" }));
};
const fillNewRule = () => {
  fireEvent.change(screen.getByLabelText("Product"), { target: { value: CELSIUS.id } });
  fireEvent.change(screen.getByLabelText("Second product"), { target: { value: CERTAINTY.id } });
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Short reason." } });
};

describe("MixSafetySection", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists the rules in plain words: both sides, can mix, jar test, reason and source", async () => {
    stubServer();
    renderScreen();
    const rules = await screen.findByRole("region", { name: "Mix safety rules" });
    expect(within(rules).queryByRole("table")).not.toBeInTheDocument();
    const group = await within(rules).findByRole("button", { name: GROUP_ROW });
    expect(within(group).getByText("Never")).toBeInTheDocument();
    expect(within(group).getByText("Catalog")).toHaveAttribute("title", "Catalog row Celsius WG");
    const pair = within(rules).getByRole("button", { name: PAIR_ROW });
    expect(within(pair).getByText("Caution")).toBeInTheDocument();
    expect(within(pair).getByText("Jar test first")).toBeInTheDocument();
    expect(within(pair).getByText("Approved weed mix.")).toBeInTheDocument();
    expect(within(pair).getByText("Waves rule")).toHaveAttribute("title", "card");
    // The header paragraph is gone; its warning sits beside the verdict it is about.
    expect(screen.queryByText(/Can these products go in the same tank/)).not.toBeInTheDocument();
    fireEvent.click(group);
    expect(screen.getByText("A warning only. It never blocks a product.")).toBeInTheDocument();
  });

  it("says when there are no rules yet, and when a search finds none", async () => {
    stubServer({ list: { ...LIST, rules: [] } });
    renderScreen();
    expect(await screen.findByText("No rules yet.")).toBeInTheDocument();
    cleanup();
    stubServer();
    renderScreen();
    await screen.findByRole("button", { name: PAIR_ROW });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search mix rules" }), { target: { value: "copper" } });
    expect(screen.getByText("No rules found")).toBeInTheDocument();
  });

  it("finds a rule by either product, the group, the verdict, the jar test or the reason", async () => {
    stubServer();
    renderScreen();
    await screen.findByRole("button", { name: PAIR_ROW });
    const search = screen.getByRole("searchbox", { name: "Search mix rules" });
    const shown = () => screen.getAllByRole("button", { name: /^Celsius WG \+/ }).map((row) => row.id);
    for (const [words, ids] of [
      ["certainty", ["rule-r2"]],
      ["fertilizer", ["rule-r1"]],
      ["never", ["rule-r1"]],
      ["jar test", ["rule-r2"]],
      ["weed mix", ["rule-r2"]],
      ["celsius", ["rule-r1", "rule-r2"]],
    ]) {
      fireEvent.change(search, { target: { value: words } });
      expect(shown()).toEqual(ids);
    }
  });

  it("shows a plain source word, never a file or migration name", () => {
    expect(sourceLabel('server/config/tree-shrub-field-guide.json TriTek 1% limits: "Do not mix with NPK foliar fertilizer"')).toBe("Field guide");
    expect(sourceLabel('server/config/lawn-protocol-v13.json card line: "Topchoice ... (the label says not to apply it in combination)"')).toBe("Label");
    expect(sourceLabel('server/config/lawn-protocol-v13.json safety_rules (Tetrino): "Sunny turf only"')).toBe("Waves rule");
    expect(sourceLabel('server/config/protocols.json tree_shrub card line (Sequestar 6% Fe EDDHA): "never tank-mix with oil"')).toBe("Waves rule");
    expect(sourceLabel('Catalog row Celsius WG, compatibility_notes (migration 20260401000026): "Do NOT tank-mix with fertilizer."')).toBe("Catalog");
    expect(sourceLabel('server/config/protocols.json card line (X): "rate not on the label, Waves limit"')).toBe("Waves rule");
    expect(sourceLabel('migration 20261127240000 note: "not on the label"')).toBe("Other (see note)");
    // The seeded TriTek and SuffOil-X rules (migration 20261127143000) cite the tree & shrub visit field guide.
    expect(sourceLabel('server/config/protocols.json tree_shrub visit field guide, don\'t: "No oil and pyrethroid together"; notes: "Do not make oil + copper, oil + broad-spectrum pyrethroid, or neonic systemics a default production tank."')).toBe("Field guide");
    expect(sourceLabel("owner")).toBe("Owner");
    expect(sourceLabel("Supplier call 11-27")).toBe("Supplier call 11-27");
    expect(sourceLabel("")).toBe("—");
  });

  it("opens the rule a link names, and the list for a link to one it does not have", async () => {
    stubServer();
    renderScreen("/admin/service-library?tab=mix-safety&rule=r2");
    expect(await screen.findByLabelText(/Reason/)).toHaveValue("Approved weed mix.");
    expect(screen.queryByRole("tab", { name: "Rules" })).not.toBeInTheDocument();
    cleanup();
    renderScreen("/admin/service-library?tab=mix-safety&rule=r9");
    expect(await screen.findByRole("button", { name: PAIR_ROW })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("link").textContent).toBe("?tab=mix-safety"));
  });

  it("keeps a rule's link when the list did not load, and opens the rule on Try again", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async () => (fail ? respond({ error: "Server error" }, false, 503) : respond(LIST))));
    renderScreen("/admin/service-library?tab=mix-safety&rule=r2");
    expect(await screen.findByText("Server error")).toBeInTheDocument();
    expect(screen.getByTestId("link").textContent).toBe("?tab=mix-safety&rule=r2");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText(/Reason/)).toHaveValue("Approved weed mix.");
  });

  it("keeps an open form across moves within the tab, from its link and from the older one", () => {
    const at = (search) => staysOnMixSafety(new URL(`https://portal.example/admin/service-library${search}`));
    expect(at("?tab=mix-safety")).toBe(true);
    expect(at("?tab=mix-safety&rule=r1")).toBe(true);
    expect(at("?tab=protocols&protocolTab=mix-safety&rule=r1")).toBe(true);
    expect(at("?tab=protocols&protocolTab=mixing")).toBe(false);
    expect(at("?tab=discounts&protocolTab=mix-safety")).toBe(false);
    expect(at("?rule=r1")).toBe(false);
  });

  it("asks before an edited rule is left, stays on No, and a save closes it without asking", async () => {
    stubServer();
    vi.stubGlobal("confirm", vi.fn(() => false));
    const onNotice = vi.fn();
    renderScreen(undefined, onNotice);
    await openRow(PAIR_ROW);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).not.toHaveBeenCalled();

    await openRow(PAIR_ROW);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Approved weed mix, NIS first." } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText(/Reason/)).toHaveValue("Approved weed mix, NIS first.");
    expect(screen.getByTestId("link").textContent).toBe("?tab=mix-safety&rule=r2");

    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Rule saved"));
    expect(await screen.findByRole("button", { name: PAIR_ROW })).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(1);
    const [url, opts] = writes()[0];
    expect([url, opts.method]).toEqual(["/api/admin/product-mix-rules/r2", "PUT"]);
    expect(JSON.parse(opts.body)).toMatchObject({ version: 7, productBId: CERTAINTY.id, reason: "Approved weed mix, NIS first." });
  });

  it("comes back from a rule to its own row", async () => {
    stubServer();
    renderScreen();
    await openRow(PAIR_ROW);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: PAIR_ROW })).toHaveFocus();
  });

  it("locks the rule and Add Rule while it saves, and sends one save on a double tap", async () => {
    let release;
    stubServer({ write: () => new Promise((resolve) => { release = () => resolve(respond({ rule: {} })); }) });
    renderScreen();
    await openRow(PAIR_ROW);
    expect(screen.getByRole("button", { name: "Save rule" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Changed." } });
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    for (const name of ["Back", "Cancel", "Remove rule", "Add Rule"]) expect(screen.getByRole("button", { name })).toBeDisabled();
    await act(async () => release());
    expect(writes()).toHaveLength(1);
  });

  it("an edit sends the version it loaded; a stale save offers the latest values and opens them", async () => {
    let version = 3;
    stubServer({
      list: () => ({ ...LIST, rules: LIST.rules.map((rule) => ({ ...rule, version, reason: `${rule.reason} (v${version})` })) }),
      write: () => respond(STALE, false, 409),
    });
    const onNotice = vi.fn();
    renderScreen(undefined, onNotice);
    await openRow(GROUP_ROW);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Never with fertilizer." } });
    version = 4;
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    expect(await screen.findByText(STALE.error)).toBeInTheDocument();
    expect(JSON.parse(writes()[0][1].body)).toMatchObject({ version: 3, groupB: "fertilizer", verdict: "never", reason: "Never with fertilizer." });
    expect(screen.queryByRole("button", { name: "Save rule" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove rule" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load the latest" }));
    expect(await screen.findByLabelText(/Reason/)).toHaveValue("Do not tank mix Celsius with fertilizer. (v4)");
    expect(screen.getByRole("button", { name: "Save rule" })).toBeDisabled();
    expect(screen.queryByText(STALE.error)).not.toBeInTheDocument();
    expect(onNotice).toHaveBeenCalledWith("Latest values loaded");
  });

  it("says when the open rule was removed meanwhile, and keeps what was typed", async () => {
    let removed = false;
    stubServer({ list: () => (removed ? { ...LIST, rules: [LIST.rules[1]] } : LIST), write: () => respond(STALE, false, 409) });
    renderScreen();
    await openRow(GROUP_ROW);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Never with fertilizer." } });
    removed = true;
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    fireEvent.click(await screen.findByRole("button", { name: "Load the latest" }));
    expect(await screen.findByText("This rule was removed. Add it again to bring it back.")).toBeInTheDocument();
    expect(screen.getByLabelText(/Reason/)).toHaveValue("Never with fertilizer.");
  });

  it("Remove asks first, sends the version on screen, and a stale Remove offers the latest values", async () => {
    stubServer({ write: () => respond(STALE, false, 409) });
    renderScreen();
    await openRow(PAIR_ROW);
    fireEvent.click(screen.getByRole("button", { name: "Remove rule" }));
    const asked = await screen.findByRole("dialog");
    expect(within(asked).getByText("Remove the rule for Celsius WG + Certainty Turf Herbicide?")).toBeInTheDocument();
    fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(writes()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Remove rule" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("button", { name: "Load the latest" })).toBeInTheDocument();
    expect(writes().map(([url, opts]) => [url, opts.method])).toEqual([["/api/admin/product-mix-rules/r2?version=7", "DELETE"]]);
    expect(screen.queryByRole("button", { name: "Remove rule" })).not.toBeInTheDocument();
  });

  it("a removal that goes through closes the rule, says so, and asks nothing about its edits", async () => {
    stubServer({ write: () => respond({ ok: true }) });
    vi.stubGlobal("confirm", vi.fn(() => false));
    const onNotice = vi.fn();
    renderScreen(undefined, onNotice);
    await openRow(PAIR_ROW);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Typed, then removed." } });
    fireEvent.click(screen.getByRole("button", { name: "Remove rule" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Rule removed"));
    await waitFor(() => expect(screen.getByTestId("link").textContent).toBe("?tab=mix-safety"));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the server's refusal beside Save, and keeps the new rule as typed", async () => {
    stubServer({ write: () => respond({ error: "Admin access required" }, false, 403) });
    renderScreen();
    await screen.findByRole("button", { name: PAIR_ROW });
    fireEvent.click(screen.getByRole("button", { name: "Add Rule" }));
    expect(screen.queryByRole("button", { name: "Remove rule" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save rule" })).toBeDisabled();
    fillNewRule();
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    expect(await screen.findByText("Admin access required")).toBeInTheDocument();
    expect(screen.getByLabelText("Product")).toHaveValue(CELSIUS.id);
    const [url, opts] = writes()[0];
    expect([url, opts.method]).toEqual(["/api/admin/product-mix-rules", "POST"]);
    expect(JSON.parse(opts.body)).toMatchObject({ productAId: CELSIUS.id, productBId: CERTAINTY.id, groupB: null, verdict: "caution", reason: "Short reason." });
  });

  it("Add Rule on a pair that has a rule opens that rule's current copy at once, asking nothing", async () => {
    // Someone else made the rule after this list was read. Its copy in the 409 has no product names.
    const current = { ...LIST.rules[1], productAName: null, productBName: null, version: 4 };
    let reads = 0;
    let release = () => {};
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      if (opts.method === "POST") return respond({ error: "A rule for this pair already exists. Edit that one.", code: "RULE_EXISTS", rule: current }, false, 409);
      if (opts.method === "PUT") return respond({ rule: current });
      reads += 1;
      if (reads === 1) return respond({ ...LIST, rules: [LIST.rules[0]] });
      return new Promise((resolve) => { release = () => resolve(respond({ ...LIST, rules: [LIST.rules[0], { ...LIST.rules[1], version: 4 }] })); });
    }));
    vi.stubGlobal("confirm", vi.fn(() => false));
    renderScreen();
    await screen.findByRole("button", { name: GROUP_ROW });
    fireEvent.click(screen.getByRole("button", { name: "Add Rule" }));
    fillNewRule();
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    expect(await screen.findByText("A rule for this pair already exists. Edit that one.")).toBeInTheDocument();
    expect(screen.getByText("Current rule: Caution. Approved weed mix.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load the latest" })).not.toBeInTheDocument();

    // The list has not read that rule yet: the form opens the copy the server sent.
    fireEvent.click(screen.getByRole("button", { name: "Edit that rule" }));
    await waitFor(() => expect(screen.getByTestId("link").textContent).toBe("?tab=mix-safety&rule=r2"));
    expect(screen.getByLabelText(/Reason/)).toHaveValue("Approved weed mix.");
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Approved weed mix, NIS first." } });
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    const [url, opts] = writes()[1];
    expect([url, opts.method]).toEqual(["/api/admin/product-mix-rules/r2", "PUT"]);
    expect(JSON.parse(opts.body)).toMatchObject({ version: 4, productBId: CERTAINTY.id, reason: "Approved weed mix, NIS first." });
    await act(async () => release());
  });

  it("a rule whose product left the catalog shows it by name, and the search keeps it in view", async () => {
    const gone = { ...LIST.rules[1], id: "r3", productBId: "p-old", productBName: "Old Sticker", version: 2 };
    stubServer({ list: { ...LIST, rules: [...LIST.rules, gone] } });
    renderScreen("/admin/service-library?tab=mix-safety&rule=r3");
    const second = await screen.findByLabelText("Second product");
    expect(second).toHaveDisplayValue("Old Sticker");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search Second product" }), { target: { value: "cert" } });
    expect(within(second).getAllByRole("option").map((option) => option.textContent)).toEqual(["Pick a product", "Old Sticker", "Certainty Turf Herbicide"]);
    expect(screen.getByRole("button", { name: "Save rule" })).toBeDisabled();
  });

  describe("tank check", () => {
    // A product picked from Tank products goes into the tank at once.
    const addToTank = (product) => fireEvent.change(screen.getByLabelText("Tank products"), { target: { value: product.id } });
    const inTank = () => within(screen.getByRole("list", { name: "In the tank" })).getAllByRole("listitem").map((item) => item.textContent);
    const choices = () => within(screen.getByLabelText("Tank products")).getAllByRole("option").map((option) => option.textContent);
    const THIRD = { id: "33333333-3333-4333-8333-333333333333", name: "Tetrino Insecticide" };

    it("checks a tank of the picked products and shows each pair's answer", async () => {
      stubServer();
      renderScreen();
      await openTank();
      const check = screen.getByRole("button", { name: "Check" });
      expect(check).toBeDisabled();
      addToTank(CELSIUS);
      expect(check).toBeDisabled();
      addToTank(CERTAINTY);
      expect(inTank()).toEqual(["Celsius WG", "Certainty Turf Herbicide"]);
      // The list is ready for the next pick, and offers only what is not in the tank.
      expect(screen.getByLabelText("Tank products")).toHaveValue("");
      expect(choices()).toEqual(["Pick a product"]);
      fireEvent.click(check);
      const result = await screen.findByRole("list", { name: "Tank check result" });
      expect(within(result).getByText("Celsius WG + Certainty Turf Herbicide")).toBeInTheDocument();
      expect(within(result).getByText("Caution: Label note: Requires NIS surfactant.")).toBeInTheDocument();
      expect(fetch).toHaveBeenCalledWith(
        `/api/admin/product-mix-rules/check?productIds=${encodeURIComponent(`${CELSIUS.id},${CERTAINTY.id}`)}`,
        expect.anything(),
      );
    });

    it("finds a product by name, with one search", async () => {
      stubServer({ list: { ...LIST, products: [CELSIUS, CERTAINTY, THIRD] } });
      renderScreen();
      await openTank();
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);
      fireEvent.change(screen.getByRole("searchbox", { name: "Search Tank products" }), { target: { value: "tetr" } });
      expect(choices()).toEqual(["Pick a product", "Tetrino Insecticide"]);
    });

    it("keeps the picked tank and its answer while the rules show", async () => {
      stubServer();
      renderScreen();
      await openTank();
      addToTank(CELSIUS);
      addToTank(CERTAINTY);
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await screen.findByRole("list", { name: "Tank check result" });
      fireEvent.click(screen.getByRole("tab", { name: "Rules" }));
      expect(screen.queryByRole("list", { name: "Tank check result" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("tab", { name: "Tank check" }));
      expect(inTank()).toEqual(["Celsius WG", "Certainty Turf Herbicide"]);
      expect(screen.getByRole("list", { name: "Tank check result" })).toBeInTheDocument();
    });

    it("clears the answer when the tank changes, and a late answer or failure for an older tank never shows", async () => {
      let release;
      vi.stubGlobal("fetch", vi.fn(async (url) => {
        if (!String(url).includes("/check?")) return respond({ ...LIST, products: [CELSIUS, CERTAINTY, THIRD] });
        if (String(url).includes(THIRD.id)) return respond(CHECK);
        return new Promise((resolve) => { release = resolve; });
      }));
      const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
      renderScreen();
      await openTank();
      addToTank(CELSIUS);
      addToTank(CERTAINTY);
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await waitFor(() => expect(release).toBeTypeOf("function"));
      addToTank(THIRD);
      release(respond(CHECK));
      await settle();
      expect(screen.queryByRole("list", { name: "Tank check result" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      expect(await screen.findByRole("list", { name: "Tank check result" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Take Tetrino Insecticide out of the tank" }));
      expect(screen.queryByRole("list", { name: "Tank check result" })).not.toBeInTheDocument();

      release = undefined;
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await waitFor(() => expect(release).toBeTypeOf("function"));
      fireEvent.click(screen.getByRole("button", { name: "Take Celsius WG out of the tank" }));
      release(respond({ error: "Server error" }, false, 500));
      await settle();
      expect(screen.queryByText("Check failed. Try again.")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
    });

    it("an older catalog note under a pair rule shows without a verdict word", async () => {
      const check = { pairs: [{ ...CHECK.pairs[0], entries: [CHECK.pairs[0].entries[0], { kind: "catalog_note", verdict: null, reason: "Catalog note (older): Celsius WG label note: Requires NIS surfactant." }] }] };
      stubServer({ check });
      renderScreen();
      await openTank();
      addToTank(CELSIUS);
      addToTank(CERTAINTY);
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      const result = await screen.findByRole("list", { name: "Tank check result" });
      expect(within(result).getByText("Catalog note (older): Celsius WG label note: Requires NIS surfactant.")).toBeInTheDocument();
    });

    it("a failed re-check clears the old answer and says the check failed", async () => {
      let fail = false;
      vi.stubGlobal("fetch", vi.fn(async (url) => {
        if (!String(url).includes("/check?")) return respond(LIST);
        return fail ? respond({ error: "Server error" }, false, 500) : respond(CHECK);
      }));
      renderScreen();
      await openTank();
      addToTank(CELSIUS);
      addToTank(CERTAINTY);
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await screen.findByRole("list", { name: "Tank check result" });
      fail = true;
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await waitFor(() => expect(screen.getByText("Check failed. Try again.")).toBeInTheDocument());
      expect(screen.queryByRole("list", { name: "Tank check result" })).not.toBeInTheDocument();
    });

    it("takes up to 5 products, and a product's X takes it out", async () => {
      const extra = [3, 4, 5, 6].map((n) => ({ id: `p${n}`, name: `Sample Product ${n}` }));
      stubServer({ list: { ...LIST, products: [CELSIUS, CERTAINTY, ...extra] } });
      renderScreen();
      await openTank();
      [CELSIUS, CERTAINTY, ...extra.slice(0, 3)].forEach((product) => addToTank(product));
      expect(inTank()).toHaveLength(5);
      expect(screen.getByLabelText("Tank products")).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Take Celsius WG out of the tank" }));
      expect(inTank()).toEqual(["Certainty Turf Herbicide", "Sample Product 3", "Sample Product 4", "Sample Product 5"]);
      expect(screen.getByLabelText("Tank products")).toBeEnabled();
    });
  });
});
