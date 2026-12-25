// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import SopsPage from "./SopsPage";

vi.mock("../../components/protocols/ProtocolGlancePanel", () => ({ default: ({ view }) => <div>Library: {view}</div> }));
vi.mock("../../components/protocols/SopStepReports", () => ({ default: () => <div>Steps marked wrong</div> }));
vi.mock("../../components/protocols/PestPhotoLibrary", () => ({ default: () => <div>Pest ID photos</div> }));
afterEach(cleanup);

const Address = () => <output>{useLocation().search}</output>;
const header = ({ secondarySections, secondaryActiveKey, onSecondaryChange, secondaryAriaLabel }) => (
  <nav aria-label={secondaryAriaLabel}>
    {secondarySections.map(({ key, label }) => <button key={key} aria-current={key === secondaryActiveKey} onClick={() => onSecondaryChange(key)}>{label}</button>)}
  </nav>
);
const show = (search, isAdmin) => render(
  <MemoryRouter initialEntries={[`/admin/dispatch?${search}`]}><SopsPage renderHubHeader={header} isAdmin={isAdmin} /><Address /></MemoryRouter>);

it("keeps the view in the address, and leaves a saved link to one SOP behind", () => {
  show("tab=protocols&date=2026-12-25&serviceKey=mosquito_monthly&month=Apr&card=3", false);
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["All", "Lawn", "Tree & Shrub", "Pest"]);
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
