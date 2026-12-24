import { expect, it } from "vitest";
import { FIELD_NAMES, fieldName } from "./field-names";
import program from "../../../server/config/lawn-protocol-v13.json";

const visits = Object.values(program).flatMap((track) => track.visits).flatMap((visit) => [visit, ...Object.values(visit.roundVariants || {})]);
const names = [...new Set(visits.flatMap(({ primary, secondary }) => [primary, secondary]).filter(Boolean)
  .flatMap((text) => text.split("\n")).filter((line) => line.includes(" — ")).map((line) => line.split(" — ")[0].trim()))];

it("gives every product of the lawn program its own short name", () => {
  expect(names.length).toBeGreaterThan(15);
  expect(new Set(names.map(fieldName)).size).toBe(names.length);
  for (const name of names) expect(fieldName(name).length).toBeLessThanOrEqual(18);
});

it("keeps the full name of a product with no short one, and never gives two products one name", () => {
  expect(fieldName("TriTek 1.5%")).toBe("TriTek 1.5%");
  expect(fieldName("constructor")).toBe("constructor");
  expect(new Set(Object.values(FIELD_NAMES)).size).toBe(Object.keys(FIELD_NAMES).length);
});
