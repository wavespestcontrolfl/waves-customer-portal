// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NotificationEventsTabV2 from "./NotificationEventsTabV2";

const text = (id, name, body, is_active = true) => ({ id, template_key: `${id}_key`, name, body, is_active });
const EVENTS = { events: [
  { event_key: "visit.reminder", name: "Visit reminder", description: "A visit is coming up.", audience: "customer", fires_when: "The day before", channels_expected: ["sms"], sms_templates: [text("r1", "Reminder text", "See you tomorrow"), text("r2", "Second reminder", "Nearly there", false)] },
  { event_key: "invoice.sent", name: "Invoice sent", description: "An invoice was issued.", channels_expected: ["email", "sms"], sms_templates: [], email_templates: [
    { id: "e1", template_key: "invoice.sent", name: "New invoice", status: "active" },
    { id: "e2", template_key: "invoice.other", name: "Other invoice email", status: "draft" },
  ] },
  { event_key: "report.ready", name: "Report ready", channels_expected: ["email"] },
  { event_key: "__sms_only__", name: "Channel-only - SMS", sms_templates: [text("u1", "Loose text", "Hello"), text("u2", "Other loose text", "Hi")] },
] };
const headings = () => screen.queryAllByRole("heading", { level: 3 }).map((h) => h.textContent);

beforeEach(() => {
  window.location.hash = "#tab=events";
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => EVENTS })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ""; });

it("lists every automation with its texts and their On or Off, and nothing on it can change a text", async () => {
  render(<NotificationEventsTabV2 />);
  await screen.findByText("Visit reminder");
  expect(headings()).toEqual(["Visit reminderCustomer", "Invoice sent", "Report ready"]);
  expect(screen.getByRole("button", { name: "Open Reminder text in Text templates, On" })).toHaveTextContent("On");
  expect(screen.getByRole("button", { name: "Open Second reminder in Text templates, Off" })).toHaveTextContent("Off");
  // Only a trigger that should send a text is missing one.
  expect(screen.getAllByText("No text is linked to this trigger.")).toHaveLength(1);
  expect(screen.getByText(/2 more texts are not linked/)).toBeInTheDocument();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("says once what starts an automation, and counts only while searching", async () => {
  render(<NotificationEventsTabV2 />);
  expect(await screen.findByText("The day before")).toBeInTheDocument();
  expect(screen.queryByText("A visit is coming up.")).not.toBeInTheDocument();
  // With no "fires when", its description is the one line that says what it is.
  expect(screen.getByText("An invoice was issued.")).toBeInTheDocument();
  expect(screen.queryByText(/automations$/)).not.toBeInTheDocument();
});

it("opens the one text editor on the chosen text, and the full list for unlinked ones", async () => {
  render(<NotificationEventsTabV2 />);
  fireEvent.click(await screen.findByRole("button", { name: "Open Reminder text in Text templates, On" }));
  expect(window.location.hash).toBe("#tab=templates&key=r1_key");
  fireEvent.click(screen.getByRole("button", { name: "Open Text templates" }));
  expect(window.location.hash).toBe("#tab=templates");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("shows the emails an automation sends, finds them by name, and opens the email editor", async () => {
  render(<NotificationEventsTabV2 />);
  const email = await screen.findByRole("button", { name: "Open New invoice in Email templates, On" });
  expect(email).toHaveTextContent("Email");
  // An email that is not active is never sent.
  expect(screen.getByRole("button", { name: "Open Other invoice email in Email templates, Off" })).toHaveTextContent("Off");
  fireEvent.change(screen.getByRole("searchbox", { name: "Search automations" }), { target: { value: "new invoice" } });
  expect(headings()).toEqual(["Invoice sent"]);
  fireEvent.click(email);
  expect(window.location.hash).toBe("#tab=email_templates&key=invoice.sent");
});

it("searches the automation and the wording it sends", async () => {
  render(<NotificationEventsTabV2 />);
  const box = await screen.findByRole("searchbox", { name: "Search automations" });
  fireEvent.change(box, { target: { value: "tomorrow visit" } });
  expect(headings()).toEqual(["Visit reminderCustomer"]);
  expect(screen.getByText("1 of 3 automations")).toBeInTheDocument();
  fireEvent.change(box, { target: { value: "loose" } });
  expect(headings()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(headings()).toHaveLength(3);
});

it("shows a failed load as an error with a retry, not as an empty list", async () => {
  fetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: "Example outage" }) });
  render(<NotificationEventsTabV2 />);
  expect(await screen.findByText("Automations could not load. Example outage.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Visit reminder")).toBeInTheDocument();
});

it("says there are no automations when none came back, not that a search found none", async () => {
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ events: [] }) });
  render(<NotificationEventsTabV2 />);
  expect(await screen.findByText("No automations")).toBeInTheDocument();
  expect(screen.queryByText("No automation matches this search.")).not.toBeInTheDocument();
});
