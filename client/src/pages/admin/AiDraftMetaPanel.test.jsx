// @vitest-environment jsdom
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiDraftError, useRichAiDraft } from "./AiDraftMetaPanel";

const digits = (phone) => String(phone || "").replace(/\D/g, "");

// A small text box with the AI draft hook, synthetic numbers only. No request leaves the test.
function Harness({ fetchAiDraft, initialTo = "+19415550101" }) {
  const [msgBody, setMsgBody] = useState("");
  const [toNumber, setToNumber] = useState(initialTo);
  const { aiDraftError, runAiDraft } = useRichAiDraft({
    ownerId: "test-owner", draftRecipientKey: `sms:${digits(toNumber)}`, customer: null, customerMessages: [], messages: [],
    toNumber, fromNumber: "+19415550100", selectedCustomerId: null, replyContext: null,
    msgBody, setMsgBody, setDraftForRecipient: () => {}, phoneKey: digits, smsThreadKey: digits,
  });
  return (
    <div>
      <textarea aria-label="Message" value={msgBody} onChange={(e) => setMsgBody(e.target.value)} />
      <button type="button" onClick={() => runAiDraft(fetchAiDraft)}>AI Draft</button>
      <button type="button" onClick={() => setToNumber("+19415550102")}>Next chat</button>
      <AiDraftError error={aiDraftError} />
    </div>
  );
}

const failing = () => Promise.reject(new Error("Server busy"));
const draftButton = () => screen.getByRole("button", { name: "AI Draft" });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("AI draft errors", () => {
  it("shows a failed draft in the page, not a browser pop-up", async () => {
    const popup = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<Harness fetchAiDraft={failing} />);
    fireEvent.click(draftButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("AI draft failed: Server busy");
    expect(popup).not.toHaveBeenCalled();
  });

  it("asks for a To number in the page", () => {
    const popup = vi.spyOn(window, "alert").mockImplementation(() => {});
    const fetchAiDraft = vi.fn();
    render(<Harness fetchAiDraft={fetchAiDraft} initialTo="" />);
    fireEvent.click(draftButton());
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a To number first.");
    expect(fetchAiDraft).not.toHaveBeenCalled();
    expect(popup).not.toHaveBeenCalled();
  });

  it("clears the error when the text changes or another chat opens", async () => {
    render(<Harness fetchAiDraft={failing} />);
    fireEvent.click(draftButton());
    await screen.findByRole("alert");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hi" } });
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(draftButton());
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Next chat" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a draft that works clears the last error", async () => {
    let fail = true;
    render(<Harness fetchAiDraft={() => (fail ? failing() : Promise.resolve({ draft: "Thanks for the note." }))} />);
    fireEvent.click(draftButton());
    await screen.findByRole("alert");
    fail = false;
    fireEvent.click(draftButton());
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("Thanks for the note."));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
