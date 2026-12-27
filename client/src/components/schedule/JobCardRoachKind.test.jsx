// @vitest-environment jsdom
// German or native on a cockroach visit (owner 2026-12-27): when it shows, what one tap sends, and what a failed save says.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import JobCardRoachKind from "./JobCardRoachKind";

function setup(roach, request = vi.fn(async () => ({}))) {
  const onSaved = vi.fn();
  const view = render(<JobCardRoachKind roach={roach} serviceId="visit-1" request={request} onSaved={onSaved} D={{}} />);
  return { request, onSaved, view };
}
const button = (name) => screen.getByRole("button", { name });
afterEach(cleanup);

it("shows nothing on any other visit", () => {
  expect(setup(undefined).view.container).toBeEmptyDOMElement();
});

it("saves the other roach with one tap and has the card read again", async () => {
  const { request, onSaved } = setup({ kind: "german" });
  expect(button("German")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(button("German"));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(button("Native"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(request.mock.calls).toEqual([["/admin/schedule/visit-1/roach-kind", { method: "PUT", body: JSON.stringify({ kind: "native" }) }]]);
});

it("a failed save says so and reads nothing again", async () => {
  const { onSaved } = setup({ kind: "german" }, vi.fn(async () => { throw new Error("down"); }));
  fireEvent.click(button("Native"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Not saved. Check your signal and try again.");
  expect(button("German")).toHaveAttribute("aria-pressed", "true");
  expect(onSaved).not.toHaveBeenCalled();
});
