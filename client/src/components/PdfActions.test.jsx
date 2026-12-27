// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PdfActions from "./PdfActions";
import PdfViewer from "./PdfViewer";
import { drawPage } from "../lib/pdfDocument";

vi.mock("../lib/pdfDocument", () => ({
  openPdfBlob: async () => ({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }), loadingTask: { destroy() {} } }),
  drawPage: vi.fn(async () => document.createElement("canvas")),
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

async function openFile(wide) {
  vi.stubGlobal("IntersectionObserver", class { constructor(seen) { this.seen = seen; } observe() { this.seen([{ isIntersecting: true }]); } disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => wide.now);
  render(<PdfViewer title="Sheet" pdf={pdf} onClose={() => {}} />);
  return (await screen.findByRole("img", { name: "Page 1" })).parentElement;
}
const endFile = () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); };

it("the open file fits the screen again when the phone is turned", async () => {
  const wide = { now: 700 };
  await openFile(wide);
  const drawnWide = () => drawPage.mock.lastCall?.[2];
  await waitFor(() => expect(drawnWide()).toBe(700));
  wide.now = 350;
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(drawnWide()).toBe(350));
  endFile();
});

it("two fingers enlarge the file and not the app, up to three times; one finger only scrolls", async () => {
  const sheet = await openFile({ now: 300 });
  const pages = screen.getByRole("group", { name: "Pages" });
  const fingers = (gap) => ({ touches: [{ clientX: 100, clientY: 50 }, { clientX: 100 + gap, clientY: 50 }] });
  // fireEvent answers false once the browser's own answer to the touch was stopped.
  expect(fireEvent.touchMove(pages, { touches: [{ clientX: 100, clientY: 50 }] })).toBe(true);
  fireEvent.touchStart(pages, fingers(40));
  expect(fireEvent.touchMove(pages, fingers(80))).toBe(false);
  fireEvent.touchEnd(pages, { touches: [] });
  expect(sheet.style.width).toBe("200%");
  fireEvent.touchStart(pages, fingers(40));
  fireEvent.touchMove(pages, fingers(400));
  fireEvent.touchEnd(pages, { touches: [] });
  expect(sheet.style.width).toBe("300%");
  expect(screen.getByRole("button", { name: "Larger" })).toBeDisabled();
  tap("Smaller");
  expect(sheet.style.width).toBe("200%");
  expect(fireEvent(pages, new Event("gesturestart", { bubbles: true, cancelable: true }))).toBe(false);
  endFile();
});
