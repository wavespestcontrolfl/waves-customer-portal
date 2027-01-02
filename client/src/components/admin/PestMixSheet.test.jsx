// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import protocols from "../../../../server/config/protocols.json";
import { pestTankPatches } from "../../lib/fast-complete-dosage";
import { fillAmounts } from "../../lib/pest-tank-plan";
import { pestTanks, pickedFeetByStop, shownFeetByStop } from "../../lib/pest-tanks";
import { visitProtocolForAsk } from "../../lib/visit-product-rates";
import PestMixSheet, { usePickedHomeFeet } from "./PestMixSheet";

afterEach(() => { cleanup(); pickedFeetByStop.clear(); shownFeetByStop.clear(); });

const rowsOf = (visit) => protocols.pest.visits.find((v) => v.visit === visit).mixRates.map((row) => ({ ...row, productId: row.product }));
// As the visit card sends it once Navigator is in stock (server pest-tank-sizing.js).
const HOUSE = rowsOf(1).map((row) => (row.product === "Taurus SC" ? { ...row, product: "Navigator SC", productId: "Navigator SC" } : row));
const cardWith = ({ mixRates = HOUSE, addons = [], products = [], ...extra } = {}) => ({
  enabled: true, serviceLine: "pest", serviceId: "visit-1",
  products: [...mixRates.map((row) => ({ id: row.product, name: row.product, verdict: "ok" })), ...products],
  protocol: { procedure: { mixRates }, addons },
  pestSizing: { homeSqft: 2350, linearFtPerimeter: 220, taurusYearly: { eligible: true, eligibleHigh: true, count: 1 } },
  ...extra,
});
function Panel({ card, save = async () => ({}) }) {
  const { picked, onPick, kept } = usePickedHomeFeet({ id: card.serviceId }, save);
  return <><PestMixSheet colors={{}} card={card} picked={picked} onPick={onPick} kept={kept}><p>Full cards</p></PestMixSheet><output>{JSON.stringify(visitProtocolForAsk(card, false, picked).outside_tanks)}</output></>;
}
const show = (card) => render(<Panel card={card} />);
const section = (title) => within(screen.getByRole("heading", { name: title }).closest("section"));
const TAURUS = "1. Foundation", CROSSCHECK = "2. Crosscheck";
// The product's own line: its name, then what to add.
const amount = (title, name) => {
  let node = section(title).getAllByText(name).at(-1);
  while (!/Add /.test(node.textContent)) node = node.parentElement;
  return within(node).getByText(/^Add /).textContent;
};
const heading = () => screen.getAllByRole("heading").map((node) => node.textContent);

