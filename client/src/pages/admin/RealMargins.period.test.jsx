// @vitest-environment jsdom
// Pricing > Margins while it loads: the last copy, and a change of period.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "./real-margins.fixture.json";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));
vi.mock("../../components/ProductPhoto", () => ({ BesideProductPhoto: ({ children }) => <span>{children}</span>, ProductPhotoById: () => null }));

import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import RealMargins from "./RealMargins";

const answer = (leftOut, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve({ ...fixture, leftOut }) });
const show = () => render(<MemoryRouter><RealMargins lastPriceRequest={{ current: Promise.resolve() }} /></MemoryRouter>);
const pick = (months) => fireEvent.change(screen.getByLabelText("Time"), { target: { value: String(months) } });
const THREE = /^3 finished visits without costs/;
const TWELVE = /^12 finished visits without costs/;

beforeEach(() => { localStorage.setItem("waves_admin_token", "synthetic"); adminFetch.mockReset().mockImplementation((url) => answer(Number(url.split("=")[1]))); });
afterEach(() => { cleanup(); localStorage.clear(); _resetAdminReadCacheForTests(); });

it("keeps the old figures under their own period's name until the new ones are in", async () => {
  show();
  await screen.findByText(THREE);
  const twelve = Promise.withResolvers();
  adminFetch.mockImplementation(() => twelve.promise);
  pick(12);
  await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/job-costs/margins?months=12"));
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("3 months");
  expect(screen.getByText(THREE).parentElement).toHaveAttribute("aria-busy", "true");
  twelve.resolve(await answer(12));
  expect((await screen.findByText(TWELVE)).parentElement).toHaveAttribute("aria-busy", "false");
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("12 months");
});

it("opens with the last copy of each period, and before there is one holds the room of the page", async () => {
  const first = show();
  expect(screen.getByText("Loading margins…").closest(".space-y-5")).toHaveClass("min-h-[1600px]");
  expect((await screen.findByText(THREE)).closest(".min-h-\\[1600px\\]")).toBeNull();
  pick(12);
  await screen.findByText(TWELVE);
  first.unmount();
  adminFetch.mockImplementation(() => new Promise(() => {}));
  show();
  expect(screen.getByText(THREE)).toBeInTheDocument();
  expect(screen.queryByText("Loading margins…")).not.toBeInTheDocument();
  pick(12);
  expect(screen.getByText(TWELVE)).toBeInTheDocument();
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("12 months");
});

it("shows no figure of another period when the one asked for does not load, and Retry reads it", async () => {
  show();
  await screen.findByText(THREE);
  adminFetch.mockImplementation(() => answer(0, false));
  pick(12);
  expect(await screen.findByText("The margins did not load.")).toBeInTheDocument();
  expect(screen.getByLabelText("Time")).toHaveDisplayValue("12 months");
  expect(screen.queryByText(THREE)).not.toBeInTheDocument();
  adminFetch.mockImplementation(() => answer(12));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(TWELVE)).toBeInTheDocument();
});
