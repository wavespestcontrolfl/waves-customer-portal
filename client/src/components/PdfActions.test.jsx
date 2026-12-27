// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PdfActions from "./PdfActions";
import PdfViewer from "./PdfViewer";

vi.mock("../lib/pdfDocument", () => ({
  openPdfBlob: async () => ({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }), loadingTask: { destroy() {} } }),
  drawPage: async () => document.createElement("canvas"),
}));

const pdf = { blob: new Blob(["%PDF-"]), filename: "sheet.pdf" };
const canShare = (share) => Object.assign(navigator, { canShare: () => true, share });
afterEach(() => { cleanup(); delete navigator.canShare; delete navigator.share; });
const tap = (name) => fireEvent.click(screen.getByRole("button", { name }));

it("shares the PDF file itself, and offers no Share where a browser cannot", async () => {
  const { unmount } = render(<PdfActions title="Sheet" getPdf={async () => pdf} />);
  expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  unmount();
  const share = vi.fn(async () => {});
  canShare(share);
  render(<PdfActions title="Sheet" getPdf={async () => pdf} />);
  tap("Share");
  await waitFor(() => expect(share).toHaveBeenCalled());
  const [file] = share.mock.calls[0][0].files;
  expect([file.name, file.type]).toEqual(["sheet.pdf", "application/pdf"]);
});

it("a share the browser wants a fresh tap for keeps the file for that tap; a closed share sheet is no failure", async () => {
  const getPdf = vi.fn(async () => pdf);
  const share = vi.fn().mockRejectedValueOnce(new DOMException("", "NotAllowedError")).mockRejectedValueOnce(new DOMException("", "AbortError"));
  canShare(share);
  render(<PdfActions title="Sheet" getPdf={getPdf} />);
  tap("Share");
  expect(await screen.findByText("Ready. Tap Share again.")).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "Share" })).toBeEnabled());
  tap("Share");
  await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
  expect(getPdf).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByText("Ready. Tap Share again.")).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says plainly when a file does not come, and passes on the server's own reason", async () => {
  const getPdf = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new Error("Too many PDF exports."));
  render(<PdfActions title="Sheet" getPdf={getPdf} />);
  tap("Open");
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not open this file. Try again.");
  await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeEnabled());
  tap("Open");
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Too many PDF exports."));
});

it("the open file fits the screen again when the phone is turned", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  let wide = 700;
  const box = vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => wide);
  render(<PdfViewer title="Sheet" pdf={pdf} onClose={() => {}} />);
  const page = await screen.findByRole("img", { name: "Page 1" });
  expect(page.style.width).toBe("700px");
  wide = 350;
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(page.style.width).toBe("350px"));
  box.mockRestore();
  vi.unstubAllGlobals();
});
