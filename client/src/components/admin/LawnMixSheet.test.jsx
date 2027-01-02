// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { amountText, coversText, spotMixes, spotText } from "../../lib/lawn-doses";
import { visitProtocolForAsk } from "../../lib/visit-product-rates";
import LawnMixSheet from "./LawnMixSheet";
import { VisitRatesContext } from "./useVisitRate";

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

afterEach(cleanup);

const dose = (extra) => ({ dry: false, sqft: 8800, waterGal: 17.6, rate: null, reason: null, required: [], notes: [], skip: null, ...extra });
const MICROS = { id: "m", name: "Micros", verdict: "ok", planned: { amount: 52.8, unit: "fl oz" }, lawnDose: dose({ rate: { ratePer1000: 6, unit: "fl oz", galPer1000: 2 } }) };
const BAG = { id: "b", name: "24-0-11", verdict: "ok", planned: { amount: 18.48, unit: "lb" }, spreader: { text: "Spreader: LESCO #5." }, lawnDose: dose({ dry: true, waterGal: null, required: ["Hold the application if a tropical storm or hurricane is forecast."] }) };
const ARENA = { id: "a", name: "Arena 50 WDG", verdict: "ok", conditional: true, planOption: true, planned: null, lawnDose: dose({ sqft: null, waterGal: null, reason: "Chinch bugs at the edge", rate: { ratePer1000: 0.4, unit: "oz", galPer1000: 4 }, notes: ["Do not water this in."] }) };
const cardWith = (products, extra = {}) => ({ enabled: true, serviceLine: "lawn", serviceId: "visit-1", products, protocol: { procedure: null, addons: [] }, planBlocks: [], ...extra });
const show = (products, { pending, ...extra } = {}) => render(<LawnMixSheet colors={{}} card={cardWith(products, extra)} lawn={{ pending }}><p>Full cards</p></LawnMixSheet>);
// The product's own line: its name, then what to add.
const productLine = (row, name) => { let node = row.getByText(name); while (!/(Add|Spread) /.test(node.textContent)) node = node.parentElement; return node; };
const amountBeside = (row, name) => within(productLine(row, name)).getByText(/^(Add|Spread) /);
const section = (title) => within(screen.getByRole("heading", { name: title }).closest("section"));

