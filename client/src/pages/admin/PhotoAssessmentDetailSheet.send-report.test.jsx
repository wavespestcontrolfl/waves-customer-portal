// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PhotoAssessmentDetailSheet from "./PhotoAssessmentDetailSheet";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
// The report tab embeds the customer's page; the send dialog does not need it.
vi.mock("./PhotoAssessmentsPage", () => ({ stageOf: () => ({ key: "analyzed", label: "Analyzed" }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const SEND = `/admin/photo-assessments/lawn/${ID}/send-report`;
const ok = (data) => ({ ok: true, json: async () => data });
const outcome = (over = {}) => ({ sent: true, blocked: false, uncertain: false, error: null, ...over });
const REPORT_URL = "https://portal.example.invalid/lawn-report/token";

// Opens the sheet on one assessment and its Send report dialog. `detail`
// overrides the detail payload; `sendResult` is what the send answers.
async function openSendDialog({ canText, contact = { first_name: "Dana", email: "dana@example.invalid", phone: "(941) 555-0142" }, customer = null, sendResult } = {}) {
  adminFetch.mockImplementation((path) => {
    if (path === SEND) return Promise.resolve(sendResult || ok({ success: true, sent: true, channels: { email: outcome() }, reportUrl: REPORT_URL }));
    return Promise.resolve(ok({
      assessment: { id: ID, type: "lawn", status: "analyzed", headline: "Lawn read", contact, can_release: true, can_text_report: canText, report_url: null },
      photos: [],
      customer,
    }));
  });
  render(<PhotoAssessmentDetailSheet open type="lawn" id={ID} onClose={() => {}} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send" }));
  return within(screen.getByRole("dialog", { name: "Send report to customer" }));
}
const sendBy = (dialog, method) => {
  for (const [name, on] of [["Email", method !== "sms"], ["Text message", method !== "email"]]) {
    const control = dialog.getByRole("switch", { name });
    if ((control.getAttribute("aria-checked") === "true") !== on) fireEvent.click(control);
  }
};
const submit = (dialog) => act(async () => fireEvent.click(dialog.getByRole("button", { name: "Send" })));
const sentBody = () => adminFetch.mock.calls.find(([path]) => path === SEND)[1].body;

describe("switch off (can_text_report false)", () => {
  it("is the email-only dialog: no channel choice, no phone field, and the request carries the email alone", async () => {
    const dialog = await openSendDialog({ canText: false });
    expect(dialog.queryByRole("group", { name: "Send by" })).not.toBeInTheDocument();
    expect(dialog.queryByLabelText("Mobile number")).not.toBeInTheDocument();
    expect(dialog.getByText(/This emails the tokenized report link/)).toBeInTheDocument();
    expect(dialog.getByLabelText("Recipient email")).toHaveValue("dana@example.invalid");

    await submit(dialog);
    expect(sentBody()).toEqual({ email: "dana@example.invalid" });
    expect(dialog.getByText("Report emailed to dana@example.invalid.")).toBeInTheDocument();
    expect(dialog.getByDisplayValue(REPORT_URL)).toBeInTheDocument();
  });

  it("an email that did not go out keeps its wording and the link", async () => {
    const dialog = await openSendDialog({
      canText: false,
      sendResult: ok({ success: true, sent: false, channels: { email: outcome({ sent: false, error: "Email is not configured — copy the report link instead." }) }, reportUrl: REPORT_URL }),
    });
    await submit(dialog);
    expect(dialog.getByText("Email did not go out (Email is not configured — copy the report link instead.) — the link below still works, copy and share it manually.")).toBeInTheDocument();
    expect(dialog.getByDisplayValue(REPORT_URL)).toBeInTheDocument();
  });
});

describe("switch on (can_text_report true)", () => {
  it("offers Email, Text message, or both, with Email still the default", async () => {
    const dialog = await openSendDialog({ canText: true });
    const choice = within(dialog.getByRole("group", { name: "Send by" }));
    expect(choice.getAllByRole("switch").map((control) => control.getAttribute("aria-label"))).toEqual(["Email", "Text message"]);
    expect(choice.getByRole("switch", { name: "Email" })).toBeChecked();
    expect(dialog.queryByText(/This emails the tokenized report link/)).not.toBeInTheDocument();
    expect(dialog.queryByLabelText("Mobile number")).not.toBeInTheDocument();

    await submit(dialog);
    expect(sentBody()).toEqual({ method: "email", email: "dana@example.invalid" });
  });

  it("with both switches off there is nothing to send", async () => {
    const dialog = await openSendDialog({ canText: true });
    fireEvent.click(dialog.getByRole("switch", { name: "Email" }));
    expect(dialog.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("Text message shows the contact's number alone and posts it", async () => {
    const dialog = await openSendDialog({
      canText: true,
      sendResult: ok({ success: true, sent: true, channels: { sms: outcome() }, reportUrl: REPORT_URL }),
    });
    sendBy(dialog, "sms");
    expect(dialog.getByLabelText("Mobile number")).toHaveValue("(941) 555-0142");
    expect(dialog.queryByLabelText("Recipient email")).not.toBeInTheDocument();

    await submit(dialog);
    expect(sentBody()).toEqual({ method: "sms", phone: "(941) 555-0142" });
    expect(dialog.getByText("Report texted to (941) 555-0142.")).toBeInTheDocument();
  });

  it("both: each channel reports its own result, and a refused text never hides the email that went out", async () => {
    const dialog = await openSendDialog({
      canText: true,
      sendResult: ok({
        success: true, sent: true, reportUrl: REPORT_URL,
        channels: { email: outcome(), sms: outcome({ sent: false, blocked: true, error: "This number has opted out of texts." }) },
      }),
    });
    sendBy(dialog, "both");
    await submit(dialog);
    expect(sentBody()).toEqual({ method: "both", phone: "(941) 555-0142", email: "dana@example.invalid" });
    expect(dialog.getByText("Report emailed to dana@example.invalid.")).toBeInTheDocument();
    // A refusal names its reason and never invites staff to send the link by hand.
    expect(dialog.getByText("Text did not go out. This number has opted out of texts.")).toBeInTheDocument();
    expect(dialog.queryByText(/copy and share it manually/)).not.toBeInTheDocument();
    expect(dialog.getByDisplayValue(REPORT_URL)).toBeInTheDocument();
  });

  it("a text that may have gone out is never worded as a failure", async () => {
    const dialog = await openSendDialog({
      canText: true,
      sendResult: ok({
        success: true, sent: false, reportUrl: REPORT_URL,
        channels: { sms: outcome({ sent: false, uncertain: true, error: "The text may have gone out. Check the conversation before sending it again." }) },
      }),
    });
    sendBy(dialog, "sms");
    await submit(dialog);
    expect(dialog.getByText("The text may have gone out. Check the conversation before sending it again.")).toBeInTheDocument();
    expect(dialog.queryByText(/did not go out/)).not.toBeInTheDocument();
  });

  // A send refreshes the sheet's details. When that read fails, the result must stay on screen.
  it("a detail refresh that fails after the send does not erase the result or its warning", async () => {
    const sendResult = ok({
      success: true, sent: false, reportUrl: REPORT_URL,
      channels: { sms: outcome({ sent: false, uncertain: true, error: "The text may have gone out. Check the conversation before sending it again." }) },
    });
    const dialog = await openSendDialog({ canText: true, sendResult });
    sendBy(dialog, "sms");
    adminFetch.mockImplementation((path) => Promise.resolve(path === SEND ? sendResult : { ok: false, status: 500, json: async () => ({}) }));
    await submit(dialog);
    await act(async () => {});
    expect(adminFetch.mock.calls.filter(([path]) => path !== SEND).length).toBeGreaterThan(1);
    expect(dialog.getByText("The text may have gone out. Check the conversation before sending it again.")).toBeInTheDocument();
    expect(dialog.getByDisplayValue(REPORT_URL)).toBeInTheDocument();
    expect(dialog.queryByLabelText("Mobile number")).not.toBeInTheDocument();
  });

  it("opening the dialog again after a send starts from the form, not the last result", async () => {
    const dialog = await openSendDialog({ canText: true });
    await submit(dialog);
    expect(dialog.getByText("Report emailed to dana@example.invalid.")).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Done" }));

    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    const again = within(screen.getByRole("dialog", { name: "Send report to customer" }));
    expect(again.getByLabelText("Recipient email")).toHaveValue("dana@example.invalid");
    expect(again.queryByText(/Report emailed/)).not.toBeInTheDocument();
  });

  it("a number with no email on file preselects Text message; the linked customer's number prefills", async () => {
    const dialog = await openSendDialog({ canText: true, contact: { first_name: "Dana" }, customer: { id: "c1", first_name: "Dana", phone: "+19415550188", email: null } });
    expect(dialog.getByRole("switch", { name: "Text message" })).toBeChecked();
    expect(dialog.getByLabelText("Mobile number")).toHaveValue("+19415550188");
  });

  it("Send waits for every field the chosen method needs", async () => {
    const dialog = await openSendDialog({ canText: true, contact: { first_name: "Dana", email: "dana@example.invalid" } });
    const send = dialog.getByRole("button", { name: "Send" });
    expect(send).toBeEnabled();
    sendBy(dialog, "both");
    expect(send).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("Mobile number"), { target: { value: "941-555-0199" } });
    expect(send).toBeEnabled();

    await submit(dialog);
    expect(sentBody()).toEqual({ method: "both", phone: "941-555-0199", email: "dana@example.invalid" });
  });

  it("the recipient fields are locked while the send is in flight, so the result names the number that was sent", async () => {
    let finish;
    const dialog = await openSendDialog({ canText: true, sendResult: new Promise((resolve) => { finish = resolve; }) });
    sendBy(dialog, "both");
    await submit(dialog);
    expect(dialog.getByLabelText("Mobile number")).toBeDisabled();
    expect(dialog.getByLabelText("Recipient email")).toBeDisabled();

    await act(async () => finish(ok({ success: true, sent: true, channels: { email: outcome(), sms: outcome() }, reportUrl: REPORT_URL })));
    expect(dialog.getByText("Report texted to (941) 555-0142.")).toBeInTheDocument();
    expect(dialog.getByText("Report emailed to dana@example.invalid.")).toBeInTheDocument();
  });

  it("a refusal from the server is shown and nothing reads as sent", async () => {
    const dialog = await openSendDialog({
      canText: true,
      sendResult: { ok: false, status: 400, json: async () => ({ error: "No valid phone number to text — add one to the request or link a contact first" }) },
    });
    sendBy(dialog, "sms");
    await submit(dialog);
    expect(dialog.getByText("No valid phone number to text — add one to the request or link a contact first")).toBeInTheDocument();
    expect(dialog.queryByText(/Report texted/)).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Send" })).toBeEnabled();
  });
});
