// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import VisitDiagnose from "./VisitDiagnose";

const server = vi.hoisted(() => ({ answer: undefined }));
vi.mock("../protocols/IdentifySheet", () => ({ useIdentify: () => server.answer, default: () => <p>One photo</p> }));
vi.mock("../protocols/DiagnoseSheet", () => ({ default: () => <p>Old lawn read</p> }));
vi.mock("../protocols/PhotoDiagnosis", () => ({ default: ({ line, grass }) => <p>{`New read: ${line}, ${grass}`}</p> }));
afterEach(cleanup);

it.each([
  ["waits for the server", undefined, "lawn", "Loading"],
  ["keeps the lawn's own while it is not given to this login", { enabled: true, diagnose: false }, "lawn", "Old lawn read"],
  ["keeps the one photo when the server is out of reach", null, "tree_shrub", "One photo"],
  ["reads a tree or shrub as one, not as a pest", { enabled: true, diagnose: true }, "tree_shrub", "New read: tree_shrub, null"],
  ["reads a roach visit as pest work", { enabled: true, diagnose: true }, "cockroach", "New read: pest, null"],
])("%s", (_name, answer, serviceLine, words) => {
  server.answer = answer;
  render(<VisitDiagnose card={{ serviceLine }} colors={{}} onOther={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText(words)).toBeVisible();
});

it("goes by the visit's own grass", () => {
  server.answer = { enabled: true, diagnose: true };
  render(<VisitDiagnose card={{ serviceLine: "lawn", lawnGrass: { grassType: "bahia" } }} colors={{}} onOther={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText("New read: lawn, bahia")).toBeVisible();
});
