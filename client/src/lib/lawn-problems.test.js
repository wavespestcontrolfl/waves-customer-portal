import { expect, it } from "vitest";
import { byProblem, forFindings, preventionsIn, problemName } from "./lawn-problems";

const product = (name, reason) => [{ name, lawnDose: { reason, conditions: [], notes: [] } }];

it("lists a product under every pest its line names", () => {
  const groups = byProblem([product("Dylox 6.2 G", "Grubs or mole crickets"), product("Advion", "Mole crickets"), product("Celsius", "Weed spots"), product("Artavia", "Large patch prevention")]);
  expect(groups.map(({ problem, mixes }) => [problem, mixes.map(([lead]) => lead.name)])).toEqual([
    ["Weed spots", ["Celsius"]], ["Mole crickets", ["Dylox 6.2 G", "Advion"]], ["Grubs", ["Dylox 6.2 G"]],
  ]);
  expect(forFindings(groups, ["White grub damage"]).map(({ problem }) => problem)).toEqual(["Grubs"]);
});

it("keeps a prevention pass apart from the problems a technician sees", () => {
  const mixes = [product("Artavia", "Gray leaf spot prevention"), product("Gravex", "Gray leaf spot")];
  expect(preventionsIn(mixes).map(([lead]) => lead.name)).toEqual(["Artavia"]);
  expect(byProblem(mixes)).toEqual([{ problem: "Gray leaf spot", mixes: [mixes[1]] }]);
});

it("finds a problem by the photo read's own key, and that one only", () => {
  expect(["weed_spots", "sedge", "take_all", "leaf_spot", null, "other"].map(problemName)).toEqual(["Weed spots", "Sedge and kyllinga", "Take-all", "Leaf spot", null, undefined]);
  const groups = ["Gray leaf spot", "Leaf spot"].map((problem) => ({ problem }));
  expect(forFindings(groups, ["Gray leaf spot"])).toEqual([groups[0]]);
});
