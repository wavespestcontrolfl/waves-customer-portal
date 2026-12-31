// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import SopsPage from "./SopsPage";

vi.mock("../../components/protocols/SopLibrary", () => ({ default: ({ view, children }) => <div>Library: {view}{children}</div> }));
vi.mock("../../components/protocols/SopStepReports", () => ({ default: () => <div>Steps marked wrong</div> }));
vi.mock("../../components/protocols/PestPhotoLibrary", () => ({ default: () => <div>Pest ID photos</div> }));
const identify = vi.hoisted(() => ({ answer: null }));
vi.mock("../../components/protocols/IdentifySheet", () => ({
  useIdentify: () => identify.answer,
  default: ({ line, canSaveExample, onClose }) => <div role="dialog">Identify for {line || "any"}, saves examples: {String(canSaveExample)}<button type="button" onClick={onClose}>Close</button></div>,
}));
vi.mock("../../components/protocols/DiagnoseSheet", () => ({ default: ({ onClose }) => <div role="dialog">Diagnose a lawn<button type="button" onClick={onClose}>Close</button></div> }));
vi.mock("../../components/protocols/PhotoDiagnosis", () => ({ default: ({ line }) => <div role="dialog">New Diagnose for {line || "any"}</div> }));
vi.mock("../../components/protocols/MixSheet", () => ({
  default: ({ lines, onClose }) => <div role="dialog">Mix for {lines?.join(", ") || "any"}<button type="button" onClick={onClose}>Close</button></div>,
}));
afterEach(() => { cleanup(); identify.answer = null; });

const Address = () => <output>{useLocation().search}</output>;
const header = ({ actions, secondarySections, secondaryActiveKey, onSecondaryChange, secondaryAriaLabel }) => (
  <nav aria-label={secondaryAriaLabel}>
    {actions.map(({ label, onClick }) => <button key={label} onClick={onClick}>{label}</button>)}
    {secondarySections.map(({ key, label }) => <button key={key} aria-current={key === secondaryActiveKey} onClick={() => onSecondaryChange(key)}>{label}</button>)}
  </nav>
);
const show = (search, isAdmin) => render(
  <MemoryRouter initialEntries={[`/admin/dispatch?${search}`]}><SopsPage renderHubHeader={header} isAdmin={isAdmin} /><Address /></MemoryRouter>);

it("keeps the view in the address, and leaves a saved link to one SOP behind", () => {
  show("tab=protocols&date=2026-12-25&serviceKey=mosquito_monthly&month=Apr&card=3", false);
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Mix", "All", "Lawn", "Tree & Shrub", "Pest"]);
  expect(screen.getByText("Library: all")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Pest" }));
  expect(screen.getByText("Library: pest")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("?tab=protocols&date=2026-12-25&view=pest");
  fireEvent.click(screen.getByRole("button", { name: "All" }));
  expect(screen.getByRole("status")).toHaveTextContent(/^\?tab=protocols&date=2026-12-25$/);
});

it("shows All for a view it does not know", () => {
  show("tab=protocols&view=ready", false);
  expect(screen.getByText("Library: all")).toBeVisible();
});

it("gives the steps marked wrong and the photos to approve to the office only, on All", () => {
  show("tab=protocols", true);
  expect(screen.getByText("Steps marked wrong")).toBeVisible();
  expect(screen.getByText("Pest ID photos")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
  expect(screen.queryByText("Steps marked wrong")).toBeNull();
  expect(screen.queryByText("Pest ID photos")).toBeNull();
  cleanup();
  show("tab=protocols", false);
  expect(screen.queryByText("Steps marked wrong")).toBeNull();
  expect(screen.queryByText("Pest ID photos")).toBeNull();
});

it("offers Identify on every view, where the server says it is on, for the line of that view", () => {
  identify.answer = { enabled: true, canSaveExample: false };
  show("tab=protocols", false);
  fireEvent.click(screen.getByRole("button", { name: "Identify" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Identify for any, saves examples: false");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Tree & Shrub" }));
  fireEvent.click(screen.getByRole("button", { name: "Identify" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Identify for tree_shrub");
});

it("offers Mix on every view, for the services of that view", () => {
  show("tab=protocols", false);
  for (const [view, lines] of [["All", "any"], ["Lawn", "lawn"], ["Tree & Shrub", "tree_shrub"], ["Pest", "pest, termite, mosquito, rodent"]]) {
    fireEvent.click(screen.getByRole("button", { name: view }));
    fireEvent.click(screen.getByRole("button", { name: "Mix" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(`Mix for ${lines}`);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  }
});

it("offers Diagnose on Lawn only, between Mix and Identify", () => {
  identify.answer = { enabled: true };
  show("tab=protocols&view=lawn", false);
  expect(screen.getAllByRole("button").slice(0, 3).map((button) => button.textContent)).toEqual(["Mix", "Diagnose", "Identify"]);
  fireEvent.click(screen.getByRole("button", { name: "Diagnose" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Diagnose a lawn");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  for (const view of ["All", "Tree & Shrub", "Pest"]) {
    fireEvent.click(screen.getByRole("button", { name: view }));
    expect(screen.queryByRole("button", { name: "Diagnose" })).toBeNull();
  }
});

it("opens a tool from a link, and takes it out of the address when it closes", () => {
  show("tab=protocols&view=lawn&tool=Diagnose", false);
  expect(screen.getByRole("dialog")).toHaveTextContent("Diagnose a lawn");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(/^\?tab=protocols&view=lawn$/);
});

it("opens nothing for a tool this view or this login does not have", () => {
  for (const search of ["tab=protocols&tool=Diagnose", "tab=protocols&view=lawn&tool=Identify"]) {
    show(search, false);
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
  }
});

it("has one Diagnose on every view for a login that gets it, and a saved Identify link opens it", () => {
  identify.answer = { enabled: true, diagnose: true };
  show("tab=protocols&tool=Identify", false);
  expect(screen.getAllByRole("button").slice(0, 3).map((button) => button.textContent)).toEqual(["Mix", "Diagnose", "All"]);
  expect(screen.getByRole("dialog")).toHaveTextContent("New Diagnose for any");
  fireEvent.click(screen.getByRole("button", { name: "Tree & Shrub" }));
  fireEvent.click(screen.getByRole("button", { name: "Diagnose" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("New Diagnose for tree_shrub");
});
