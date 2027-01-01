import { describe, expect, it } from "vitest";
import { inventoryRowName } from "./inventory-row-names";

describe("inventoryRowName", () => {
  it.each([
    ["a listed supply", { name: "Rhodes American steel wool, grade #2" }, "Steel wool, grade 2", "Rhodes American"],
    ["a uniform", { name: "Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)" }, "Long-sleeve polo, red, L", "Waves uniform"],
    ["a leading brand", { name: "LESCO X", displayName: "LESCO 24-0-11" }, "24-0-11", "LESCO"],
    ["a brand the short name dropped", { name: "LESCO T-Storm 2G Fungicide", displayName: "T-Storm 2G" }, "T-Storm 2G", "LESCO"],
    ["a saved short name over the list", { name: "Taurus SC", displayName: "Taurus 78" }, "Taurus 78", "Control Solutions"],
    ["the maker's first name", { name: "Mystery Mix", manufacturer: "Acme, a division of Big Co" }, "Mystery Mix", "Acme"],
    ["the maker from the EPA number", { name: "Celsius WG", displayName: "Celsius", epaRegNumber: "101563-141" }, "Celsius", "Envu"],
    ["the seller, not the maker, on a three-part EPA number", { name: "Dylox 6.2 G", epaRegNumber: "5481-641-101563" }, "Dylox 6.2 G", "Envu"],
    ["a brand already in the name", { name: "Acme Mix", manufacturer: "Acme" }, "Acme Mix", ""],
    ["no known brand", { name: "Mystery Mix", manufacturer: null }, "Mystery Mix", ""],
    ["a name that matches an object word", { name: "constructor" }, "constructor", ""],
  ])("reads %s", (_, product, title, brand) => {
    expect(inventoryRowName(product)).toEqual({ title, brand });
  });
});
