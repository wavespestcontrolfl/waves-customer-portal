// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Instructions } from "./MixParts";
import { SeenFor } from "./TreeShrubMixSheet";

afterEach(cleanup);
const rate = (condition) => [{ where: "Inside", detail: "", tank: false, rules: [], condition, amount: "1 oz" }];
const card = (program, products) => ({ strip: { program }, protocol: { enabled: true }, products: products.map(([name, condition]) => ({ id: name, name, visitRates: rate(condition), line: condition ? `If ${condition}` : "" })) });
const shown = (program, products, names) => { const { container } = render(<div>{SeenFor({ card: card(program, products), names })}</div>); return products.map(([name]) => name).filter((name) => container.textContent.includes(name)); };

it("offers the visit's standing products when it is booked for the pest in the photo", () => {
  expect(shown("German Roach Cleanout", [["Antapex", null], ["Gentrol", null]], ["German cockroach"])).toEqual(["Antapex", "Gentrol"]);
  expect(shown("Bed Bug Treatment", [["Crossfire", null]], ["Bed bug"])).toEqual(["Crossfire"]);
});

it("offers nothing for a pest the visit is not booked for", () => {
  expect(shown("Quarterly Pest Control Service", [["Crosscheck", null]], ["Drywood termite"])).toEqual([]);
  expect(shown("German Roach Cleanout", [["Antapex", null]], ["Stink bug"])).toEqual([]);
});

it("keeps every instruction in view", () => {
  render(<Instructions tech={["Stay 25 ft from water.", "Apply it alone."]} customer={["Keep pets off until dry."]} />);
  for (const text of ["Stay 25 ft from water.", "Apply it alone.", "Tell the customer", "Keep pets off until dry."]) expect(screen.getByText(text)).toBeVisible();
  expect(document.querySelector("details")).toBeNull();
});