describe("the pest mix sheet", () => {
  it("opens on the home's two tanks, the foundation first, each with its own fill and amounts", () => {
    show(cardWith());
    expect(heading().slice(0, 2)).toEqual([TAURUS, CROSSCHECK]);
    const first = section(TAURUS), second = section(CROSSCHECK);
    expect(first.getByText("Home 2,350 sq ft · 220 ft around")).toBeInTheDocument();
    expect(first.getByRole("button", { name: "220 ft" })).toHaveAttribute("aria-pressed", "true");
    expect(first.getByText("Fill ½ gal once.")).toBeInTheDocument();
    expect(first.queryByText(/Rinse/)).toBeNull();
    expect(amount(TAURUS, "Navigator")).toBe("Add 0.4 fl oz");
    expect(first.queryByText("Crosscheck")).toBeNull();
    expect(second.getByText("Rinse the tank or switch tanks.")).toBeInTheDocument();
    expect(second.getByText("Fill 1¾ gal once.")).toBeInTheDocument();
    expect(second.getByText(/6 ft band.*Trelona/)).toBeInTheDocument();
    expect(amount(CROSSCHECK, "Crosscheck")).toBe("Add 1.09 fl oz");
    expect(amount(CROSSCHECK, "90/10 Surfactant")).toBe("Add 0.11 fl oz");
    expect(second.queryByText("Navigator")).toBeNull();
    expect(second.queryByText("Antapex")).toBeNull();
    expect(screen.queryByText("Full cards")).toBeNull();
  });

  it("mixes Crosscheck weaker for a sprayer over the label, says why, and Waves AI and the close-out get the same amount", () => {
    const pestBand = { status: "tested", galPer1000: 2, crosscheckPerGal: 0.5, lowered: true, note: "Crosscheck is mixed weaker." };
    const mixRates = HOUSE.map((row) => (row.epa === "10404-120" ? { ...row, perGallon: { ...row.perGallon, amount: 0.5 } } : row));
    show(cardWith({ mixRates, pestSizing: { linearFtPerimeter: 220, pestBand, taurusYearly: { eligible: true, eligibleHigh: true } } }));
    expect(section(CROSSCHECK).getByText("Fill 2½ gal once.")).toBeInTheDocument();
    expect(section(CROSSCHECK).getByText("Crosscheck is mixed weaker.")).toBeInTheDocument();
    expect(amount(CROSSCHECK, "Crosscheck")).toBe("Add 1.25 fl oz");
    expect(section(TAURUS).queryByText(/mixed weaker/)).toBeNull();
    expect(screen.getByText(/"sprayer":"Crosscheck is mixed weaker."/)).toBeInTheDocument();
    const row = { productId: "x", name: "LESCO Crosscheck Plus" };
    expect(pestTankPatches([row], 220, pestBand).x).toMatchObject({ totalAmount: "1.25", rateInput: "0.5", plannedGallons: 2.5 });
  });

  describe("a tapped size is kept for the home", () => {
    const tap = (feet) => fireEvent.click(section(TAURUS).getByRole("button", { name: `${feet} ft` }));

    it("saves a size that corrects the one on file, and the first size back after it, never the one already on file", async () => {
      const save = vi.fn(async () => ({}));
      render(<Panel card={cardWith()} save={save} />);
      tap(220);
      expect(save).not.toHaveBeenCalled();
      expect(screen.queryByText("Size saved for this home.")).toBeNull();
      cleanup(); pickedFeetByStop.clear();
      render(<Panel card={cardWith()} save={save} />);
      tap(300);
      expect(await screen.findByText("Size saved for this home.")).toBeInTheDocument();
      tap(220);
      await vi.waitFor(() => expect(save.mock.calls).toEqual([["visit-1", 300], ["visit-1", 220]]));
    });

    it("saves any size when none is on file, the typical one too", async () => {
      const save = vi.fn(async () => ({}));
      render(<Panel card={cardWith({ pestSizing: { taurusYearly: { eligible: true, eligibleHigh: true } } })} save={save} />);
      tap(240);
      await vi.waitFor(() => expect(save.mock.calls).toEqual([["visit-1", 240]]));
    });

    it("keeps the order when the tab is closed and opened again before the first save is done", async () => {
      const waiting = [];
      const save = vi.fn(() => new Promise((resolve) => { waiting.push(resolve); }));
      render(<Panel card={cardWith()} save={save} />);
      tap(300);
      await vi.waitFor(() => expect(save.mock.calls).toEqual([["visit-1", 300]]));
      cleanup();
      render(<Panel card={cardWith()} save={save} />);
      tap(400);
      await Promise.resolve();
      expect(save).toHaveBeenCalledTimes(1);
      waiting[0]({});
      await vi.waitFor(() => expect(save.mock.calls).toEqual([["visit-1", 300], ["visit-1", 400]]));
      expect(screen.queryByText("Size saved for this home.")).toBeNull();
      waiting[1]({});
      expect(await screen.findByText("Size saved for this home.")).toBeInTheDocument();
    });

    it("still sizes this visit when the save fails, and says so", async () => {
      render(<Panel card={cardWith()} save={async () => { throw new Error("offline"); }} />);
      tap(300);
      expect(await screen.findByText("Size used for this visit. It was not saved for next time.")).toBeInTheDocument();
      expect(section(CROSSCHECK).getByText("Fill 2½ gal once.")).toBeInTheDocument();
    });
  });

  describe("the way around the pool cage", () => {
    // Its own stop each time: a stop remembers that a size was saved for it.
    const withCage = (serviceId, linearFtWithCage = 318) => cardWith({ serviceId, pestSizing: { linearFtPerimeter: 260, linearFtWithCage, taurusYearly: { eligible: true, eligibleHigh: true } } });
    const cage = () => section(TAURUS).queryByRole("button", { name: "320 ft with the pool cage" });
    const tap = (feet) => fireEvent.click(section(TAURUS).getByRole("button", { name: `${feet} ft` }));

    it("is one tap when the county drew a cage, for this visit only: never saved, and neither is the home's own size tapped after it", async () => {
      const save = vi.fn(async () => ({}));
      render(<Panel card={withCage("cage-1")} save={save} />);
      expect(cage()).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(cage());
      expect(cage()).toHaveAttribute("aria-pressed", "true");
      expect(section(CROSSCHECK).getByText("Fill 2¾ gal once.")).toBeInTheDocument();
      expect(screen.getByText("Used for this visit only.")).toBeInTheDocument();
      expect(pickedFeetByStop.get("cage-1")).toBe(320);
      tap(260);
      expect(section(CROSSCHECK).getByText("Fill 2¼ gal once.")).toBeInTheDocument();
      expect(screen.queryByText("Used for this visit only.")).toBeNull();
      await Promise.resolve();
      expect(save).not.toHaveBeenCalled();
    });

    it("leaves a real correction to be put back after it", async () => {
      const save = vi.fn(async () => ({}));
      render(<Panel card={withCage("cage-2")} save={save} />);
      tap(200);
      fireEvent.click(cage());
      tap(260);
      await vi.waitFor(() => expect(save.mock.calls).toEqual([["cage-2", 200], ["cage-2", 260]]));
    });

    it("is not offered with no cage, or one that adds nothing", () => {
      for (const feet of [null, 250, 261]) {
        show(withCage("cage-3", feet));
        expect(screen.queryByRole("button", { name: /pool cage/ })).toBeNull();
        cleanup();
      }
    });
  });

  it("splits a bigger home into fills, never a double dose in one tank", () => {
    show(cardWith({ pestSizing: { linearFtPerimeter: 500, taurusYearly: { eligible: true, eligibleHigh: true } } }));
    expect(section(TAURUS).getByText("Fill 1½ gal once.")).toBeInTheDocument();
    expect(section(CROSSCHECK).getByText("Fill 4 gal, then ½ gal.")).toBeInTheDocument();
    expect(amount(CROSSCHECK, "Crosscheck")).toBe("Add 2.5 fl oz");
    expect(section(CROSSCHECK).getByText("then 0.31 fl oz")).toBeInTheDocument();
    fireEvent.click(section(TAURUS).getByRole("button", { name: "300 ft" }));
    expect(section(CROSSCHECK).getByText("Fill 2½ gal once.")).toBeInTheDocument();
  });

  it("fills a very large job as many times as it takes", () => {
    show(cardWith({ pestSizing: { linearFtPerimeter: 1000, taurusYearly: { eligible: true, eligibleHigh: true } } }));
    expect(section(CROSSCHECK).getByText("Fill 4 gal twice, then 1 gal.")).toBeInTheDocument();
  });

  it("leaves the foundation tank and the rinse out at its yearly limit, or when the count is not known", () => {
    show(cardWith({ pestSizing: { homeSqft: 2350, taurusYearly: { eligible: true, eligibleHigh: false, count: 2 } } }));
    expect(section("Skip today").getByText("Skip Navigator and Taurus: yearly label limit reached (2 this year).")).toBeInTheDocument();
    expect(heading()[0]).toBe("Crosscheck");
    expect(screen.queryByText(/Rinse/)).toBeNull();
    cleanup();
    show(cardWith({ pestSizing: undefined }));
    expect(section("Crosscheck").getByText("Home size not on file")).toBeInTheDocument();
    expect(section("Skip today").getByText("Skip Navigator and Taurus: yearly count unavailable.")).toBeInTheDocument();
  });

  it("gives the inside ant mix only as a spot treatment, in the 1 gal sprayer", () => {
    show(cardWith());
    const seen = section("Only if you see it");
    expect(seen.getByText("Add 10 g in 1 gal")).toBeInTheDocument();
    expect(seen.getByRole("alert")).toHaveTextContent("Not for Pharaoh ants");
    expect(seen.queryByText(/4 gal/)).toBeNull();
  });

  it("keeps an added service's own rate for a product that is also in the tank", () => {
    const tick = { name: "Tick Treatment", serviceKey: "tick", procedure: { mixRates: rowsOf(4) } };
    show(cardWith({ addons: [tick] }));
    expect(section("Added services").getByText("2 fl oz in 4 gal")).toBeInTheDocument();
    expect(amount(CROSSCHECK, "Crosscheck")).toBe("Add 1.09 fl oz");
  });

  it("shows a tank product's warning beside its amount", () => {
    show(cardWith({ mixRates: HOUSE.map((row) => (row.product === "Navigator SC" ? { ...row, labelWarning: "Label rate not yet verified" } : row)) }));
    expect(section(TAURUS).getByRole("alert")).toHaveTextContent("Label rate not yet verified");
  });

  it("leaves every other card as it was", () => {
    for (const card of [cardWith({ mixRates: rowsOf(4) }), cardWith({ mixRates: rowsOf(3) }), cardWith({ serviceLine: "lawn" })]) {
      show(card);
      expect(screen.getByText("Full cards")).toBeInTheDocument();
      expect(screen.queryByRole("heading")).toBeNull();
      cleanup();
    }
  });

  it("keeps the picked size for this stop's close-out, and never for another stop", () => {
    show(cardWith());
    expect(shownFeetByStop.get("visit-1")).toBe(220); // the home's own, before any tap
    fireEvent.click(section(TAURUS).getByRole("button", { name: "400 ft" }));
    expect(shownFeetByStop.get("visit-1")).toBe(400);
    expect(shownFeetByStop.has("visit-2")).toBe(false);
    cleanup();
    show(cardWith());
    expect(section(TAURUS).getByRole("button", { name: "400 ft" })).toHaveAttribute("aria-pressed", "true");
  });

  it("has the close-out record what the tab tells the technician to measure", () => {
    const [crosscheck, taurus, surfactant] = HOUSE;
    const rows = [["t", taurus], ["c", crosscheck], ["s", surfactant]].map(([productId, row]) => ({ productId, name: row.product, active: true, amountUnit: "fl_oz" }));
    for (const feet of [150, 200, 220, 300, 400]) {
      const tanks = pestTanks(feet);
      const recorded = pestTankPatches(rows, feet);
      // Said to the hundredth, saved to three decimals.
      const gap = (id, row, gallons) => Math.abs(Number(recorded[id].totalAmount) - parseFloat(fillAmounts(row, gallons)[0]));
      expect(fillAmounts(taurus, tanks.taurusGal)[0]).toMatch(/ fl oz$/);
      expect(gap("t", taurus, tanks.taurusGal)).toBeLessThanOrEqual(0.0051);
      expect(gap("c", crosscheck, tanks.crosscheckGal)).toBeLessThanOrEqual(0.0051);
      expect(gap("s", surfactant, tanks.crosscheckGal)).toBeLessThanOrEqual(0.0051);
    }
  });

  it("tells Waves AI the same two tanks, and the size the technician picked", () => {
    const view = show(cardWith());
    const asked = () => JSON.parse(screen.getByRole("status").textContent);
    expect(asked()).toMatchObject({
      sized_from: "Home 2,350 sq ft · 220 ft around",
      steps: [
        { tank: "Foundation", rinse_or_switch_tanks_first: false, gallons: 0.5, fills_gal: [0.5], mix: [{ product: "Navigator SC", amount_each_fill: ["0.4 fl oz"] }] },
        { tank: "Crosscheck", rinse_or_switch_tanks_first: true, gallons: 1.75, mix: [{ product: "LESCO Crosscheck Plus" }, {}] },
      ],
    });
    fireEvent.click(section(TAURUS).getByRole("button", { name: "400 ft" }));
    expect(asked()).toMatchObject({ sized_from: "400 ft around, picked by the technician", steps: [{ gallons: 1.25 }, { gallons: 3.5 }] });
    view.rerender(<Panel card={cardWith({ serviceId: "visit-2" })} />);
    expect(asked().sized_from).toBe("Home 2,350 sq ft · 220 ft around");
  });

  it("tells Waves AI when the foundation is skipped, and sends no tank on another card", () => {
    const { outside_tanks: tanks } = visitProtocolForAsk(cardWith({ pestSizing: { homeSqft: 3000, taurusYearly: { eligible: true, eligibleHigh: false, count: 2 } } }));
    expect(tanks).toMatchObject({ steps: [{ tank: "Crosscheck", rinse_or_switch_tanks_first: false }], skip_today: [{ name: "Navigator SC" }] });
    expect(visitProtocolForAsk(cardWith({ mixRates: rowsOf(3) })).outside_tanks).toBeUndefined();
  });
});
