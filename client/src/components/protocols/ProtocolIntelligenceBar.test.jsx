// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ProtocolIntelligenceBar from "./ProtocolIntelligenceBar";

vi.mock("../../lib/adminFetch", () => ({
  adminFetch: async () => ({ ok: true, json: async () => ({ services: [
    { id: "one", name: "Monthly service", category: "mosquito", available: true },
    { id: "two", name: "Lawn visit", category: "lawn_care", available: true },
  ] }) }),
}));

afterEach(cleanup);

it("keeps Inventory's category link, permits cross-category search and clears the search on a section change", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams("category=mosquito")} />);
  const choices = within(screen.getByRole("group", { name: "Service category" }));
  expect(await choices.findByRole("button", { name: "Mosquito" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("Monthly service")).toBeVisible();
  expect(screen.queryByText("Lawn visit")).toBeNull();
  const search = screen.getByRole("searchbox");
  expect(search).not.toHaveAttribute("placeholder");
  fireEvent.change(search, { target: { value: "Lawn" } });
  expect(screen.getByText("Lawn visit")).toBeVisible();
  fireEvent.click(choices.getByRole("button", { name: "All services" }));
  expect(search).toHaveValue("");
  expect(screen.getByText("Lawn visit")).toBeVisible();
  expect(screen.getByText("Monthly service")).toBeVisible();
});
