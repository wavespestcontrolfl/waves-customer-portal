import { expect, it } from "vitest";
import { byProblem, forFindings } from "./lawn-problems";

const product = (name, reason) => [{ name, lawnDose: { reason, conditions: [], notes: [] } }];

it("lists a product under every pest its line names", () => {
  const groups = byProblem([product("Dylox 6.2 G", "Grubs or mole crickets"), product("Advion", "Mole crickets"), product("Celsius", "Weed spots"), product("Artavia", "Large patch prevention")]);
  expect(groups.map(({ problem, mixes }) => [problem, mixes.map(([lead]) => lead.name)])).toEqual([
    ["Weed spots", ["Celsius"]], ["Mole crickets", ["Dylox 6.2 G", "Advion"]], ["Grubs", ["Dylox 6.2 G"]],
  ]);
  expect(forFindings(groups, ["White grub damage"]).map(({ problem }) => problem)).toEqual(["Grubs"]);
});
