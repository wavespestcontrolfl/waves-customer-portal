// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import AdminPriceChangePage from "./AdminPriceChangePage";

afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([
  ["9:30 PM in Florida, already Dec 20 in UTC", "2026-12-20T02:30:00Z"],
  ["noon in Florida", "2026-12-19T17:00:00Z"],
])("counts the effective date in Eastern days at %s", (_when, now) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
  render(<AdminPriceChangePage />);
  const date = screen.getByLabelText("Effective date");
  // 35 days out, and never before the 30 Eastern days the server requires.
  expect(date).toHaveValue("2027-01-23");
  expect(date).toHaveAttribute("min", "2027-01-18");
});
