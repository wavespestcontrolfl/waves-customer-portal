// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import protocols from "../../../../server/config/protocols.json";
import { PEST_TANK_TIERS } from "../../lib/fast-complete-dosage";
import { fillAmounts, tankFills } from "../../lib/pest-tank-plan";
import { visitProtocolForAsk } from "../../lib/visit-product-rates";
import PestMixSheet, { usePickedTank } from "./PestMixSheet";

afterEach(cleanup);

const rowsOf = (visit) => protocols.pest.visits.find((v) => v.visit === visit).mixRates.map((row) => ({ ...row, productId: row.product }));
const HOUSE = rowsOf(1);
const cardWith = ({ mixRates = HOUSE, addons = [], products = [], ...extra } = {}) => ({
  enabled: true, serviceLine: "pest", serviceId: "visit-1",
  products: [...mixRates.map((row) => ({ id: row.product, name: row.product, verdict: "ok" })), ...products],
  protocol: { procedure: { mixRates }, addons },
  pestSizing: { homeSqft: 2350, linearFtPerimeter: 220, taurusYearly: { eligible: true, count: 1 } },
  ...extra,
});
function Panel({ card }) {
  const { picked, onPick } = usePickedTank({ id: card.serviceId });
  return <><PestMixSheet colors={{}} card={card} picked={picked} onPick={onPick}><p>Full cards</p></PestMixSheet><output>{JSON.stringify(visitProtocolForAsk(card, false, picked).outside_tank)}</output></>;
}
const show = (card) => render(<Panel card={card} />);
const section = (title) => within(screen.getByRole("heading", { name: title }).closest("section"));
const amount = (name) => section("Outside tank").getByText(name).nextSibling.textContent;

