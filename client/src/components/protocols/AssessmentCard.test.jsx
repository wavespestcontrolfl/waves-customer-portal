// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import AssessmentCard from "./AssessmentCard";

afterEach(cleanup);
const card = { parts: ["Prep", "Ask", "Walk", "Offer", "Close"], gear: { ipad: { name: "iPad", photo: null } } };
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (title) => within(screen.getByRole("region", { name: title }));
beforeEach(() => { render(<AssessmentCard card={card} />); });

it("brings the iPad and nothing else", () => {
  expect(part("Bring").getAllByRole("listitem").map((row) => row.textContent)).toEqual(["iPadCharged, with their estimate started"]);
});

it("moves on with the yellow button, and has none on the last step", () => {
  for (const next of ["Ask", "Walk", "Offer", "Close"]) fireEvent.click(screen.getByRole("button", { name: next }));
  expect(screen.getByRole("tab", { name: "Close" })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("button")).toBeNull();
});

it("asks about pets, kids and water before the offer", () => {
  tab("Ask");
  expect(part("They talk, you listen").getByText("“Any pets, kids, a well or a pond?”")).toBeInTheDocument();
});

it("promises free returns only on regular plans, never on termites, rats, one-time jobs or businesses", () => {
  tab("Offer");
  const worry = part("5. Take away the worry");
  expect(worry.getByText(/^Free return visits on regular pest, lawn, mosquito, and tree and shrub plans/)).toBeInTheDocument();
  expect(worry.getByText(/^Termites, rats, one-time jobs and businesses/)).toBeInTheDocument();
});

it("keeps “safe”, “pest free”, scares and made-up customers out of the pitch", () => {
  tab("Close");
  const never = part("Never");
  for (const line of ["Scare them", "Make up a deadline or a customer", "Say “safe” or “pest free”"]) expect(never.getByText(line)).toBeInTheDocument();
});

it("says what to do when they want it today and when nobody is home", () => {
  tab("Close");
  expect(part("They said yes").getByText("They want it today")).toBeInTheDocument();
  expect(part("Not today").getByText("Tap No-show under Details")).toBeInTheDocument();
});
