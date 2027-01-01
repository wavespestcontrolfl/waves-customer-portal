// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import BoraCareCard, { boraCareMix } from "./BoraCareCard";

afterEach(cleanup);
const CARD = { atticSqFt: 1600, dilutionLabel: "1:1 mix", hints: { mixGalPerAtticSqFt: 3.5 / 400 }, labelUrl: "https://example.test/bora.pdf", pictures: {}, steps: {} };
const show = (over) => render(<BoraCareCard card={{ ...CARD, ...over }} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const card = (title) => within(screen.getByRole("region", { name: title }));
const mixOf = (place, typed) => boraCareMix(CARD, place, { strength: "1:1 mix", ...typed });

describe("the mix", () => {
  it("plans the attic with the Complete sheet's gallons, plus the second coat", () => {
    expect(mixOf("Attic", { size: "1,600" })).toMatchObject({ gallons: 14, extra: 0, product: 896, water: 896 });
    expect(mixOf("Attic", { size: "1600", second: "400" })).toMatchObject({ gallons: 15, extra: 1 });
    expect(boraCareMix({ ...CARD, hints: { mixGalPerAtticSqFt: null, estimatedFinishedGal: 9 } }, "Attic", { size: "1600", strength: "1:1 mix" }).gallons).toBe(9);
  });

  it("covers 200 ft of framing a gallon, always at 1:1", () => {
    expect(mixOf("Framing", { size: "300", strength: "5:1 mix" })).toMatchObject({ gallons: 1.5, strength: "1:1 mix", product: 96, water: 96 });
  });

  it("is never weaker than the strength picked, and fills no more than the sprayer holds", () => {
    for (const [strength, parts] of [["1:1 mix", 2], ["2:1 mix", 3], ["3:1 mix", 4], ["5:1 mix", 6]]) {
      for (let size = 40; size < 40000; size += 130) {
        const { fills, sprayer } = mixOf("Crawlspace", { size: String(size), strength });
        for (const fill of fills) {
          expect(fill.product / (fill.product + fill.water)).toBeGreaterThanOrEqual(1 / parts - 1e-9);
          expect(fill.gallons).toBeLessThanOrEqual(sprayer.gallons + 1e-9);
        }
      }
    }
  });

  it("counts a size no job has as none", () => {
    for (const size of ["-400", "1e309", "1e12", "abc", ""]) expect(mixOf("Crawlspace", { size, second: size })).toMatchObject({ gallons: 0, fills: [] });
  });

  it("uses the B&G for 1 gallon or less", () => {
    expect(mixOf("Crawlspace", { size: "400" }).sprayer.name).toBe("B&G");
    expect(mixOf("Crawlspace", { size: "480" }).sprayer.name).toBe("Bora-Care attic sprayer");
  });
});

describe("the card", () => {
  it("starts on what to bring, with the amount for the attic the estimate sold", () => {
    show();
    expect(card("Spray").getByText("7 gal")).toBeInTheDocument();
    expect(card("Wear").getByText("Respirator")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Bora-Care label" })).toHaveAttribute("href", CARD.labelUrl);
  });

  it("shows the attic sprayer's picture on what to bring and on each fill", () => {
    show({ pictures: { atticSprayer: "data:image/webp;base64,AAAA" } });
    expect(card("Spray").getByRole("button", { name: "Enlarge picture of Bora-Care attic sprayer" })).toBeInTheDocument();
    tab("Mix");
    expect(card("Bora-Care attic sprayer").getByRole("button", { name: "Enlarge picture of One fill" })).toBeInTheDocument();
  });

  it("says when the Florida notice is missing, on every step, and nothing when it is on file", () => {
    show({ noticeWarning: "Fixture notice warning" });
    for (const step of ["Bring", "Spray"]) { tab(step); expect(screen.getByRole("alert")).toHaveTextContent("Fixture notice warning"); }
    cleanup();
    show({ noticeWarning: null });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("walks through the steps with one button, and has none on the last", () => {
    show();
    for (const step of ["Check", "Mix", "Spray", "Finish"]) {
      fireEvent.click(screen.getByRole("button", { name: step }));
      expect(screen.getByRole("tab", { name: step })).toHaveAttribute("aria-selected", "true");
    }
    expect(screen.queryByRole("button", { name: "Finish" })).toBeNull();
  });

  it("warns that subterranean termites are never 5:1, and lets that mix keep 30 days", () => {
    show({ dilutionLabel: "5:1 mix" });
    tab("Mix");
    expect(screen.getByRole("note")).toHaveTextContent("Subterranean termites? Use 1:1");
    expect(card("Do not").getByText("Use it after 30 days")).toBeInTheDocument();
    type("Water to Bora-Care", "1:1 mix");
    expect(screen.queryByRole("note")).toBeNull();
    expect(card("Do not").getByText("Use it after 24 hours")).toBeInTheDocument();
  });

  it("asks new framing for its inspection and wood plates, and offers no other strength", () => {
    show();
    tab("Framing"); tab("Check");
    expect(card("Look").getByText(/At least 60% of the bottom plates are wood/)).toBeInTheDocument();
    tab("Mix");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(card("Water to Bora-Care").getByText("1:1 only")).toBeInTheDocument();
  });

  it("keeps each place's sizes apart, and takes them to Finish", () => {
    show();
    tab("Mix"); type("Second coat, sq ft of wood", "400");
    expect(card("Mix").getByText("1 gal is the second coat")).toBeInTheDocument();
    tab("Crawlspace");
    expect(screen.getByLabelText("Floor, sq ft")).toHaveValue("");
    tab("Attic"); tab("Finish");
    expect(card("Complete service").getByText("1,600")).toBeInTheDocument();
    expect(card("Complete service").getByText("15")).toBeInTheDocument();
  });
});

it("lays nothing down in an attic, and asks for a drop cloth only in a crawlspace", () => {
  const view = show();
  expect(screen.queryByText(/drop cloth|plastic/i)).toBeNull();
  tab("Check");
  expect(screen.queryByText(/drop cloth|plastic|ducts/i)).toBeNull();
  view.unmount();
  show();
  tab("Crawlspace");
  expect(card("Site").getByText("Drop cloth")).toBeInTheDocument();
  tab("Check");
  expect(card("Set up").getByText("Spraying wood above you? Put a drop cloth under it")).toBeInTheDocument();
});
