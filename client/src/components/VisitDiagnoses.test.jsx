// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../lib/adminFetch";
import VisitDiagnoses from "./VisitDiagnoses";

vi.mock("../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
const photo = { ok: true, blob: async () => new Blob(["x"]) };
beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:one");
  URL.revokeObjectURL = vi.fn();
  adminFetch.mockReset().mockResolvedValue(photo);
});
afterEach(cleanup);
const show = async (...diagnoses) => { render(<VisitDiagnoses diagnoses={diagnoses} />); await act(async () => {}); };

it("shows each photo with the name, and a tap opens it full size", async () => {
  await show({ id: "r1", name: "Ghost Ant", photos: 2 });
  expect(screen.getByText("Ghost Ant")).toBeVisible();
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(["/tech/snap-id/read/r1/photo/0", "/tech/snap-id/read/r1/photo/1"]);
  fireEvent.click(screen.getByRole("button", { name: "Enlarge: Ghost Ant, photo 2" }));
  expect(screen.getByRole("dialog", { name: "Ghost Ant, photo 2" })).toBeVisible();
});

it("says when nobody named it, and shows nothing for a visit with none", async () => {
  await show({ id: "r1", name: null, photos: 1 });
  expect(screen.getByText("Not named")).toBeVisible();
  cleanup();
  const { container } = render(<VisitDiagnoses />);
  expect(container).toBeEmptyDOMElement();
});

it("a photo that did not load is asked for again with a tap", async () => {
  adminFetch.mockResolvedValueOnce({ ok: false, status: 500 });
  await show({ id: "r1", name: "Ghost Ant", photos: 1 });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load again: Ghost Ant, photo 1" })); });
  expect(screen.getByRole("button", { name: "Enlarge: Ghost Ant, photo 1" })).toBeEnabled();
});
