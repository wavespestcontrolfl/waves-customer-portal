// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import reference from "../../../../server/config/tree-shrub-field-guide.json";
import TreeShrubMixSheet from "./TreeShrubMixSheet";

afterEach(cleanup);

// The server sends these with the card (shared/palm-feed-sizes.json).
const palmSizes = [{ key: "small", label: "Small", hint: "8 to 10 ft wide", lb: 0.5 }, { key: "medium", label: "Medium", hint: "11 to 15 ft wide", lb: 1 }, { key: "large", label: "Large", hint: "16 ft or wider", lb: 2 }];
const row = (key, condition) => reference.products[key].mixRates.map((rate) => ({ ...rate, productId: key, condition }));
const mixRates = [...row("dipel", "If you find: Young caterpillars, live finds"), ...row("f13013", "Routine when due: Beds, only when a need is documented"), ...row("sequestar", "If you find: Yellowing on high-pH soil")];
const product = (id, name, extra) => ({ id, name, verdict: "ok", ...extra });
const products = [product("snap", "Snapshot 2.5TG"), product("palm", "LESCO 8-0-12"), product("f13013", "LESCO 13-0-13"), product("dipel", "DiPel PRO DF"), product("sequestar", "Sequestar")];
const dose = (productId, basis, extra) => ({ productId, basis, ifNeeded: false, skip: null, ...extra });
const PLAN = {
  beds: { sqft: 1200, confirmed: true }, palms: { small: 1, medium: 2, large: 1 }, palmsOnFile: null, palmSizes,
  doses: [dose("snap", "beds", { cups: "1 cup per 100 sq ft", lb: 4.1, scoops: 4 }), dose("palm", "palms", { lb: 4.5, scoops: 4.5 }), dose("f13013", "beds", { ifNeeded: true, lb: 9, scoops: 9 })],
};
const show = (plan, props = {}) => render(
  <TreeShrubMixSheet colors={{}} card={{ serviceId: "visit-1", products, protocol: { procedure: { fieldGuide: { products: {}, mixRates } }, addons: [] }, treeShrubPlan: plan && { ...PLAN, ...plan } }} {...props}><p>Full cards</p></TreeShrubMixSheet>,
);
const section = (title) => screen.getByRole("heading", { name: title }).closest("section");

