// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import TermiteBaitCard from "./TermiteBaitCard";

afterEach(cleanup);
const KEYS = ["bait_station_key", "flashlight", "probe", "station_drill", "auger", "tape_measure", "marking_flags", "treatment_sticker", "gloves", "safety_glasses"];
const LIBRARY = { gear: Object.fromEntries(KEYS.map((key) => [key, { name: key, photo: null }])), station: { name: "Trelona ATBS Bait Station", picture: null },
  cartridge: { name: "Trelona Compressed Termite Bait Cartridges", picture: null }, labelUrl: "https://example.com/label.pdf" };
const HOME = { ...LIBRARY, stations: 14, lastDay: "2026-01-12", dueDay: "2027-04-12", coverage: { kind: "bond", years: 5, ends: "2029-03-03" }, quoted: null };
const NEW_HOME = { ...LIBRARY, stations: 0, lastDay: null, dueDay: null, coverage: null, quoted: 16 };
const show = (card) => render(<TermiteBaitCard card={card} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));
const opened = () => screen.getAllByRole("tab", { selected: true }).map((each) => each.textContent);
const termites = (home) => { show(home); tab("Open"); fireEvent.click(screen.getByRole("button", { name: "Live termites" })); };

it("opens on Check for a home with stations, on Install for one with none, and on Check in the library", () => {
  for (const [home, job] of [[HOME, "Check"], [NEW_HOME, "Install"], [LIBRARY, "Check"]]) {
    show(home);
    expect(opened()).toEqual([job, "Bring"]);
    cleanup();
  }
});

it("keeps the program's safety rules on both jobs", () => {
  for (const home of [HOME, NEW_HOME]) {
    show(home);
    for (const rule of ["gloves", "safety_glasses", "Long sleeves and long pants", "Keep people and pets away while you work"]) expect(card("Safety").getByText(rule)).toBeInTheDocument();
    cleanup();
  }
});

it("says what the home has, and leaves out what was not read", () => {
  show(HOME);
  tab("Look");
  const home = card("This home");
  for (const text of ["14", "January 12, 2026", "April 12, 2027", "5 years, ends March 3, 2029"]) expect(home.getByText(text)).toBeInTheDocument();
  cleanup();
  show(LIBRARY);
  tab("Look");
  expect(screen.queryByRole("region", { name: "This home" })).not.toBeInTheDocument();
  cleanup();
  show({ ...HOME, dueDay: null, coverage: undefined });
  tab("Look");
  expect(screen.queryByText("Check it by")).not.toBeInTheDocument();
  expect(screen.queryByText("Bond")).not.toBeInTheDocument();
});

it("treats live termites again for free with a bond or a yearly agreement, and by estimate with neither", () => {
  termites(HOME);
  expect(card("Has a bond").getByText("No charge")).toBeInTheDocument();
  expect(screen.queryByText("Estimate for a treatment")).not.toBeInTheDocument();
  cleanup();
  termites({ ...HOME, coverage: { kind: "agreement", ends: "2027-05-01" } });
  expect(card("Has a yearly agreement").getByText("No charge")).toBeInTheDocument();
  expect(screen.queryByText("Estimate for a treatment")).not.toBeInTheDocument();
  tab("Look");
  expect(card("This home").getByText("Ends May 1, 2027")).toBeInTheDocument();
  cleanup();
  termites({ ...HOME, coverage: null });
  expect(card("No bond").getByText("Estimate for a treatment")).toBeInTheDocument();
  expect(screen.queryByText("No charge")).not.toBeInTheDocument();
});

it("shows both answers when the bond was not read, never a guess", () => {
  termites({ ...HOME, coverage: undefined });
  expect(card("Has a bond").getByText("No charge")).toBeInTheDocument();
  expect(card("No bond").getByText("Estimate for a treatment")).toBeInTheDocument();
});

it("opens each find and goes back to the list", () => {
  show(HOME);
  tab("Open");
  for (const [see, line] of [["Bait eaten, no termites", "Put in a new cartridge"], ["Bait looks bad", "Soft or slimy"], ["Water in the station", "Throw out soaked bait"],
    ["Missing, buried or broken", "No gap over 20 ft"], ["Cannot reach it", "Mark No access on the map"], ["Another brand of station", "Call the office"]]) {
    fireEvent.click(screen.getByRole("button", { name: see }));
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
  }
  expect(card("What do you see?").getByText("Nothing eaten")).toBeInTheDocument();
});

it("counts the stations quoted, and a change of job starts at its first step", () => {
  show(NEW_HOME);
  expect(card("Stations").getByText("16")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Plan" }));
  expect(card("Spacing").getByText("16 stations")).toBeInTheDocument();
  for (const line of ["Out from the roof edge", "1 to 2 ft", "About 2 to 4 ft", "Go around the outside of the pool cage and deck"]) expect(card("Spacing").getByText(line)).toBeInTheDocument();
  expect(card("Add one within 5 ft of").getByText("A downspout, but not where water stands")).toBeInTheDocument();
  expect(card("Another company's stations").getByText("Put in ours")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Place" }));
  expect(screen.getByRole("button", { name: "Finish" })).toBeInTheDocument();
  tab("Check");
  expect(opened()).toEqual(["Check", "Bring"]);
  expect(screen.getByRole("link", { name: /Trelona label/ })).toHaveAttribute("href", LIBRARY.labelUrl);
});