describe("the pest mix sheet", () => {
  it("opens on the home's own tank with each amount worked out", () => {
    show(cardWith());
    const tank = section("Outside tank");
    expect(tank.getByText("Home 2,350 sq ft")).toBeInTheDocument();
    expect(tank.getByRole("button", { name: "4 gal" })).toHaveAttribute("aria-pressed", "true");
    expect(tank.getByText("Fill 4 gal once.")).toBeInTheDocument();
    expect(amount("LESCO Crosscheck Plus")).toBe("2.5 fl oz");
    expect(amount("Taurus SC")).toBe("1.6 fl oz");
    expect(amount("LESCO 90/10 Nonionic Surfactant")).toBe("1½ tsp");
    expect(tank.queryByText("Atticus Antapex WSG")).toBeNull();
    expect(screen.queryByText("Full cards")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Limits, labels/ }));
    expect(screen.getByText("Full cards")).toBeInTheDocument();
  });

  it("splits a bigger home into fills, never a double dose in one tank", () => {
    show(cardWith({ pestSizing: { homeSqft: 5200, taurusYearly: { eligible: true } } }));
    expect(screen.getByText("Fill 4 gal twice. Same amounts each time.")).toBeInTheDocument();
    expect(amount("Taurus SC")).toBe("1.6 fl oz");
    fireEvent.click(section("Outside tank").getByRole("button", { name: "6 gal" }));
    expect(screen.getByText("Fill 4 gal, then 2 gal.")).toBeInTheDocument();
    expect(amount("LESCO Crosscheck Plus")).toBe("2.5 fl oz");
    expect(section("Outside tank").getByText("then 1.25 fl oz")).toBeInTheDocument();
  });

  it("leaves Taurus out at its yearly limit, or when the count is not known", () => {
    show(cardWith({ pestSizing: { homeSqft: 2350, taurusYearly: { eligible: false, count: 4 } } }));
    expect(section("Skip today").getByText("Skip Taurus: yearly label limit reached (4 this year).")).toBeInTheDocument();
    expect(section("Outside tank").queryByText("Taurus SC")).toBeNull();
    cleanup();
    show(cardWith({ pestSizing: undefined }));
    expect(section("Outside tank").getByText("Home size not on file")).toBeInTheDocument();
    expect(section("Skip today").getByText(/count is unavailable/)).toBeInTheDocument();
  });

  it("gives the inside ant mix only as a spot treatment", () => {
    show(cardWith());
    const seen = section("Only if you see it");
    expect(seen.getByText("10 g in 1 gal")).toBeInTheDocument();
    expect(seen.getByRole("alert")).toHaveTextContent("Not for Pharaoh ants");
    fireEvent.click(seen.getByRole("button", { name: "4 gal" }));
    expect(seen.getByText("40 g in 4 gal")).toBeInTheDocument();
  });

  it("keeps an added service's own rate for a product that is also in the tank", () => {
    const tick = { name: "Tick Treatment", serviceKey: "tick", procedure: { mixRates: rowsOf(4) } };
    show(cardWith({ addons: [tick] }));
    expect(section("Added services").getByText(/4 fl oz in 4 gal/)).toBeInTheDocument();
    expect(amount("LESCO Crosscheck Plus")).toBe("2.5 fl oz");
  });

  it("shows a tank product's warning beside its amount", () => {
    show(cardWith({ mixRates: HOUSE.map((row) => (row.product === "Taurus SC" ? { ...row, labelWarning: "Label rate not yet verified" } : row)) }));
    expect(section("Outside tank").getByRole("alert")).toHaveTextContent("Label rate not yet verified");
  });

  it("leaves every other card as it was", () => {
    for (const card of [cardWith({ mixRates: rowsOf(4) }), cardWith({ mixRates: rowsOf(3) }), cardWith({ serviceLine: "lawn" })]) {
      show(card);
      expect(screen.getByText("Full cards")).toBeInTheDocument();
      expect(screen.queryByRole("heading")).toBeNull();
      cleanup();
    }
  });

  it("puts in what the close-out records for the same tank", () => {
    const keys = { "Taurus SC": "taurus", "LESCO Crosscheck Plus": "crosscheck", "LESCO 90/10 Nonionic Surfactant": "surfactant" };
    for (const tier of PEST_TANK_TIERS) {
      expect(tankFills(tier.gal).reduce((sum, fill) => sum + fill, 0)).toBe(tier.gal);
      for (const row of HOUSE.filter((r) => keys[r.product])) expect(Math.abs(row.perGallon.amount * tier.gal - tier[keys[row.product]])).toBeLessThan(0.03);
    }
    expect(fillAmounts(HOUSE[0], 8)).toEqual(["2.5 fl oz", "2.5 fl oz"]);
  });

  it("tells Waves AI the tank the technician picked", () => {
    const view = show(cardWith({ pestSizing: { homeSqft: 5200, taurusYearly: { eligible: true } } }));
    const asked = () => JSON.parse(screen.getByRole("status").textContent);
    expect(asked()).toMatchObject({ gallons: 8, fills_gal: [4, 4], sized_from: "Home 5,200 sq ft" });
    fireEvent.click(section("Outside tank").getByRole("button", { name: "3 gal" }));
    expect(asked()).toMatchObject({ gallons: 3, fills_gal: [3], sized_from: "Picked by the technician" });
    expect(asked().mix[1].amount_each_fill).toEqual([amount("Taurus SC")]);
    view.rerender(<Panel card={cardWith({ serviceId: "visit-2", pestSizing: { homeSqft: 2350, taurusYearly: { eligible: true } } })} />);
    expect(asked()).toMatchObject({ gallons: 4, sized_from: "Home 2,350 sq ft" });
  });

  it("tells Waves AI the same tank", () => {
    expect(visitProtocolForAsk(cardWith({ pestSizing: { homeSqft: 3000, taurusYearly: { eligible: false, count: 4 } } })).outside_tank).toMatchObject({
      gallons: 6, fills_gal: [4, 2], skip_today: [{ name: "Taurus SC" }], mix: [{ product: "LESCO Crosscheck Plus", amount_each_fill: ["2.5 fl oz", "1.25 fl oz"] }, {}],
    });
    expect(visitProtocolForAsk(cardWith({ mixRates: rowsOf(3) })).outside_tank).toBeUndefined();
  });
});
