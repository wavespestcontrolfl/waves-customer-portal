// @vitest-environment jsdom
// Technician composer (owner 2026-11-04, "the dead ends get fixed"): the Text link carries the customer, so the
// composer sends with a customer (the server refuses a technician's text without one). Photo upload is not admin only
// (owner 2026-12-23): a technician attaches a photo and can send it with no words.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";

const CUSTOMER_ID = "11111111-2222-4333-8444-555555555555";
const PHONE = "+19415550123";
const PHOTO = { url: "https://example.invalid/gate.png", key: "fixture/gate", fileName: "gate.png", size: 4, mimeType: "image/png", attachmentToken: "fixture-token" };

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const data = path.endsWith("/log") ? { messages: [] }
      : path.endsWith("/communications/attach") ? { attachments: [PHOTO] }
      : path.endsWith("/blocked-numbers") ? { numbers: [] }
        : path.endsWith("/communications/sms") && options.method === "POST" ? { sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
          : {};
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, "", "/");
});

function mount(role, search) {
  // The composer reads its deep link from window.location, not the router.
  window.history.pushState({}, "", `/admin/communications${search}`);
  render(
    <MemoryRouter initialEntries={[`/admin/communications${search}`]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: `${role}-1`, role } }} />}>
          <Route path="/admin/communications" element={<CommunicationsPageV2 />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const textLink = `?phone=${encodeURIComponent(PHONE)}&action=sms&customerId=${CUSTOMER_ID}&thread=${CUSTOMER_ID}`;

describe("the message box", () => {
  it("shows a technician every button once tapped, photo upload included", async () => {
    mount("technician", textLink);
    const box = await screen.findByRole("textbox", { name: "Text message" });
    expect(screen.queryByRole("button", { name: "Quick Links" })).not.toBeInTheDocument();
    expect(box).not.toHaveAttribute("placeholder");
    fireEvent.focus(box);
    expect(screen.getByRole("button", { name: "Quick Links" })).toBeInTheDocument();
    expect(box).toHaveAttribute("placeholder", "Type your message…");
    expect(screen.getByRole("button", { name: "Add a photo" })).toBeInTheDocument();
  });

  it("sends a technician's photo with no words", async () => {
    URL.createObjectURL = () => "blob:gate";
    URL.revokeObjectURL = () => {};
    mount("technician", textLink);
    fireEvent.focus(await screen.findByRole("textbox", { name: "Text message" }));
    const picker = screen.getByRole("button", { name: "Add a photo" }).parentElement.querySelector('input[type="file"]');
    fireEvent.change(picker, { target: { files: [new File(["gate"], "gate.png", { type: "image/png" })] } });
    expect(await screen.findByRole("img", { name: "gate.png" })).toBeInTheDocument();
    const sender = screen.queryByRole("combobox", { name: "Send from" });
    if (sender) fireEvent.change(sender, { target: { value: [...sender.options].find((o) => o.value).value } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send", exact: true })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => {
      const sent = fetch.mock.calls.find(([url]) => String(url).endsWith("/communications/sms"));
      expect(sent).toBeTruthy();
      expect(JSON.parse(sent[1].body)).toMatchObject({ customerId: CUSTOMER_ID, body: "", mediaAttachments: [PHOTO] });
    });
  });

  it("offers an admin photo upload", async () => {
    mount("admin", textLink);
    fireEvent.focus(await screen.findByRole("textbox", { name: "Text message" }));
    expect(screen.getByRole("button", { name: "Add a photo" })).toBeInTheDocument();
  });
});

describe("composer opened from a technician's Text link", () => {
  it("sends the text with the customer named in the link", async () => {
    mount("technician", textLink);
    const field = await screen.findByRole("textbox", { name: "Text message" });
    fireEvent.change(field, { target: { value: "On my way" } });
    const sender = screen.queryByRole("combobox", { name: "Send from" });
    if (sender) fireEvent.change(sender, { target: { value: [...sender.options].find((o) => o.value).value } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) => String(url).endsWith("/communications/sms") && opts?.method === "POST")).toBe(true));
    const post = fetch.mock.calls.find(([url, opts]) => String(url).endsWith("/communications/sms") && opts?.method === "POST");
    expect(JSON.parse(post[1].body)).toMatchObject({ customerId: CUSTOMER_ID, body: "On my way" });
  });

  it("sends no customer when the link names none (an admin's plain Text link is unchanged)", async () => {
    // Another number: a saved draft is kept per recipient and would carry the customer from the test above.
    mount("admin", `?phone=${encodeURIComponent("+19415550124")}&action=sms`);
    const field = await screen.findByRole("textbox", { name: "Text message" });
    fireEvent.change(field, { target: { value: "Hello" } });
    const sender = screen.queryByRole("combobox", { name: "Send from" });
    if (sender) fireEvent.change(sender, { target: { value: [...sender.options].find((o) => o.value).value } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) => String(url).endsWith("/communications/sms") && opts?.method === "POST")).toBe(true));
    const post = fetch.mock.calls.find(([url, opts]) => String(url).endsWith("/communications/sms") && opts?.method === "POST");
    expect(JSON.parse(post[1].body).customerId).toBeUndefined();
  });
});

