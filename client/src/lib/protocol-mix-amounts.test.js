import { describe, it, expect } from "vitest";
import { formatMixAmount, mixTable } from "./protocol-mix-amounts";
import protocols from "../../../server/config/protocols.json";

describe("protocol mix amounts", () => {
  it("multiplies one per-gallon rate into each sprayer", () => {
    const { rows, columns } = mixTable([
      { product: "LESCO Crosscheck Plus", where: "Outside", perGallon: { amount: 0.625, unit: "fl oz" }, sprayers: ["bg_1_gal", "flowzone_4_gal"] },
    ]);
    expect(columns.map((c) => c.key)).toEqual(["bg_1_gal", "flowzone_4_gal"]);
    expect(rows[0].amounts.bg_1_gal).toBe("0.625 fl oz (18.5 mL)");
    expect(rows[0].amounts.flowzone_4_gal).toBe("2.5 fl oz");
  });

  it("scales per-gallon rates by gallons picked, showing mL under 1 fl oz and both ends of a rate band", () => {
    expect(formatMixAmount(0.625, "fl oz", undefined, 1)).toBe("0.625 fl oz (18.5 mL)");
    expect(formatMixAmount(0.625, "fl oz", undefined, 2)).toBe("1.25 fl oz");
    expect(formatMixAmount(0.625, "fl oz", undefined, 3)).toBe("1.88 fl oz");
    expect(formatMixAmount(0.625, "fl oz", undefined, 4)).toBe("2.5 fl oz");
    expect(formatMixAmount(0.4, "fl oz", undefined, 2)).toBe("0.8 fl oz (23.7 mL)");
    expect(formatMixAmount(0.4, "fl oz", undefined, 3)).toBe("1.2 fl oz");
    expect(formatMixAmount(10, "g", 30, 1)).toBe("10 to 30 g");
    expect(formatMixAmount(10, "g", 30, 4)).toBe("40 to 120 g");
    expect(formatMixAmount(10, "g", 30, 100)).toBe("1 to 3 kg");
    expect(formatMixAmount(0.625, "fl oz", undefined, 0)).toBe("");
  });

  it("shows a label band and large units", () => {
    expect(formatMixAmount(10, "g", 30)).toBe("10 to 30 g");
    expect(formatMixAmount(500, "g", 1500)).toBe("0.5 to 1.5 kg");
    expect(formatMixAmount(0.66, "fl oz")).toBe("0.66 fl oz (19.5 mL)");
    expect(formatMixAmount(1000, "g")).toBe("1 kg");
    expect(formatMixAmount(80, "fl oz")).toBe("80 fl oz");
    expect(formatMixAmount(6400, "fl oz")).toBe("50 gal");
  });

  it("gives a placement row no tank amount", () => {
    const { rows, columns } = mixTable([{ product: "Gel", where: "Hinges", dose: "0.5 g per spot" }]);
    expect(columns).toEqual([]);
    expect(rows[0].amounts).toEqual({});
  });

  it("pins the live card rates", () => {
    const visit = (program, num) => protocols[program].visits.find((v) => v.visit === num);
    const amounts = (program, num, product) =>
      mixTable(visit(program, num).mixRates).rows.find((row) => row.product === product).amounts;
    expect(amounts("pest", 1, "LESCO Crosscheck Plus").flowzone_4_gal).toBe("2.5 fl oz");
    expect(amounts("pest", 1, "Taurus SC").flowzone_4_gal).toBe("1.6 fl oz");
    expect(amounts("pest", 1, "Atticus Antapex WSG").bg_1_gal).toBe("10 g");
    expect(amounts("cockroach", 1, "Gentrol IGR")).toEqual({ bg_1_gal: "1 fl oz" });
    expect(amounts("cockroach", 1, "Tekko Pro IGR")).toEqual({ bg_1_gal: "2 fl oz" });
    expect(amounts("mosquito", 1, "Suspend Polyzone")).toEqual({ mist_blower_3_7_gal: "4.07 fl oz" });
    expect(amounts("mosquito", 1, "Tekko Pro IGR").mist_blower_3_7_gal).toBe("3.7 fl oz");
    expect(amounts("mosquito", 4, "LESCO Crosscheck Plus")).toEqual({ mist_blower_3_7_gal: "1.22 fl oz" });
    expect(amounts("area_addon", 5, "Roundup QuikPro SC").bg_1_gal).toBe("16 fl oz");
    expect(amounts("area_addon", 5, "Roundup QuikPro SC").flowzone_4_gal).toBe("64 fl oz");
    expect(amounts("flea", 1, "Tekko Pro IGR").bg_1_gal).toBe("0.66 fl oz (19.5 mL)");
    // The Termidor label prints its own 100-gallon batch (78 fl oz), so the termite rows carry no computed rig column.
    expect(amounts("termite", 3, "Termidor SC").rig_100_gal).toBeUndefined();
    // Trenching takes tens of gallons: the backpack for a small stretch, else Tank #2.
    expect(amounts("termite", 3, "Termidor SC")).toEqual({ flowzone_4_gal: "3.2 fl oz", tank_110_2: "88 fl oz" });
    // A pre-treat goes out of Tank #2 only: a full 110 gallons.
    expect(amounts("termite", 7, "Termidor SC")).toEqual({ tank_110_2: "88 fl oz" });
    expect(amounts("termite", 7, "Taurus SC")).toEqual({ tank_110_2: "88 fl oz" });
  });
});
