// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import VisitDiagnose from "./VisitDiagnose";

const server = vi.hoisted(() => ({ answer: undefined }));
vi.mock("../protocols/IdentifySheet", () => ({ useIdentify: () => server.answer, default: () => <p>One photo</p> }));
vi.mock("../protocols/DiagnoseSheet", () => ({ default: () => <p>Old lawn read</p> }));
vi.mock("../protocols/PhotoDiagnosis", () => ({ default: ({ line, grass, visitId, other }) => <><p>{`New read: ${line}, ${grass}`}</p><p>{`Stop ${visitId}`}</p>{other}</> }));
afterEach(cleanup);

it.each([
  ["waits for the server", undefined, "lawn", "Loading"],
  ["keeps the lawn's own while it is not given to this login", { enabled: true, diagnose: false }, "lawn", "Old lawn read"],
  ["keeps the one photo when the server is out of reach", null, "tree_shrub", "One photo"],
  ["reads a tree or shrub as one, not as a pest", { enabled: true, diagnose: true }, "tree_shrub", "New read: tree_shrub, null"],
  ["reads a roach visit as pest work", { enabled: true, diagnose: true }, "cockroach", "New read: pest, null"],
])("%s", (_name, answer, serviceLine, words) => {
  server.answer = answer;
  render(<VisitDiagnose card={{ serviceLine }} onOther={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText(words)).toBeVisible();
});

it("reads a palm visit as tree and shrub work, for that stop", () => {
  server.answer = { enabled: true, diagnose: true };
  render(<VisitDiagnose card={{ serviceLine: "palm", serviceId: "v1" }} onOther={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText("New read: tree_shrub, null")).toBeVisible();
  expect(screen.getByText("Stop v1")).toBeVisible();
});

it("goes by the visit's own grass", () => {
  server.answer = { enabled: true, diagnose: true };
  render(<VisitDiagnose card={{ serviceLine: "lawn", lawnGrass: { grassType: "bahia" } }} onOther={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText("New read: lawn, bahia")).toBeVisible();
});

it("offers no product for a finding, only the way to the visit's other products", () => {
  server.answer = { enabled: true, diagnose: true };
  const onOther = vi.fn();
  render(<VisitDiagnose card={{ serviceLine: "pest", products: [{ id: "taurus", name: "Taurus SC" }] }} onOther={onOther} onClose={vi.fn()} />);
  expect(screen.queryByText(/Taurus/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Other products" }));
  expect(onOther).toHaveBeenCalledOnce();
});