describe("the number a text leaves from", () => {
  const OWN = "+15555550100";
  // Its own customer phone: a saved draft is kept per recipient and holds the number it was written on.
  const freshLink = textLink.replace(encodeURIComponent(PHONE), encodeURIComponent("+19415550125"));
  const base = () => fetch.getMockImplementation();
  const answer = (extra) => { const plain = base(); fetch.mockImplementation(async (url, options) => {
    const path = new URL(String(url), "http://localhost").pathname;
    const hit = Object.keys(extra).find((k) => path.endsWith(k));
    return hit ? new Response(JSON.stringify(extra[hit]), { status: 200, headers: { "Content-Type": "application/json" } }) : plain(url, options);
  }); };
  const line = { line: { number: OWN, formatted: "(555) 555-0100" }, canCall: true };

  it("starts on the technician's own number and offers only that and the offices", async () => {
    answer({ "/tech/line": line, "/communications/sender": { fromNumber: OWN, label: "Your Waves number", reason: "own_line", replaceableLines: [] } });
    mount("technician", freshLink);
    const sender = await screen.findByRole("combobox", { name: "Send from" });
    await waitFor(() => expect(sender).toHaveValue(OWN));
    expect([...sender.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["Your number", "Office"]);
  });

  it("drops a number the technician may not text from", async () => {
    answer({ "/tech/line": line });
    mount("technician", `${freshLink}&fromNumber=${encodeURIComponent("+19412838194")}`);
    const sender = await screen.findByRole("combobox", { name: "Send from" });
    await waitFor(() => expect(sender.querySelector('optgroup[label="Your number"]')).not.toBeNull());
    await waitFor(() => expect(sender).toHaveValue(""));
  });

  it("keeps every number for the office", async () => {
    mount("admin", textLink);
    const sender = await screen.findByRole("combobox", { name: "Send from" });
    expect(sender.querySelectorAll("optgroup").length).toBeGreaterThan(2);
  });
});

describe("control size", () => {
  // Messages controls are 44 px at every width (phone-first contract): the page sets the shared comfortable
  // density, so a computer with a mouse no longer gets the old 28 and 36 px button sizes.
  it("draws the page's buttons at the comfortable size", async () => {
    mount("admin", textLink);
    await screen.findByRole("textbox", { name: "Text message" });
    const send = screen.getByRole("button", { name: "Send", exact: true });
    expect(send.closest("[data-ui-density]")).toHaveAttribute("data-ui-density", "comfortable");
    expect(send).toHaveClass("ui-control-comfortable");
  });
});
