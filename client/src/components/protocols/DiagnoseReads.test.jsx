// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import DiagnoseReads from "./DiagnoseReads";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../tech/PestPhotos", () => ({ PestPhotoStrip: () => null }));

const READ = { id: "r1", by: "Adam", at: "2026-12-27T20:12:00Z", photos: [], names: [{ slug: "ghost-ant", name: "Ghost Ant", used: true, opened: true }, { slug: "pharaoh-ant", name: "Pharaoh Ant", used: false }], answer: null, right: null };
const DONE = { ...READ, id: "r2", at: "2026-12-26T20:12:00Z", answer: "other", right: false };
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
let list;
let save;
beforeEach(() => {
  list = reply({ sections: [{ name: "Pest", waiting: 1, named: 3, right: 2, reads: [READ, DONE] }, { name: "Lawn", waiting: 2, named: 0, right: 0, reads: [] }] });
  save = async () => reply({ right: true });
  adminFetch.mockReset().mockImplementation(async (_path, options) => (options ? save() : list));
});
afterEach(cleanup);
const show = async () => { render(<DiagnoseReads />); fireEvent.click(await screen.findByRole("button", { name: /^Pest/ })); };
const card = (day) => within(screen.getByRole("region", { name: new RegExp(`Adam · ${day}`) }));
const pick = (day, name) => act(async () => { fireEvent.click(card(day).getByRole("switch", { name })); });

it("counts what was right in each service, and leaves out a count of nothing", async () => {
  await show();
  expect(screen.getByRole("button", { name: /^Pest/ })).toHaveTextContent("1 to check2 of 3 right");
  expect(screen.getByRole("button", { name: /^Lawn/ })).toHaveTextContent(/^Lawn2 to check$/);
});

it("one tap names a read and counts it where it stands; another tap corrects it", async () => {
  await show();
  expect(card("Dec 27").getByRole("switch", { name: "Ghost Ant" })).not.toBeChecked();
  expect(card("Dec 26").getByText("Wrong")).toBeVisible();
  await pick("Dec 27", /^Ghost Ant/);
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/protocols/diagnose-reads/r1", { method: "POST", body: { answer: "ghost-ant" } });
  expect(card("Dec 27").getByText("Right")).toBeVisible();
  expect(card("Dec 27").getByRole("switch", { name: "Ghost Ant · opened by itself · Use tapped" })).toBeChecked(); // said only after he answered
  expect(screen.getByRole("button", { name: /^Pest/ })).toHaveTextContent(/^Pest3 of 4 right$/);
  save = async () => reply({ right: false });
  await pick("Dec 27", "Something else");
  expect(card("Dec 27").getByText("Wrong")).toBeVisible();
  expect(screen.getByRole("button", { name: /^Pest/ })).toHaveTextContent(/^Pest2 of 4 right$/);
});

it("an answer that did not save changes nothing and says so", async () => {
  await show();
  save = async () => { throw new Error("offline"); };
  await pick("Dec 27", /^Ghost Ant/);
  expect(screen.getByRole("alert")).toHaveTextContent("Could not save it. Try again.");
  expect(card("Dec 27").getByRole("switch", { name: /^Ghost Ant/ })).not.toBeChecked();
});

it("another login sees no card; a list that did not load says so", async () => {
  list = reply({}, 403);
  const { container } = render(<DiagnoseReads />);
  await act(async () => {});
  expect(container).toBeEmptyDOMElement();
  cleanup();
  list = reply({}, 500);
  render(<DiagnoseReads />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the Diagnose photos.");
});
