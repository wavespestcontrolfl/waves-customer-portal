// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import TierShield, { WAVEGUARD_TIERS } from "./TierShield";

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
