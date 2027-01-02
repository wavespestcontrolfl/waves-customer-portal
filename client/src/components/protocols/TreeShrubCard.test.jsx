// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import TreeShrubCard, { TreeShrubYear } from "./TreeShrubCard";

afterEach(cleanup);

const palmSizes = [{ key: "small", label: "Small", hint: "8 to 10 ft wide", lb: 0.5 }, { key: "medium", label: "Medium", hint: "11 to 15 ft wide", lb: 1 }, { key: "large", label: "Large", hint: "16 ft or wider", lb: 2 }];
const snapshot = { key: "snapshot", kind: "beds", name: "Snapshot 2.5TG", use: "Weed barrier", cups: "1 cup per 100 sq ft", lb: 6.8, scoops: 6.5, skip: null };
const palm = { key: "f8012", kind: "palms", name: "LESCO 8-0-12", use: "Palm food", lb: 5, scoops: 5, skip: null };
const find = (see, fields) => ({ see, key: see, name: "TriStar 8.5 SL", stop: ["Bees on the plant"], most: [["Mix per 1,000 sq ft", "3.5 gal"]], how: [], rates: [{ perGallon: { amount: 0.085, amountMax: 0.165, unit: "fl oz" } }], ...fields });
const CARD = {
  month: "Jan", perYear: 6, nextDay: "2027-03-04", palmSizes, pictures: {},
  home: { beds: { sqft: 2000, confirmed: true }, palms: { small: 2, medium: 0, large: 2 }, palmsOnFile: null },
  spread: [snapshot, palm],
  finds: [find("Whitefly"), find("Borers", { name: "LESCO Bandit 2F (or Merit 2F)", labelUrl: "/labels/merit.pdf", labelName: "Merit 2F label", rates: [{ dose: "0.2 fl oz per inch of trunk. Trunks 15 in or larger: 0.4 fl oz." }], stop: ["Plants in bloom"], most: [["A year", "0.59 fl oz", "Lawn imidacloprid counts"]], how: ["Never a tank"] })],
};
const show = (fields) => render(<TreeShrubCard card={{ ...CARD, ...fields }} />);
const step = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (name) => within(screen.getByRole("region", { name }));

