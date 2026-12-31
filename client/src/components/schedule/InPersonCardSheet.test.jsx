// @vitest-environment jsdom
// The card screen (GATE_IN_PERSON_CARD, owner 2026-12-29).
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";

vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,QR") } }));
import QRCode from "qrcode";
import InPersonCardSheet, { POLL_INTERVAL_MS } from "./InPersonCardSheet";

const SECURE = "https://portal.example.test/secure/tok123";
const LINK = { action: "link_created", reason: "created", secureUrl: SECURE, requestId: "req-1", saveOnly: false, canText: true };

function open({ link = LINK, text = { action: "sent", reason: "sent" }, saved = () => false } = {}) {
  const fetcher = vi.fn(async (path) => {
    const answer = path.endsWith("/in-person/text") ? text : path.endsWith("/in-person") ? link : { saved: saved() };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const onClose = vi.fn();
  render(<InPersonCardSheet visitId="visit-1" firstName="Pat" adminFetch={fetcher} onClose={onClose} />);
  return { fetcher, onClose };
}

// The Waves Admin app's side of the bridge.
function installAdminApp(capabilities = ["handoffOpen"]) {
  const messages = [];
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (message) => {
    messages.push(message);
    if (message.type === "capabilities") queueMicrotask(() => window.dispatchEvent(new CustomEvent("wavesadmin:capabilities", { detail: { requestId: message.requestId, capabilities } })));
  } } } };
  const sent = () => messages.find((m) => m.type === "handoffOpen");
  return { sent, answer: (status, extra = {}) => window.dispatchEvent(new CustomEvent("wavesadmin:handoff", { detail: { requestId: sent().requestId, status, ...extra } })) };
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); delete window.webkit; });

describe("InPersonCardSheet", () => {
  it("shows the code for the visit's own link, and no form button outside the app", async () => {
    const { fetcher } = open();
    expect(await screen.findByText("Scan to save a card")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Card for Auto Pay" })).toBeInTheDocument();
    expect(screen.getByText("No charge today")).toBeInTheDocument();
    expect(QRCode.toDataURL).toHaveBeenCalledWith(SECURE, expect.anything());
    expect(fetcher).toHaveBeenCalledWith("/admin/schedule/visit-1/card-request/in-person", { method: "POST" });
    expect(screen.queryByRole("button", { name: "Fill in here" })).toBeNull();
  });

  it("a customer whose card is only saved never reads Auto Pay", async () => {
    open({ link: { ...LINK, saveOnly: true } });
    expect(await screen.findByRole("heading", { name: "Save a card" })).toBeInTheDocument();
    expect(screen.queryByText(/Auto Pay/)).toBeNull();
  });

  it("no Text the link when this login may not text", async () => {
    open({ link: { ...LINK, canText: false } });
    await screen.findByText("Scan to save a card");
    expect(screen.queryByRole("button", { name: "Text the link" })).toBeNull();
  });

  it("sends nothing until Text the link, sends once on a double tap, and keeps the code up", async () => {
    const { fetcher } = open();
    const button = await screen.findByRole("button", { name: "Text the link" });
    const texts = () => fetcher.mock.calls.filter(([path]) => path.endsWith("/text"));
    expect(texts()).toHaveLength(0);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText("Texted to Pat")).toBeInTheDocument();
    expect(texts()).toHaveLength(1);
    expect(screen.getByText("Scan to save a card")).toBeInTheDocument();
  });

  it.each([
    [{ action: "skipped", reason: "link_already_sent" }, "Already texted", "status"],
    [{ action: "skipped", reason: "no_customer_phone" }, "No phone number on file for this customer", "alert"],
    [new Error("down"), "The text did not send.", "alert"],
  ])("says plainly when the text did not go out (%j)", async (text, words, role) => {
    open({ text });
    fireEvent.click(await screen.findByRole("button", { name: "Text the link" }));
    await waitFor(() => expect(screen.getByRole(role)).toHaveTextContent(words));
  });

  it("turns to Card saved when the customer finishes, and Done says so", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let done = false;
    const { fetcher, onClose } = open({ saved: () => done });
    await screen.findByText("Scan to save a card");
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
    expect(fetcher).toHaveBeenCalledWith("/admin/schedule/visit-1/card-request?requestId=req-1");
    expect(screen.queryByText("Card saved")).toBeNull();
    done = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
    expect(screen.getByText("Card saved")).toBeInTheDocument();
    const asked = fetcher.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3); });
    expect(fetcher.mock.calls).toHaveLength(asked);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledWith({ saved: true });
  });

  it.each([
    [{ action: "skipped", reason: "payer_billed" }, "Someone else pays for this visit."],
    [{ action: "skipped", reason: "unresolved_billing_party_hold" }, "We do not know yet who pays for this visit."],
    [{ action: "auto_secured", reason: "saved_method_satisfied" }, "Auto Pay is on with the saved card."],
  ])("no code: says why (%j)", async (link, words) => {
    open({ link });
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Text the link" })).toBeNull();
  });

  it("a failed load is one red line with Retry", async () => {
    const { fetcher } = open({ link: new Error("down") });
    expect(await screen.findByRole("alert")).toHaveTextContent("The code did not load.");
    fetcher.mockResolvedValue(LINK);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Scan to save a card")).toBeInTheDocument();
  });

  it("Fill in here opens the page in the app, then checks the card", async () => {
    const app = installAdminApp();
    open({ saved: () => true });
    fireEvent.click(await screen.findByRole("button", { name: "Fill in here" }));
    await waitFor(() => expect(app.sent()).toMatchObject({ url: `${SECURE}?handoff=1`, firstName: "Pat" }));
    expect(screen.queryByText("Card saved")).toBeNull();
    await act(async () => { app.answer("ended"); });
    expect(await screen.findByText("Card saved")).toBeInTheDocument();
  });

  it("a form that did not open says so and leaves the code", async () => {
    const app = installAdminApp();
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Fill in here" }));
    await waitFor(() => expect(app.sent()).toBeTruthy());
    await act(async () => { app.answer("failed"); });
    expect(await screen.findByRole("alert")).toHaveTextContent("The form did not open.");
    expect(screen.getByText("Scan to save a card")).toBeInTheDocument();
  });
});
