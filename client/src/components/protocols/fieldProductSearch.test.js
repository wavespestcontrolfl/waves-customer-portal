import { expect, it } from "vitest";
import { productSearch } from "./fieldProductSearch";

it("puts a product with a word that starts so before one that has it inside a word or in what is in it", () => {
  const products = [{ product: "Surfactant 910" }, { product: "Gel", searchAlias: "Ant killer" }, { product: "Fire Ant Bait" }, { product: "Antapex WSG" }];
  expect(productSearch(products, "ant").map(({ product }) => product)).toEqual(["Fire Ant Bait", "Antapex WSG", "Surfactant 910", "Gel"]);
});
