import { expect, it } from "vitest";
import { matchingProducts, productSearch } from "./fieldProductSearch";

it("puts a product with a word that starts so before one that has it inside a word or in what is in it", () => {
  const products = [{ product: "Surfactant 910" }, { product: "Gel", searchAlias: "Ant killer" }, { product: "Fire Ant Bait" }, { product: "Antapex WSG" }];
  expect(productSearch(products, "ant").map(({ product }) => product)).toEqual(["Fire Ant Bait", "Antapex WSG", "Surfactant 910", "Gel"]);
});

const use = (useSite, targets, method) => ({ useSite, targets, method, quote: "Reviewed passage" });
const DIRECTIONS = [use("Turf", "Ants", "Backpack"), use("Trees", "Fire ants", "Sprinkler")];

it.each([
  ["for ants on turf with backpack", 1], ["for ants", 1], ["", 2],
  // Every word has to be of one use on the label. Anything else is no match, and no guess.
  ["for fire ants on turf", 0], ["with sprinkler on turf", 0], ["for ants on trees", 0], ["for mites", 0],
  ["for ants not on turf", 0], ["for 5 gallons", 0], ["for reviewed passage", 0],
])("a rate \"%s\" matches %i uses", (words, count) => {
  const item = { product: "Training A", directions: DIRECTIONS };
  for (const [name, asked] of [["the full name", `Training A rate ${words}`], ["a part of it", productSearch([item], `Train rate ${words}`)[0].choiceQuestion]]) {
    const [found] = matchingProducts([item], asked);
    expect(found.directions, name).toHaveLength(count);
    expect(found.noMatch, name).toBe(count === 0);
    expect(found.uses).toBe(DIRECTIONS);
  }
});

it("asks only the product named in the question, and takes \"not\" for no match", () => {
  const products = [{ product: "Training A", directions: DIRECTIONS }, { product: "Training B", directions: [use("Attic", "Moths", "Dust")] }];
  for (const words of ["for moths", "not for ants"]) {
    expect(matchingProducts(products, `Training A rate ${words}`)).toEqual([expect.objectContaining({ product: "Training A", directions: [], noMatch: true })]);
  }
});

it("keeps a compound site and method intact while matching individual listed pests", () => {
  const item = { product: "Training A", searchAlias: "Demo", epa: "100-1",
    directions: [{ useSite: "Florida, exterior wall", targets: "Ants, mites", method: "Spray, equipment limits apply" }] };
  for (const prefix of ["Demo", "EPA 100-1", "Train"]) {
    const match = (rest) => {
      const [choice] = productSearch([item], prefix + " rate " + rest);
      return matchingProducts([item], choice.choiceQuestion)[0].directions;
    };
    expect(match("in Florida")).toHaveLength(0);
    expect(match("with spray")).toHaveLength(0);
    expect(match("for fleas")).toHaveLength(0);
    expect(match("for mites on Florida, exterior wall")).toEqual(item.directions);
  }
});