it("walks the home's own amounts from Bring to the next visit", () => {
  show();
  expect(part("Spread").getByText("6.8 lb")).toBeInTheDocument();
  expect(part("Safety").getByText("Nitrile gloves")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
  expect(part("This home").getByText("2,000 sq ft")).toBeInTheDocument();
  expect(part("This home").getByText("2 small, 2 large")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Spread" }));
  expect(part("Weed barrier").getByText("6½")).toBeInTheDocument();
  expect(part("Palm food").getByText("2 scoops each")).toBeInTheDocument();
  expect(part("Palm food").queryByText(/medium/)).toBeNull();
  step("Finish");
  expect(part("Used today").getByText("5 lb")).toBeInTheDocument();
  expect(part("Next visit").getByText("March 4")).toBeInTheDocument();
});

it("brings no blower and pulls no weeds, and brings safety glasses only for a product whose label asks for them", () => {
  show();
  expect(screen.queryByText("Leaf blower")).toBeNull();
  expect(part("Site").getByText("Yard sign")).toBeInTheDocument();
  expect(screen.queryByText("Safety glasses")).toBeNull();
  step("Check");
  expect(screen.queryByText(/weeds/i)).toBeNull();
  step("Spread");
  expect(screen.getByText("Any on pavement: sweep it back into the bed")).toBeInTheDocument();
  cleanup();
  show({ spread: [], finds: [find("Whitefly"), find("Root rot on file", { name: "Reliant", eyewear: true })] });
  expect(part("Safety").getByText("Only for Reliant")).toBeInTheDocument();
  step("Treat");
  fireEvent.click(screen.getByRole("button", { name: /Root rot/ }));
  expect(part("Root rot on file").getByText("Safety glasses")).toBeInTheDocument();
});

it("shows the pest, not the product, in the list and on its page", () => {
  show({ finds: [find("Whitefly", { photos: [{ id: "ficus-whitefly-1", photoUrl: "/whitefly.webp", caption: "Pale, flat young ones" }] })] });
  step("Treat");
  const row = screen.getByRole("button", { name: /Whitefly/ });
  expect(within(row).getByTestId("pest-photo-thumb")).toBeInTheDocument();
  fireEvent.click(row);
  expect(screen.getByRole("button", { name: /Enlarge photo: Whitefly/ })).toBeInTheDocument();
});

it("opens how to run each sprayer and the hand spreader", () => {
  const steps = (line) => [{ title: "Start", lines: [line], ordered: true }];
  show({ steps: { bg: steps("Tighten the cap."), flowzone: steps("Put in a charged battery."), handSpreader: steps("Weigh the product.") } });
  for (const [box, name, line] of [["Spray", "B&G", "Tighten the cap."], ["Spray", "FlowZone #2 or #3", "Put in a charged battery."], ["Spread", "Hand spreader", "Weigh the product."]]) {
    fireEvent.click(part(box).getByText(name));
    const page = screen.getByRole("dialog", { name });
    expect(page).toHaveTextContent(line);
    fireEvent.click(within(page).getByRole("button", { name: "Close" }));
  }
});

it("mixes a find for each sprayer inside the label's range, and goes back to the list", () => {
  show();
  step("Treat");
  fireEvent.click(screen.getByRole("button", { name: /Whitefly/ }));
  expect(part("B&G, 1 gal").getByText("¾ tsp")).toBeInTheDocument();
  expect(part("FlowZone, 4 gal").getByText("2¼ tsp")).toBeInTheDocument();
  expect(part("FlowZone, 4 gal").getByText("3¾ tsp")).toBeInTheDocument();
  expect(part("Do not spray").getByText("Bees on the plant")).toBeInTheDocument();
  expect(part("No more than").getByText("3.5 gal")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /Borers/ }));
  expect(screen.getByRole("link", { name: /Merit 2F label/ })).toHaveAttribute("href", "/labels/merit.pdf");
  expect(part("Amount").getByText("0.2 fl oz per inch of trunk")).toBeInTheDocument();
  expect(part("No more than").getByText("Lawn imidacloprid counts")).toBeInTheDocument();
  expect(part("How").getByText("Never a tank")).toBeInTheDocument();
  expect(screen.queryByText("B&G, 1 gal")).toBeNull();
  step("Treat");
  fireEvent.click(screen.getByRole("button", { name: /Nothing/ }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
});

it("says which plants each amount is for when a product has two", () => {
  show({ finds: [find("Caterpillars", { name: "DiPel PRO DF", rates: [
    { where: "Ornamental and shade trees", perGallon: { amount: 0.08, amountMax: 0.16, unit: "oz" }, smallSprayer: { tsp: 1, tspMax: 2 } },
    { where: "Shrubs, flowers and bedding plants", dose: "0.2 to 0.7 oz of product per 1,000 sq ft treated" },
  ] })] });
  step("Treat");
  fireEvent.click(screen.getByRole("button", { name: /Caterpillars/ }));
  expect(part("B&G, 1 gal").getAllByText("Ornamental and shade trees")).toHaveLength(2);
  expect(part("FlowZone, 4 gal").getAllByText("Ornamental and shade trees")).toHaveLength(2);
  expect(part("Shrubs, flowers and bedding plants").getByText(/0.7 oz of product per 1,000 sq ft/)).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Amount" })).toBeNull();
});

it("says why a product is skipped, and never brings it or counts it as used", () => {
  show({ spread: [{ ...snapshot, skip: "Snapshot was applied less than 60 days ago." }, palm], home: { ...CARD.home, palms: { small: 0, medium: 0, large: 0 } } });
  expect(screen.queryByRole("region", { name: "Spread" })).toBeNull();
  step("Spread");
  expect(part("Skip today").getByText(/less than 60 days/)).toBeInTheDocument();
  expect(screen.queryByText("6.8 lb")).toBeNull();
  step("Finish");
  expect(screen.queryByRole("region", { name: "Used today" })).toBeNull();
  expect(screen.queryByText(/inch of water/)).toBeNull();
});

it("shows the rate and every palm size with no home behind it", () => {
  show({ home: null, spread: [{ ...snapshot, lb: null, scoops: null }, { ...palm, lb: null, scoops: null }], nextDay: undefined });
  expect(part("Spread, if due").getByText("Snapshot 2.5TG")).toBeInTheDocument();
  step("Spread");
  expect(part("Only if due").getByText("Plans sold before 2027 only. 60 days since the last, once a quarter")).toBeInTheDocument();
  expect(part("Only if due").getByText("3 months since the last")).toBeInTheDocument();
  expect(part("Weed barrier").getByText("1 cup per 100 sq ft")).toBeInTheDocument();
  expect(part("Palm food").getByText("½ scoop each")).toBeInTheDocument();
  step("Finish");
  expect(screen.queryByRole("region", { name: "Next visit" })).toBeNull();
});

it("opens a month from the year of the 6 or the 4 a year plan", () => {
  const onMonth = vi.fn();
  render(<TreeShrubYear onMonth={onMonth} />);
  expect(part("Starting in January").getAllByRole("button")).toHaveLength(6);
  expect(part("Starting in January").getByRole("button", { name: /March/ })).toHaveTextContent("Check and treat");
  step("4 a year");
  expect(part("Starting in January").getAllByRole("button")).toHaveLength(4);
  fireEvent.click(part("Starting in January").getByRole("button", { name: /July/ }));
  expect(onMonth).toHaveBeenCalledWith("Jul");
});

it("shows the scoop we picked, with its picture, and that it is not bought yet", () => {
  show({ pictures: { scoop: "data:image/webp;base64,AAAA" } });
  expect(part("Spread").getByText("1 lb scoop")).toBeInTheDocument();
  expect(part("Spread").getByText("Choice 32 oz, not bought yet")).toBeInTheDocument();
  expect(document.querySelector('img[src="data:image/webp;base64,AAAA"]')).not.toBeNull();
});