describe("the lawn mix sheet", () => {
  it("gives a sprayed product for this lawn, its water, and a full rig tank", () => {
    show([MICROS]);
    const spray = section("Spray the lawn");
    expect(spray.getByText("8,800 sq ft")).toBeInTheDocument();
    expect(spray.getByText("This lawn takes 17.6 gal of water.")).toBeInTheDocument();
    expect(amountBeside(spray, "Micros")).toHaveTextContent("Add 52 fl oz");
    expect(spray.getByText("In a full 110 gal tank: 2 gal + 74 fl oz")).toBeInTheDocument();
    expect(screen.queryByText("Full cards")).toBeNull();
  });

  it("shows a prevention pass on its own, open, and never under a problem", () => {
    const artavia = { ...ARENA, id: "p", name: "Artavia 2 SC", lawnDose: dose({ sqft: null, waterGal: null, reason: "Gray leaf spot prevention", conditions: ["Areas mapped last summer"], rate: { ratePer1000: 0.4, unit: "fl oz", galPer1000: 2 } }) };
    show([artavia, ARENA]);
    const row = section("Prevention");
    expect(amountBeside(row, "Artavia 2 SC")).toBeVisible();
    expect(row.getByText("Gray leaf spot prevention")).toBeVisible();
    expect(row.getByText("Areas mapped last summer")).toBeVisible();
    expect(section("Only if you see it").queryByText("Artavia 2 SC")).toBeNull();
    cleanup();
    show([artavia]);
    expect(screen.queryByRole("heading", { name: "Only if you see it" })).toBeNull();
  });

  it("gives a product for two pests each pest's own rate, and no slider where grubs have only one", () => {
    const steps = [{ label: "Low", ratePer1000: 0.2203 }, { label: "High", ratePer1000: 0.2938 }];
    show([{ ...ARENA, lawnDose: dose({ sqft: null, waterGal: null, reason: "Chinch bugs or grubs, used first", rate: { ratePer1000: 0.2203, unit: "oz", galPer1000: 4 }, rateSteps: steps, grubRatePer1000: 0.2938 }) }]);
    const under = (problem) => { const summary = screen.getByText(problem).closest("summary"); fireEvent.click(summary); return within(summary.closest("details")); };
    const [chinch, grubs] = [under("Chinch bugs"), under("Grubs")];
    expect(amountBeside(chinch, "Arena")).toHaveTextContent("Add 6.2 g");
    expect(chinch.getByRole("slider")).toBeInTheDocument();
    expect(amountBeside(grubs, "Arena")).toHaveTextContent("Add 8.3 g");
    expect(grubs.queryByRole("slider")).toBeNull();
  });

  it("lists fire ant mounds by the ounces of a mound in a month its line names crickets first", () => {
    show([{ ...ARENA, name: "Crosscheck", lawnDose: dose({ sqft: null, waterGal: null, reason: "Small mole crickets on the tunnel areas", conditions: ["Late in the day", "Fire ant mounds only, never the whole lawn"], rate: { ratePer1000: 0.5, unit: "fl oz", galPer1000: 2 }, flOzPerMound: 1 }) }]);
    const mounds = within(screen.getByText("Fire ant mounds").closest("details"));
    expect(mounds.getByText("1 fl oz on each mound")).toBeInTheDocument();
    expect(mounds.queryByText("Late in the day")).toBeNull();
    expect(amountBeside(within(screen.getByText("Mole crickets").closest("details")), "Crosscheck")).toHaveTextContent("Add 1 fl oz");
  });

  it("splits a lawn past one tank into equal fills, never the whole amount in one", () => {
    show([{ ...MICROS, planned: { amount: 600, unit: "fl oz" }, lawnDose: dose({ sqft: 100000, waterGal: 200 }) }]);
    expect(screen.getByText("Fill 100 gal, 2 times. Same amounts each time.")).toBeInTheDocument();
    expect(amountBeside(screen, "Micros")).toHaveTextContent("Add 2 gal + 44 fl oz");
    expect(screen.queryByText(/In a full/)).toBeNull();
  });

  it("a one-time weed visit leads with its mix once, the lawn beside it, and no whole-lawn line", () => {
    const celsius = { ...ARENA, id: "c", name: "Celsius WG", conditional: false, planOption: false, visitMix: true, lawnDose: dose({ sqft: null, waterGal: null, reason: "Weed spots", rate: { ratePer1000: 0.085, unit: "oz", galPer1000: 2 } }) };
    const sold = { treatmentSheet: { title: "Weed mix", note: "Fixture heat note." }, lawnGrass: { grassType: "st_augustine", grassLabel: "St. Augustine", lawnSqft: 4800 } };
    show([celsius, ARENA], sold);
    const mix = section("Weed mix");
    expect(mix.getByText("St. Augustine · 4,800 sq ft")).toBeInTheDocument();
    expect(mix.getByText("Fixture heat note.")).toBeInTheDocument();
    expect(mix.getByRole("button", { name: "1 gal" })).toBeInTheDocument();
    expect(amountBeside(mix, "Celsius")).toHaveTextContent("Add 11.6 g");
    expect(mix.getByText("Measure with: Celsius cup")).toBeInTheDocument();
    expect(screen.getAllByText("Celsius")).toHaveLength(1);
    expect(section("Only if you see it").getByText("Arena")).toBeInTheDocument();
    expect(screen.queryByText("Whole lawn")).toBeNull();
    // Any other visit keeps the sheet it had.
    cleanup();
    show([{ ...celsius, visitMix: undefined }, ARENA], { ...sold, treatmentSheet: null });
    expect(screen.queryByText("Weed mix")).toBeNull();
    expect(screen.getByText("Whole lawn")).toBeInTheDocument();
  });

  it("keeps the part of a gallon a small lawn takes", () => {
    show([{ ...MICROS, planned: { amount: 1.2, unit: "fl oz" }, lawnDose: dose({ sqft: 200, waterGal: 0.4 }) }]);
    expect(screen.getByText("This lawn takes 0.4 gal of water.")).toBeInTheDocument();
  });

  it("does not put products sprayed at different volumes in one tank", () => {
    show([MICROS, { ...MICROS, id: "d", name: "Dimension", lawnDose: dose({ waterGal: 8.8 }) }]);
    expect(screen.getAllByRole("heading", { name: "Spray the lawn" })).toHaveLength(2);
  });

  it("gives a granular in pounds with its spreader setting and what must be true first", () => {
    show([BAG]);
    const spread = section("Spread");
    expect(amountBeside(spread, "24-0-11")).toHaveTextContent("Spread 18.4 lb");
    expect(spread.getByText("Spreader: LESCO #5.")).toBeInTheDocument();
    expect(spread.getByRole("alert")).toHaveTextContent("tropical storm");
  });

  it("gives a spot granule by the area it is spread on, with its dial, and no tank", () => {
    const dylox = { id: "d", name: "Dylox 6.2 G", verdict: "ok", conditional: true, planOption: true, planned: null, spreader: { setting: 14, basis: "label_number", text: "" },
      lawnDose: dose({ dry: true, sqft: null, waterGal: null, reason: "Grubs or mole crickets", rate: { ratePer1000: 3, unit: "lb", galPer1000: null } }) };
    show([dylox], { lawnGrass: { lawnSqft: 6000 } });
    const spots = section("Only if you see it");
    expect(spots.getAllByText("Spread 3 lb")).toHaveLength(2); // under mole crickets and under grubs
    expect(spots.getAllByText("Dial 14. Weigh test at first use.")).toHaveLength(2);
    fireEvent.click(spots.getAllByRole("button", { name: "6,000 sq ft" })[0]);
    expect(spots.getByText("Spread 18 lb")).toBeInTheDocument();
  });

  it("a one-time visit starts on the 110 gal rig for the whole lawn, and keeps the backpacks", () => {
    const celsius = { id: "c", name: "Celsius WG", verdict: "ok", visitMix: true, planned: null, lawnDose: dose({ sqft: null, waterGal: null, reason: "Weed spots", rate: { ratePer1000: 0.1, unit: "fl oz", galPer1000: 2 } }) };
    const suprado = { ...celsius, id: "s", name: "Suprado", visitMix: false, conditional: true, lawnDose: { ...celsius.lawnDose, reason: "Chinch bugs", conditions: ["Backpack spots only, into the thatch"] } };
    const card = { treatmentSheet: { title: "Weed mix", note: null } };
    show([celsius, suprado], { ...card, lawnGrass: { lawnSqft: 6000 } });
    const mix = section("Weed mix");
    expect(mix.getByRole("button", { name: "110 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(mix.getByText("This lawn takes 12 gal of water.")).toBeInTheDocument();
    expect(mix.getByText("Add 0.6 fl oz")).toBeInTheDocument();
    expect(mix.getByText("In a full 110 gal tank: 5.5 fl oz")).toBeInTheDocument();
    expect(section("Only if you see it").getByText("4 gal covers 2,000 sq ft.")).toBeInTheDocument(); // backpack only
    expect(mix.queryByText("Weed spots")).toBeNull(); // it is the whole lawn
    fireEvent.click(mix.getByRole("button", { name: "4 gal" }));
    expect(mix.getByText("Add 0.2 fl oz")).toBeInTheDocument();
    cleanup();
    show([celsius], { ...card, lawnGrass: { lawnSqft: 80000 } });
    expect(section("Weed mix").getByText("Fill 80 gal, 2 times. Same amounts each time.")).toBeInTheDocument();
    expect(section("Weed mix").getByText("Add 4 fl oz")).toBeInTheDocument();
    cleanup();
    const certainty = { ...celsius, name: "Certainty", lawnDose: { ...celsius.lawnDose, rate: { ratePer1000: 0.0373, unit: "oz", galPer1000: 2 } } };
    show([certainty], { ...card, lawnGrass: { lawnSqft: 6000 } });
    expect(section("Weed mix").getByText("Add 6.3 g")).toBeInTheDocument();
    expect(section("Weed mix").getByText("In a full 110 gal tank: 58.1 g")).toBeInTheDocument();
    cleanup();
    show([celsius], card);
    expect(section("Weed mix").getByRole("alert")).toHaveTextContent("No lawn size on file.");
    expect(section("Weed mix").getByText("For a full 110 gal tank.")).toBeInTheDocument();
    cleanup();
    show([suprado]);
    expect(screen.queryByRole("button", { name: "110 gal" })).toBeNull(); // a regular visit's spots
  });

  it("offers Certainty as an add-on to the one-time weed mix, on the mix's own slider", () => {
    const steps = [{ label: "Low", ratePer1000: 0.028 }, { label: "Medium", ratePer1000: 0.0373, note: "Not for sedge." }];
    const spot = (id, name, rate, more) => ({ id, name, verdict: "ok", planned: null, ...more, lawnDose: dose({ sqft: null, waterGal: null, reason: "Weed spots", rate: { ratePer1000: rate, unit: "oz", galPer1000: 2 }, ...more.dose }) });
    const celsius = spot("c", "Celsius WG", 0.085, { visitMix: true, dose: { rateSteps: [{ label: "Low", ratePer1000: 0.057 }, { label: "Medium", ratePer1000: 0.085 }] } });
    const certainty = spot("t", "Certainty Turf Herbicide", 0.028, { visitAddOn: true, conditional: true, planOption: true, dose: { rateSteps: steps } });
    show([celsius, certainty], { treatmentSheet: { title: "Weed mix", note: null }, lawnGrass: { lawnSqft: 6000 } });
    const mix = section("Weed mix");
    const addOn = within(mix.getByText(/^Add-on: /).closest("details"));
    expect(addOn.getByText("Add 6.3 g")).toBeInTheDocument();
    expect(addOn.getByRole("alert", { hidden: true })).toHaveTextContent("Not for sedge.");
    expect(screen.queryByRole("heading", { name: "Only if you see it" })).toBeNull();
    fireEvent.change(mix.getByRole("slider"), { target: { value: "0" } });
    expect(addOn.getByText("Add 4.8 g")).toBeInTheDocument();
  });

  it("slides a bait for its spots, never at the lawn's size", () => {
    const advion = { id: "a", name: "Advion Insect Granule", verdict: "ok", conditional: true, planOption: true, planned: null, spreader: null, line: "bait, not a whole-lawn tool",
      lawnDose: dose({ dry: true, sqft: null, waterGal: null, reason: "Mole crickets", rate: { ratePer1000: 1.15, unit: "lb", galPer1000: null }, rateSteps: [{ label: "Low", ratePer1000: 1.15 }, { label: "Medium", ratePer1000: 2.3 }] }) };
    show([advion], { lawnGrass: { lawnSqft: 6000 } });
    const spots = section("Only if you see it");
    expect(spots.getByText("Spread 1.15 lb")).toBeInTheDocument();
    expect(spots.queryByRole("button", { name: "6,000 sq ft" })).toBeNull();
    fireEvent.change(spots.getByRole("slider"), { target: { value: "1" } });
    expect(spots.getByText("Spread 2.3 lb")).toBeInTheDocument();
  });

  it("says under a spot product how much of its year is used, in red once a warning comes with it", () => {
    const yearUse = (text, alert = null) => ({ text, alert, details: [] });
    show([MICROS, { ...ARENA, yearUse: yearUse("1 of 2 used this year") }, { ...ARENA, id: "c", name: "Certainty", yearUse: yearUse("2 of 2 used", "Yearly limit reached.") }]);
    const spots = section("Only if you see it");
    expect(spots.getByText("1 of 2 used this year")).not.toHaveAttribute("role");
    expect(spots.getByRole("alert")).toHaveTextContent("2 of 2 used. Yearly limit reached.");
    // A warning, never a block: the amount stays.
    expect(amountBeside(spots, "Certainty")).toHaveTextContent(/^Add .*(oz|g)$/);
  });

  it("says a limit that could not be read, and nothing for a product with no yearly limit", () => {
    show([MICROS, { ...ARENA, yearUse: { text: null, alert: "Yearly limit could not be checked.", details: [] } }, { ...ARENA, id: "n", name: "No limit" }]);
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual(["Yearly limit could not be checked."]);
  });

  it("gives a spot product its rate for the picked backpack", () => {
    show([MICROS, ARENA]);
    const spots = section("Only if you see it");
    expect(spots.getByText("Chinch bugs")).toBeInTheDocument();
    expect(amountBeside(spots, "Arena")).toHaveTextContent(`Add ${spotText(ARENA.lawnDose, 4).replace(" in 4 gal", "")}`);
    expect(spots.getByText("4 gal covers 1,000 sq ft.")).toBeInTheDocument();
    fireEvent.click(spots.getByRole("button", { name: "1 gal" }));
    expect(spots.getByText("1 gal covers 250 sq ft.")).toBeInTheDocument();
    expect(amountBeside(spots, "Arena")).toHaveTextContent(`Add ${spotText(ARENA.lawnDose, 1, { bare: true })}`);
    expect(spots.getByText("Do not water this in.")).toBeInTheDocument();
  });

  it("puts products the program mixes together in one row, and others in their own", () => {
    const spot = (id, name, notes, conditions) => ({ ...ARENA, id, name, lawnDose: { ...ARENA.lawnDose, reason: "Weed spots", notes, conditions } });
    show([spot("n", "Surfactant", ["Tank mix with Celsius WG."]), spot("c", "Celsius WG", [], ["Watered turf only"]), spot("v", "Velista", [])]);
    const mix = within(screen.getByText("One mix. 4 gal covers 1,000 sq ft.").parentElement);
    expect(mix.getByText("Celsius")).toBeInTheDocument();
    expect(mix.getByText("Surfactant")).toBeInTheDocument();
    expect(mix.getByText("Watered turf only")).toBeInTheDocument();
    expect(mix.queryByText("Velista")).toBeNull();
    expect(screen.queryByText(/Tank mix with/)).toBeNull();
  });

  it("leaves out a spot product for another grass, unless its line names this one too", () => {
    const rust = { ...ARENA, id: "r", name: "Gravex 20 EW", line: "rust on zoysia", lawnDose: { ...ARENA.lawnDose, reason: "Rust on zoysia" } };
    show([rust, { ...rust, id: "v", name: "Velista", line: "rust on zoysia; leaf spot on bermuda" }], { lawnGrass: { grassType: "bermuda" } });
    expect(screen.queryByText("Gravex 20 EW")).toBeNull();
    expect(screen.getByText("Velista")).toBeInTheDocument();
    cleanup();
    const otherUses = { ...ARENA.lawnDose, conditions: ["Water in within 4 hours", "Rust on zoysia, 0.3 oz per 1,000 sq ft"] };
    show([{ ...ARENA, lawnDose: otherUses }], { lawnGrass: { grassType: "st_augustine" } });
    expect(screen.getByText("Water in within 4 hours")).toBeInTheDocument();
    expect(screen.queryByText(/Rust on zoysia/)).toBeNull();
    cleanup();
    show([rust], { lawnGrass: { grassType: "mixed" } });
    expect(screen.getByText("Gravex 20 EW")).toBeInTheDocument();
  });

  it("says a held product is off today, and a scout visit has nothing for the whole lawn", () => {
    show([{ ...BAG, planned: null, lawnDose: dose({ dry: true, skip: "An application limit is reached." }) }]);
    expect(section("Skip today").getByText("An application limit is reached.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Spread" })).toBeNull();
    cleanup();
    show([ARENA]);
    expect(screen.getByText("Nothing today. Look the lawn over and treat spots only.")).toBeInTheDocument();
    cleanup();
    show([ARENA], { planBlocks: [{ code: "missing_turf_profile", message: "No profile" }] });
    expect(screen.queryByText(/Nothing today/)).toBeNull();
  });

  it("shows no amount while a tick is re-read, and leaves other visits' cards as they were", () => {
    show([MICROS], { pending: true });
    expect(screen.getByRole("status")).toHaveTextContent("Checking the amounts");
    expect(screen.queryByText("Micros")).toBeNull();
    cleanup();
    show([{ id: "x", name: "Pest product" }]);
    expect(screen.getByText("Full cards")).toBeInTheDocument();
  });

  it("sends Waves AI the same water and spot rates", () => {
    const [micros, arena] = visitProtocolForAsk(cardWith([MICROS, ARENA])).products;
    expect(micros).toMatchObject({ lawn_sqft: 8800, water_gal: 17.6 });
    expect(arena).toMatchObject({ for: "Chinch bugs at the edge", spot_coverage: "1 gal covers 250 sq ft", spot_rate: [spotText(ARENA.lawnDose, 1), spotText(ARENA.lawnDose, 4)] });
  });

  it("never rounds over the plan, and reads a surfactant as its share of the tank", () => {
    expect(amountText({ amount: 0.129, unit: "lb" })).toBe("0.12 lb");
    expect(amountText({ amount: 256, unit: "fl oz" })).toBe("2 gal");
    expect(spotText({ rate: { percent: 0.25 } }, 4)).toBe("1.28 fl oz in 4 gal");
    expect(coversText({ rate: { ratePer1000: 0.085, unit: "oz", galPer1000: 2 } }, 4)).toBe("4 gal covers 2,000 sq ft");
    expect(coversText({ dry: true, rate: { ratePer1000: 3, unit: "lb" } }, 4)).toBeNull();
    expect(spotText({ dry: true, rate: { ratePer1000: 3, unit: "lb" } }, 4)).toBe("3 lb per 1,000 sq ft");
  });
});

describe("the yearly limit beside a slider", () => {
  const steps = [["Low", 0.028], ["Medium", 0.0367], ["High", 0.0459]].map(([label, ratePer1000]) => ({ label, ratePer1000 }));
  const CERTAINTY = { id: "c", name: "Certainty Turf Herbicide", verdict: "ok", conditional: true, planOption: true, planned: null, yearUse: { text: "0.056 of 0.0573 oz used", alert: null, details: [] },
    lawnDose: dose({ sqft: null, waterGal: null, reason: "Sedge", rate: { ratePer1000: 0.028, unit: "oz", galPer1000: 1 }, rateSteps: steps }) };
  const asks = () => adminFetch.mock.calls.map(([path]) => path).filter((path) => path.includes("/year-use"));

  it("is asked again at the strength picked, and the card's own answer is kept at the program's rate", async () => {
    localStorage.clear();
    adminFetch.mockReset().mockResolvedValue({ ok: true, json: async () => ({ yearUse: { text: "0.0739 of 0.0573 oz used", alert: "Over the yearly limit.", details: [] } }) });
    render(<VisitRatesContext.Provider value="v-year"><LawnMixSheet colors={{}} card={cardWith([CERTAINTY])} lawn={{}} /></VisitRatesContext.Provider>);
    expect(screen.getByText("0.056 of 0.0573 oz used")).toBeInTheDocument();
    expect(asks()).toEqual([]);
    fireEvent.change(screen.getByRole("slider", { hidden: true }), { target: { value: "2" } });
    expect(screen.queryByText("0.056 of 0.0573 oz used")).toBeNull();
    expect(await screen.findByText(/Over the yearly limit/)).toHaveAttribute("role", "alert");
    expect(asks()).toEqual(["/admin/schedule/v-year/year-use?productId=c&rate=0.0459&unit=oz"]);
    fireEvent.change(screen.getByRole("slider", { hidden: true }), { target: { value: "0" } });
    expect(screen.getByText("0.056 of 0.0573 oz used")).toBeInTheDocument();
    expect(screen.queryByText(/Over the yearly limit/)).toBeNull();
  });

  it("says so when the limit cannot be read at that strength", async () => {
    localStorage.clear();
    adminFetch.mockReset().mockRejectedValue(new Error("offline"));
    render(<VisitRatesContext.Provider value="v-off"><LawnMixSheet colors={{}} card={cardWith([CERTAINTY])} lawn={{}} /></VisitRatesContext.Provider>);
    fireEvent.change(screen.getByRole("slider", { hidden: true }), { target: { value: "1" } });
    expect(await screen.findByText("Yearly limit could not be checked.")).toBeInTheDocument();
  });
});

describe("what goes in the Celsius tank", () => {
  const named = (name, reason) => ({ id: name, name, lawnDose: { reason, notes: name === "Celsius WG" ? [] : ["Tank mix with Celsius WG."], conditions: [] } });
  const mixNames = (products) => spotMixes(products).map((mix) => mix.map(({ name }) => name));

  it("is the surfactant, which names no weed; Certainty, for sedge, stands on its own", () => {
    expect(mixNames([named("Celsius WG", "weed spots"), named("Certainty Turf Herbicide", "only where you see sedge or kyllinga or crowfootgrass"), named("LESCO 90/10 Nonionic Surfactant", null)]))
      .toEqual([["Celsius WG", "LESCO 90/10 Nonionic Surfactant"], ["Certainty Turf Herbicide"]]);
  });

  it("keeps a product for the same weeds in the mix", () => {
    expect(mixNames([named("Celsius WG", "weed spots"), named("Certainty Turf Herbicide", "weed spots")])).toEqual([["Celsius WG", "Certainty Turf Herbicide"]]);
  });
});
