// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import TermiteFoamCard from "./TermiteFoamCard";

afterEach(cleanup);
const card = { parts: [], epa: "499-563", holes: 8, cans: 2, labelUrl: "https://example.com/foam.pdf", pictures: {}, steps: {} };
const show = (more) => render(<TermiteFoamCard card={{ ...card, ...more }} />);
const go = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const section = (name) => within(screen.getByRole("region", { name }));

it("walks the steps with one button, and has none after the last", () => {
  show();
  for (const step of ["Check", "Drill", "Foam", "Finish"]) {
    fireEvent.click(screen.getByRole("button", { name: step }));
    expect(screen.getByRole("tab", { name: step })).toHaveAttribute("aria-selected", "true");
  }
  expect(screen.queryByRole("button")).toBeNull();
});

it("brings the cans the estimate sold and opens the label", () => {
  show();
  expect(screen.getByText("2 cans")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Termidor Foam label/ })).toHaveAttribute("href", card.labelUrl);
  cleanup();
  show({ holes: 3, cans: 1 });
  expect(screen.getByText("1 can")).toBeInTheDocument();
});

it("shows no cans and no holes when no estimate says them", () => {
  show({ holes: null, cans: null });
  expect(screen.queryByText(/^\d+ cans?$/)).toBeNull();
  go("Finish");
  expect(screen.queryByText("Holes sold")).toBeNull();
});

it("keeps the outside limits off an inside job, and the reverse", () => {
  show();
  go("Check");
  expect(section("Do not foam").getByText("Food, dishes or kitchen counters")).toBeInTheDocument();
  expect(screen.queryByText("Within 15 ft")).toBeNull();
  go("Outside");
  expect(screen.getByRole("tab", { name: "Check" })).toHaveAttribute("aria-selected", "true");
  expect(section("Do not foam").getByText("Within 15 ft")).toBeInTheDocument();
  expect(section("Do not foam").getByText("Within 60 ft")).toBeInTheDocument();
  expect(screen.queryByText("Food, dishes or kitchen counters")).toBeNull();
  go("Foam");
  expect(section("Mud tubes").getByText("Foam the opening and 2 inches each way")).toBeInTheDocument();
  go("Inside");
  expect(screen.queryByText("Mud tubes")).toBeNull();
});

it("finishes with the holes to plug, the log and the 30-day look", () => {
  show();
  go("Finish");
  expect(screen.getByText("Plug every hole in rooms people use")).toBeInTheDocument();
  expect(screen.getByText("Fill drywall holes with DAP DryDex spackling")).toBeInTheDocument();
  expect(screen.getByText("Fill wood holes with DAP Plastic Wood-X")).toBeInTheDocument();
  expect(screen.queryByText("Paint over the filler once it is dry")).toBeNull();
  expect(section("Log").getByText("8")).toBeInTheDocument();
  expect(section("Log").getByText("499-563")).toBeInTheDocument();
  expect(section("Next visit").getByText("In 30 days")).toBeInTheDocument();
  go("Outside");
  expect(screen.getByText("Plug every hole rain can reach")).toBeInTheDocument();
});

it("opens how to run the foam kit once it has steps", () => {
  show({ steps: { foam: [{ title: "Fixture step", lines: ["Fixture line"] }] } });
  fireEvent.click(screen.getByRole("button", { name: /Termidor Foam/ }));
  expect(screen.getByText("Fixture line")).toBeInTheDocument();
});

it("outside, fills wood holes and paints over the filler, with no drywall line", () => {
  show();
  go("Outside");
  go("Finish");
  expect(section("Holes").getByText("Fill wood holes with DAP Plastic Wood-X")).toBeInTheDocument();
  expect(section("Holes").getByText("Paint over the filler once it is dry")).toBeInTheDocument();
  expect(screen.queryByText("Fill drywall holes with DAP DryDex spackling")).toBeNull();
});
