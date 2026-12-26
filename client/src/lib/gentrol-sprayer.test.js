import { expect, it } from "vitest";
import { sprayersFor } from "./spray-gallons";

it("offers only the B&G for Gentrol, even on a visit whose card mixes in the backpack", () => {
  const cardDefaults = { cardSprayers: [{ id: "x", sprayers: ["bg_1_gal", "flowzone_4_gal"] }] };
  expect(sprayersFor({ id: "g", name: "Gentrol Complete EC3" }, { cardDefaults }).map(({ key }) => key)).toEqual(["bg_1_gal"]);
  expect(sprayersFor({ id: "o", name: "Demand CS" }, { cardDefaults })).toHaveLength(2);
});
