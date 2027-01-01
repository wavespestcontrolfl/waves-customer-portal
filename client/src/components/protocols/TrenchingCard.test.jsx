// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import TrenchingCard, { trenchingMix } from "./TrenchingCard";

afterEach(cleanup);
const TAURUS = { name: "Taurus SC", epa: "53883-279" };
const show = (over) => render(<TrenchingCard card={{ soilFeet: 120, concreteFeet: 40, depthFt: 1, products: [TAURUS], pictures: {}, ...over }} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const section = (name) => within(screen.getByRole("region", { name }));

it("mixes 4 gallons for each 10 feet and foot of depth, soil and concrete together", () => {
  const mix = trenchingMix(TAURUS, { soil: "120", concrete: "40", depth: "1" });
  expect(mix.gallons).toBe(64);
  expect(mix.ounces).toBeCloseTo(51.2);
  expect(mix.sprayer.name).toBe("Tank #2");
  expect(trenchingMix(TAURUS, { soil: "160", depth: "2" }).gallons).toBe(128);
  expect(trenchingMix(TAURUS, { soil: "20", depth: "1" }).sprayer.name).toBe("FlowZone #2 or #3");
});

it("gives no amount until the depth is in", () => {
  expect(trenchingMix(TAURUS, { soil: "120", concrete: "", depth: "" })).toMatchObject({ gallons: null, fills: [] });
});

it("walks the steps with one button, and starts with what the estimate sold", () => {
  show();
  expect(section("Spray").getByText("51.2 fl oz")).toBeInTheDocument();
  for (const step of ["Check", "Mix", "Treat", "Finish"]) {
    fireEvent.click(screen.getByRole("button", { name: step }));
    expect(screen.getByRole("tab", { name: step })).toHaveAttribute("aria-selected", "true");
  }
  expect(section("Log").getByText("64")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows drilling only on a job with concrete, and digging only on one with soil", () => {
  show({ concreteFeet: null });
  expect(screen.queryByText("Concrete patch")).toBeNull();
  tab("Treat");
  expect(screen.queryByRole("region", { name: "Concrete" })).toBeNull();
  tab("Mix");
  fireEvent.change(screen.getByLabelText("Soil ft"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Concrete ft"), { target: { value: "30" } });
  tab("Treat");
  expect(screen.queryByRole("region", { name: "Soil" })).toBeNull();
  expect(section("Concrete").getByText("Drill 9/16 in holes through the concrete")).toBeInTheDocument();
});

it("says when the law wants a call to 811", () => {
  show();
  tab("Check");
  const call = section("Call 811, 2 full business days ahead");
  expect(call.getByText("Digging or rodding deeper than 18 in")).toBeInTheDocument();
  expect(call.getByText("Drilling concrete")).toBeInTheDocument();
  cleanup();
  show({ concreteFeet: null });
  tab("Check");
  expect(screen.queryByText("Drilling concrete")).toBeNull();
  expect(screen.queryByText(/Steel cables/)).toBeNull();
});

it("treats inside where termites are, and logs the gallons on each wall", () => {
  show();
  tab("Treat");
  expect(section("Inside").getByText(/Termites inside\? Treat that spot, at least 2 ft out/)).toBeInTheDocument();
  tab("Finish");
  expect(section("Log").getByText("Gallons on each wall")).toBeInTheDocument();
  expect(section("Next visit").getByText("In 30 days")).toBeInTheDocument();
});

it("says which drilling tools are not bought yet, and not the patch we have", () => {
  show();
  expect(section("Drill").getByText("Milwaukee M18, not bought yet")).toBeInTheDocument();
  expect(section("Drill").getAllByText("Not bought yet")).toHaveLength(2);
  expect(section("Drill").getByText("Hole plugs, 9/16 in")).toBeInTheDocument();
  expect(section("Dig").getByText("B&G VersaGun kit, not bought yet")).toBeInTheDocument();
  expect(section("Drill").getByText("Concrete patch")).toBeInTheDocument();
  expect(section("Drill").getByText("Drylok Fast Plug")).toBeInTheDocument();
});

it("says how to mix the cement, and only when there is concrete to drill", () => {
  show();
  expect(section("Safety").getByText("P100 respirator")).toBeInTheDocument();
  expect(section("Drill").getByText("Mud pan")).toBeInTheDocument();
  expect(section("Drill").getByText("Plastic putty knife, 3 in")).toBeInTheDocument();
  tab("Treat");
  expect(section("Cement").getByText(/3 parts Drylok to 1 part water/)).toBeInTheDocument();
  cleanup();
  show({ concreteFeet: 0 });
  expect(screen.queryByText("P100 respirator")).toBeNull();
  expect(screen.queryByText("Mud pan")).toBeNull();
  tab("Treat");
  expect(screen.queryByRole("region", { name: "Cement" })).toBeNull();
});

it("shows both parts when no estimate says the feet", () => {
  show({ soilFeet: null, concreteFeet: null, depthFt: null });
  tab("Treat");
  expect(screen.getByRole("region", { name: "Soil" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Concrete" })).toBeInTheDocument();
});

it("gives no mix for a product it has no directions for", () => {
  show({ products: [], notReady: "Taurus SC at 0.125%" });
  expect(screen.getByText(/Taurus SC at 0.125% was sold on this job.*Call the office/)).toBeInTheDocument();
  expect(screen.queryByRole("tab")).toBeNull();
});
