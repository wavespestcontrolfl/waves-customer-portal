// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

configure({ asyncUtilTimeout: 15000 });
vi.setConfig({ testTimeout: 30000 });

const answer = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) });
// GATE_COUNTY_FIRST_FLOOR on: the lookup carries the first floor the county drew.
const HOME = { homeSqFt: 4200, lotSqFt: 12000, stories: 2, footprint: 2100, propertyType: "Single Family" };
const DRAWN = { firstFloor: { sqFt: 2800, livingSqFt: 4200, stories: 2 } };
let enriched;

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "qa-token");
  vi.stubGlobal("fetch", vi.fn((url) => {
    if (String(url).endsWith("/estimator/property-lookup")) return answer({ enriched, errors: [] });
    return answer(String(url).includes("/discounts") ? [] : {});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

async function termiteFootprint() {
  const { container } = render(<MemoryRouter><EstimateToolViewV2 initialAddress="300 Example Court, Venice, FL 34285" /></MemoryRouter>);
  const box = (id) => container.querySelector(`#estimate-${id}`);
  fireEvent.click(await screen.findByRole("button", { name: /look ?up/i }));
  await waitFor(() => expect(Number(box("homeSqFt").value)).toBe(4200));
  fireEvent.click([...container.querySelectorAll('[role="switch"]')].find((i) => /Termite Bait/i.test(i.closest("label")?.textContent || "")));
  await waitFor(() => expect(box("termiteFootprintSqFt")).toBeTruthy());
  return box;
}
const sqFt = (box) => Number(box("termiteFootprintSqFt").value);

it("fills the termite footprint with the first floor the county drew, and the split once the home size is typed over", async () => {
  enriched = { ...HOME, ...DRAWN };
  const box = await termiteFootprint();
  await waitFor(() => expect(sqFt(box)).toBe(2800));
  fireEvent.change(box("homeSqFt"), { target: { value: "4000" } });
  await waitFor(() => expect(sqFt(box)).toBe(2000));
});

it("keeps a footprint staff typed", async () => {
  enriched = { ...HOME, ...DRAWN };
  const box = await termiteFootprint();
  fireEvent.change(box("termiteFootprintSqFt"), { target: { value: "2500" } });
  fireEvent.change(box("homeSqFt"), { target: { value: "4000" } });
  await waitFor(() => expect(Number(box("homeSqFt").value)).toBe(4000));
  expect(sqFt(box)).toBe(2500);
});

it("keeps the even split when the lookup has no drawing", async () => {
  enriched = HOME;
  const box = await termiteFootprint();
  await waitFor(() => expect(sqFt(box)).toBe(2100));
});
