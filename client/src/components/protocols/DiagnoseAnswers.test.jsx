// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import DiagnoseAnswers from "./DiagnoseAnswers";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../tech/PestPhotos", () => ({ PestPhotoThumb: () => null }));
vi.mock("../ProductPhoto", () => ({ ProductPhotoById: () => null }));

const gel = { id: "1", name: "Advion Ant Bait Gel", ready: true };
const GHOST = { slug: "ghost-ant", hash: "h1", section: "Pest", name: "Ghost Ant", answer: "use", check: "Look at the body color", sign: "Dark head, pale body and legs", where: "Along the trail.", never: "Never spray on the bait.", use: { amount: "0.5 g per spot", products: [gel], repeat: "After 7 days", limits: "Twice a year", grass: ["Not on Bahia."] }, approved: false };
const MAGNESIUM = { ...GHOST, slug: "magnesium", hash: "h2", section: "Palms", name: "Magnesium", never: undefined, better: { line: "Works better.", amount: "3 lb per palm", limits: "Six weeks from fertilizer", products: [{ id: null, name: "Kieserite", ready: false }] } };
const SMUT = { slug: "smut", hash: "h3", section: "Palms", name: "False Smut", answer: "leave", check: "Rub a bump", sign: "Stays on", line: "Leave it. It only marks the leaves.", approved: true };
const BUTT_ROT = { slug: "rot", hash: "h4", section: "Palms", name: "Butt Rot", answer: "adam", check: "Look low", sign: "Hard shelf", line: "No cure.", approved: false };
const FALLING = { ...BUTT_ROT, slug: "falling", name: "Trunk Rot", urgent: true };
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
let saves;
beforeEach(() => {
  saves = async () => reply({ success: true });
  adminFetch.mockReset().mockImplementation((path, options) => (options ? saves(path, options) : Promise.resolve(reply({ answers: [GHOST, MAGNESIUM, SMUT, BUTT_ROT, FALLING] }))));
});
afterEach(cleanup);
const show = async (section) => { render(<DiagnoseAnswers />); fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${section}`) })); };
const line = (name) => within(screen.getByRole("region", { name }));

it("counts what is approved in each service and shows a line as the technician will read it", async () => {
  await show("Pest");
  expect(screen.getByRole("button", { name: /^Pest/ })).toHaveTextContent("0 of 1 approved");
  expect(screen.getByRole("button", { name: /^Palms/ })).toHaveTextContent("1 of 4 approved");
  expect(line("Ghost Ant").getAllByText("Advion Ant Bait Gel")[0]).toBeVisible();
  for (const text of ["Dark head, pale body and legs", "0.5 g per spot", "Along the trail.", "Never spray on the bait.", "Again: After 7 days", "Limits: Twice a year", "Not on Bahia."]) expect(line("Ghost Ant").getByText(text)).toBeVisible();
});

it("approves the line he read, by its hash, and takes it back", async () => {
  await show("Pest");
  await act(async () => { fireEvent.click(line("Ghost Ant").getByRole("button", { name: "Approve" })); });
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/protocols/diagnose-answers/ghost-ant/approve", { method: "POST", body: { hash: "h1" } });
  expect(line("Ghost Ant").getByText("Approved")).toBeVisible();
  await act(async () => { fireEvent.click(line("Ghost Ant").getByRole("button", { name: "Undo" })); });
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/protocols/diagnose-answers/ghost-ant/approve", { method: "DELETE" });
  expect(line("Ghost Ant").getByRole("button", { name: "Approve" })).toBeVisible();
});

it("leaves a line waiting when it changed since or could not be saved", async () => {
  await show("Pest");
  saves = async () => reply({}, 409);
  await act(async () => { fireEvent.click(line("Ghost Ant").getByRole("button", { name: "Approve" })); });
  expect(screen.getByRole("alert")).toHaveTextContent("That line changed. Read it again.");
  saves = async () => { throw new Error("offline"); };
  await act(async () => { fireEvent.click(line("Ghost Ant").getByRole("button", { name: "Approve" })); });
  expect(screen.getByRole("alert")).toHaveTextContent("Could not save it. Try again.");
  expect(line("Ghost Ant").getByRole("button", { name: "Approve" })).toBeEnabled();
});

it("shows a product we do not carry, one to leave and one for Adam", async () => {
  await show("Palms");
  expect(line("Magnesium").getByText("Works better. Not on our shelf yet.")).toBeVisible();
  expect(line("Magnesium").getByText("Technicians cannot see Kieserite yet.")).toBeVisible();
  expect(line("Magnesium").getByText("Limits: Six weeks from fertilizer")).toBeVisible();
  expect(line("False Smut").getByText("Leave it. It only marks the leaves.")).toBeVisible();
  expect(line("Butt Rot").getByText("Do not treat or quote it. Finish the visit.")).toBeVisible();
  expect(line("Trunk Rot").getByText("Do not treat or quote it. Call Adam now.")).toBeVisible();
});

it("shows nothing to a login that is not the owner's, and says so when the list cannot load", async () => {
  adminFetch.mockResolvedValue(reply({}, 403));
  const { container } = render(<DiagnoseAnswers />);
  await act(async () => {});
  expect(container).toBeEmptyDOMElement();
  cleanup();
  adminFetch.mockResolvedValue(reply({}, 500));
  render(<DiagnoseAnswers />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the Diagnose answers.");
});