describe("the tree & shrub mix sheet", () => {
  it("leaves the card as it was without a plan", () => {
    show(null);
    expect(screen.getByText("Full cards")).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("orders scoops of what is due, in place of the full cards", () => {
    show({});
    const put = within(section("Put down"));
    expect(put.getByText("Spread 4 scoops")).toBeInTheDocument();
    expect(put.getByText("4.1 lb")).toBeInTheDocument();
    expect(put.getByText("Spread 1 cup per 100 sq ft over all the beds, then water in.")).toBeInTheDocument();
    expect(put.getByText("Spread 4½ scoops")).toBeInTheDocument();
    expect(put.getByText("2 medium").nextSibling).toHaveTextContent("1 scoop each");
    expect(put.queryByText("LESCO 13-0-13")).toBeNull();
    expect(screen.queryByText("Full cards")).toBeNull();
  });

  it("reads pounds, not a pile of scoops, for a big bed", () => {
    show({ doses: [dose("snap", "beds", { lb: 34.5, scoops: 34.5 })] });
    expect(within(section("Put down")).getByText("Spread 34.5 lb")).toBeInTheDocument();
    expect(screen.queryByText(/34½ scoops/)).toBeNull();
  });

  it("says why a product is skipped and gives no amount for it", () => {
    show({ doses: [dose("palm", "palms", { lb: 4.5, scoops: 4.5, skip: "The last palm feeding was less than three months ago." })] });
    expect(within(section("Skip today")).getByText(/less than three months/)).toBeInTheDocument();
    expect(screen.queryByText(/4½ scoops/)).toBeNull();
  });

  it("mixes a spot treatment for the picked tank only, and keeps its warnings in sight", () => {
    show({});
    const seen = within(section("Only if you see it"));
    expect(seen.getByText("Add 4 tsp in 4 gal")).toBeInTheDocument();
    fireEvent.change(seen.getByRole("slider"), { target: { value: "2" } });
    expect(seen.getByText("Add 8 tsp in 4 gal")).toBeInTheDocument();
    fireEvent.click(seen.getByRole("button", { name: "1 gal" }));
    expect(seen.getByText("Add 2 tsp in 1 gal")).toBeInTheDocument();
    expect(seen.queryByRole("button", { name: "110 gal" })).toBeNull(); // no tank on shrubs (owner 2026-12-26)
    expect(seen.getByText("9 scoops · 9 lb")).toBeInTheDocument();
    expect(seen.getAllByRole("alert").map((el) => el.textContent).join(" ")).toMatch(/never put in 110-gal Tank/);
  });

  it("names each strength of one product instead of heading both with the first one's problem", () => {
    const oil = (product, amount, condition) => ({ product, productId: "oil", where: "Shrubs", condition: `If you find: ${condition}`, perGallon: { amount, unit: "fl oz" }, sprayers: ["bg", "flowzone"] });
    render(<TreeShrubMixSheet colors={{}} card={{ serviceId: "visit-1", products: [product("oil", "TriTek")], treeShrubPlan: { ...PLAN, doses: [] },
      protocol: { procedure: { fieldGuide: { products: {}, mixRates: [oil("TriTek 1%", 1.28, "Live crawlers"), oil("TriTek 1.5%", 1.92, "Heavy scale")] } }, addons: [] } }} />);
    const seen = within(section("Only if you see it"));
    expect(seen.getByText("TriTek 1% · Live crawlers · Shrubs").parentElement).toHaveTextContent("5.12 fl oz in 4 gal");
    expect(seen.getByText("TriTek 1.5% · Heavy scale · Shrubs").parentElement).toHaveTextContent("7.68 fl oz in 4 gal");
    expect(seen.queryByText("Live crawlers")).toBeNull();
  });

  it("lists an added service's own work apart from what is only treated when seen", () => {
    const pest = { name: "Pest Control", serviceKey: "pest_quarterly", procedure: { mixRates: [{ product: "Demand CS", productId: "demand", where: "Outside walls", perGallon: { amount: 0.4, unit: "fl oz" }, sprayers: ["bg", "rig"] }] } };
    render(<TreeShrubMixSheet colors={{}} card={{ serviceId: "visit-1", treeShrubPlan: { ...PLAN, doses: [] }, protocol: { procedure: { mixRates: [] }, addons: [pest] },
      products: [product("demand", "Demand CS", { service: "Pest Control", conditional: false, line: "Pest Control: outside walls" })] }} />);
    const added = within(section("Added services"));
    expect(added.getByText("Demand CS")).toBeInTheDocument();
    expect(added.getByText(/in 110 gal/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Only if you see it" })).toBeNull();
  });

  it("without sizes tells what each palm gets, and saves the sizes once", async () => {
    const request = vi.fn().mockResolvedValue({ saved: true });
    const onSaved = vi.fn();
    show({ palms: null, palmsOnFile: 6, beds: { sqft: null, confirmed: false }, doses: [dose("snap", "beds"), dose("palm", "palms")] }, { request, onSaved });
    expect(screen.getByText("Small, 8 to 10 ft wide").nextSibling).toHaveTextContent("½ scoop each");
    expect(screen.getByText(/6 palms on file/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Set sizes" }));
    fireEvent.change(screen.getByLabelText("Beds, sq ft"), { target: { value: "1,200" } });
    fireEvent.click(screen.getByRole("button", { name: "One more large palm" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); });
    expect(request.mock.calls[0][0]).toBe("/admin/schedule/visit-1/property-areas/tree-shrub-sizes");
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ bedSqft: 1200, palms: { small: 0, medium: 0, large: 1 } });
    expect(onSaved).toHaveBeenCalled();
  });

  it("confirms an estimated bed size in one tap, and says when it did not save", async () => {
    const request = vi.fn().mockRejectedValue(new Error("No signal"));
    show({ beds: { sqft: 1200, confirmed: false } }, { request });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Bed size is right" })); });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ bedSqft: 1200 });
    expect(screen.getByText("No signal")).toBeInTheDocument();
  });
});
