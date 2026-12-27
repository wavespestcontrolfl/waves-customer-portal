// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import TierShield, { TierMark, WAVEGUARD_TIERS, WaveGuardMark } from "./TierShield";

afterEach(cleanup);

it("names every tier, and gives each shield on a page its own metal", () => {
  const { container } = render(<>{[...WAVEGUARD_TIERS, "Bronze"].map((tier, i) => <TierShield key={i} tier={tier} />)}</>);
  for (const tier of ["Silver", "Gold", "Platinum"]) expect(screen.getByRole("img", { name: `WaveGuard ${tier}` })).toBeInTheDocument();
  expect(screen.getAllByRole("img", { name: "WaveGuard Bronze" })).toHaveLength(2);
  const ids = [...container.querySelectorAll("linearGradient")].map((node) => node.id);
  expect(new Set(ids).size).toBe(5);
});

it("draws nothing for a customer with no tier", () => {
  const { container } = render(<TierShield tier="One-Time" />);
  expect(container).toBeEmptyDOMElement();
});

it("marks a WaveGuard plan with its shield however it is cased, any other plan with its word, and no plan with nothing", () => {
  const { container, rerender } = render(<TierMark tier="gold" />);
  expect(screen.getByRole("img", { name: "WaveGuard Gold" })).toBeInTheDocument();
  expect(screen.queryByText(/gold/i)).toBeNull();
  rerender(<TierMark tier="One-Time" />);
  expect(screen.getByText("One-Time")).toBeInTheDocument();
  expect(screen.queryByRole("img")).toBeNull();
  rerender(<TierMark tier={null} />);
  expect(container).toBeEmptyDOMElement();
});

it("marks a service in the program without naming a tier", () => {
  render(<WaveGuardMark />);
  expect(screen.getByRole("img")).toHaveAccessibleName("WaveGuard");
});
