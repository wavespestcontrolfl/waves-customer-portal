// @vitest-environment jsdom
//
// PR #4673 (ADMIN-BUG-R39): the staff-wide notification events tab is
// technician-readable, but every write behind it is requireAdmin (admin-sms-templates'
// PUT/POST/DELETE). A technician (isAdminRole=false) gets read-only SMS cards:
// switches disabled, fields disabled, no Save / Delete. An admin keeps every control.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NotificationEventsTabV2 from "./NotificationEventsTabV2";

const EVENTS = {
  catalog: [],
  events: [
    {
      event_key: "visit_reminder",
      name: "Visit reminder",
      status: "sms_only",
      channels_expected: ["sms"],
      sms_templates: [
        { id: "sms-1", template_key: "visit_reminder_sms", name: "Reminder text", body: "See you tomorrow", is_active: true },
      ],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => EVENTS })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("technician: SMS cards are read-only — no Save, switches and fields disabled", async () => {
  render(<NotificationEventsTabV2 isAdminRole={false} />);
  await screen.findByText("Reminder text");
  expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument();
  expect(screen.getByLabelText("Disable Reminder text")).toBeDisabled();
  expect(screen.getByDisplayValue("See you tomorrow")).toBeDisabled();
});

it("control: an admin keeps Save and enabled switches and fields on the SMS card", async () => {
  render(<NotificationEventsTabV2 isAdminRole />);
  await screen.findByText("Reminder text");
  expect(screen.getAllByRole("button", { name: /Save/ })).toHaveLength(1);
  expect(screen.getByLabelText("Disable Reminder text")).not.toBeDisabled();
  expect(screen.getByDisplayValue("See you tomorrow")).not.toBeDisabled();
});

it("shows a failed load as an error with a retry, not as an empty list", async () => {
  fetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: "Example outage" }) });
  render(<NotificationEventsTabV2 isAdminRole />);
  expect(await screen.findByText(/Automations could not load: Example outage/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Reminder text")).toBeInTheDocument();
});

it("preserves unsaved SMS draft edits when save fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    if (opts.method === "PUT") {
      return { ok: false, status: 400, json: async () => ({ error: "Missing required placeholder" }) };
    }
    return { ok: true, json: async () => EVENTS };
  }));

  render(<NotificationEventsTabV2 isAdminRole />);
  const textarea = await screen.findByDisplayValue("See you tomorrow");
  fireEvent.change(textarea, { target: { value: "Edited draft body" } });
  fireEvent.click(screen.getByRole("button", { name: /Save/ }));

  expect(await screen.findByText(/SMS save failed: Missing required placeholder/)).toBeInTheDocument();
  expect(screen.getByDisplayValue("Edited draft body")).toBeInTheDocument();
});

it("the switch saves at once without the unsaved text, and Save sends only the text", async () => {
  render(<NotificationEventsTabV2 isAdminRole />);
  fireEvent.change(await screen.findByDisplayValue("See you tomorrow"), { target: { value: "Edited, not saved" } });
  const sent = () => fetch.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init.body));
  fireEvent.click(screen.getByLabelText("Disable Reminder text"));
  expect(await screen.findByText("Reminder text turned off")).toBeInTheDocument();
  expect(sent()).toEqual([{ is_active: false }]);
  expect(screen.getByLabelText("Enable Reminder text")).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Reminder text saved")).toBeInTheDocument();
  expect(sent()[1]).toEqual({ body: "Edited, not saved" });
});

it("a switch that fails to save stays where it was", async () => {
  render(<NotificationEventsTabV2 isAdminRole />);
  await screen.findByText("Reminder text");
  fetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: "Example outage" }) });
  fireEvent.click(screen.getByLabelText("Disable Reminder text"));
  expect(await screen.findByText("SMS switch failed: Example outage")).toBeInTheDocument();
  expect(screen.getByLabelText("Disable Reminder text")).toBeEnabled();
});
