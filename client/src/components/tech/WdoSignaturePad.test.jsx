// @vitest-environment jsdom
// The licensee's signature covers the saved report, so the box waits while edits are unsaved.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WdoSignaturePad from "./WdoSignaturePad";

const INK = "data:image/png;base64,AA==";
let posts;

const pad = (waitReason) => (
  <WdoSignaturePad projectId="p1" defaultSignerName="Synthetic Licensee" defaultSignerIdCard="JE000000" waitReason={waitReason} />
);

beforeEach(() => {
  posts = [];
  vi.stubGlobal("React", React);
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const still = () => {};
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ clearRect: still, beginPath: still, moveTo: still, lineTo: still, stroke: still });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(INK);
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    posts.push({ url: String(url), method: options.method, ...JSON.parse(options.body || "{}") });
    return { ok: true, status: 200, json: async () => ({ signer_name: "Synthetic Licensee" }) };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

it("stores no signature while edits are unsaved, and keeps the ink for after the save", async () => {
  const view = render(pad("Save your changes first."));
  const box = view.container.querySelector("canvas");
  fireEvent.mouseDown(box, { clientX: 5, clientY: 5 });
  fireEvent.mouseMove(box, { clientX: 40, clientY: 20 });
  fireEvent.mouseUp(box);
  const save = screen.getByRole("button", { name: "Save signature" });
  expect(screen.getByRole("alert")).toHaveTextContent("Save your changes first.");
  expect(save).toBeDisabled();

  view.rerender(pad(""));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(save);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({ url: "/api/admin/projects/p1/wdo-signature", signature: INK, signer_id_card: "JE000000" });
});

it("asks before it removes a saved signature", async () => {
  render(<WdoSignaturePad projectId="p1" signature={{ signed: true, signer_name: "Synthetic Licensee" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Clear & re-sign" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Clear & re-sign" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Clear & re-sign" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({ url: "/api/admin/projects/p1/wdo-signature", method: "DELETE" });
});
