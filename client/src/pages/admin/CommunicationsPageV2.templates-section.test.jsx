// @vitest-environment jsdom
// Messages > Templates: one section, seven views, and every address from before still opens.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

const Address = () => <output data-testid="address">{useLocation().hash}</output>;
const address = () => screen.getByTestId("address").textContent;
const row = (name) => within(screen.getByRole("navigation", { name }));
const current = (name) => row(name).getAllByRole("button").find((b) => b.getAttribute("aria-current"))?.textContent;

function open(hash) {
  // The template screens read the browser address; keep both the same, as in the app.
  window.location.hash = hash;
  render(
    <MemoryRouter initialEntries={[`/admin/communications${hash}`]}>
      <Routes>
        <Route element={<><Address /><Outlet context={{ user: { id: "admin-1", role: "admin" } }} /></>}>
          <Route path="/admin/communications" element={<CommunicationsPageV2 />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/admin/sms-templates") ? { templates: [{ id: "s1", template_key: "bill_late", name: "Late bill", body: "Synthetic", category: "billing", is_active: true }] }
      : path.endsWith("/send-history") ? { messages: [{ id: "h1", subject_snapshot: "Synthetic delivery" }] }
        : path.endsWith("/notification-events") ? { events: [{ event_key: "e1", name: "Synthetic automation" }] } : {};
    return Response.json(data);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

it.each([
  ["#tab=templates", "Text"],
  ["#tab=templates&key=bill_late", "Text"],
  ["#tab=email_templates", "Email"],
  ["#tab=email_templates&view=nonsense", "Email"],
  ["#tab=email_templates&view=history", "Send history"],
  ["#tab=events", "Automations"],
])("%s opens Templates on %s", async (hash, view) => {
  open(hash);
  await waitFor(() => expect(current("Template views")).toBe(view));
  expect(current("Messages section")).toBe("Templates");
  expect(row("Template views").getAllByRole("button").map((b) => b.textContent))
    .toEqual(["Text", "Email", "Automations", "Send history", "Issues", "Suppressions", "Deliverability"]);
  if (hash.includes("key=")) expect(await screen.findByRole("textbox")).toHaveValue("Synthetic");
});

it("goes from any view to any other, naming it in the address, and drops the row outside Templates", async () => {
  open("#tab=templates&key=bill_late");
  await screen.findByRole("button", { name: "Open Late bill" });
  const pick = (name) => fireEvent.click(row("Template views").getByRole("button", { name }));
  pick("Send history");
  expect(await screen.findByText("Synthetic delivery")).toBeInTheDocument();
  expect(address()).toBe("#tab=email_templates&view=history");
  pick("Email");
  expect(address()).toBe("#tab=email_templates");
  await waitFor(() => expect(current("Template views")).toBe("Email"));
  pick("Automations");
  expect(await screen.findByText("Synthetic automation")).toBeInTheDocument();
  expect(address()).toBe("#tab=events");
  fireEvent.click(row("Messages section").getByRole("button", { name: "Templates" }));
  expect(await screen.findByRole("button", { name: "Open Late bill" })).toBeInTheDocument();
  fireEvent.click(row("Messages section").getByRole("button", { name: "SMS" }));
  await waitFor(() => expect(screen.queryByRole("navigation", { name: "Template views" })).toBeNull());
  expect(address()).toBe("#tab=sms");
});
