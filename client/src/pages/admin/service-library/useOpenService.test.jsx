// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerLeaveGuard } from "../../../lib/navigation-guard";
import useOpenService, { NEW } from "./useOpenService";

let now;
let shown; // every open service the screen has drawn, in turn
let forget = () => {};
beforeEach(() => {
  shown = [];
});
afterEach(() => {
  forget();
  cleanup();
});

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}
const address = () => screen.getByRole("status").textContent;
function Services() {
  now = useOpenService();
  shown.push(now.openId);
  return null;
}
const App = ({ services = true, entry = "/admin/service-library" }) => (
  <MemoryRouter initialEntries={[entry]}>
    {services && <Services />}
    <Address />
  </MemoryRouter>
);
// What a form with unsaved edits does: it registers the question. The test gives the answer.
function unsavedEdits(leave) {
  const answer = { leave };
  const asked = vi.fn(() => answer.leave);
  forget = registerLeaveGuard(asked);
  return { asked, answer };
}

it("opens, replaces and closes the service in the address", () => {
  render(<App />);
  act(() => now.open(NEW));
  expect(address()).toBe("/admin/service-library?service=new");
  expect(now.openId).toBe(NEW);
  act(() => now.replace("ant"));
  expect(address()).toBe("/admin/service-library?service=ant");
  act(() => now.close());
  expect(address()).toBe("/admin/service-library");
  expect(now.openId).toBeNull();
});

it("ignores an answer that arrives after its service was left", () => {
  render(<App />);
  act(() => now.open("ant"));
  const ant = now; // what a request sent from this service holds on to
  act(() => now.close());
  act(() => now.open("roach"));
  act(() => ant.close());
  expect(address()).toBe("/admin/service-library?service=roach");
  act(() => ant.replace("new-id"));
  expect(address()).toBe("/admin/service-library?service=roach");
});

it("ignores an answer that arrives after the whole screen was left", () => {
  const { rerender } = render(<App />);
  act(() => now.open("ant"));
  const ant = now;
  rerender(<App services={false} />);
  act(() => ant.close());
  expect(address()).toBe("/admin/service-library?service=ant");
});

// A tap can land as soon as a record is drawn, before React runs its later effects. A slow test
// machine pressed Back in that moment and the press was dropped. A layout effect runs then too.
function BackAtOnce() {
  now = useOpenService();
  const { openId, close } = now;
  React.useLayoutEffect(() => {
    if (openId === "ant") close();
  }, [openId]);
  return null;
}

it("takes Back the moment a service is drawn: a prompt tap is no late answer", () => {
  render(
    <MemoryRouter initialEntries={["/admin/service-library"]}>
      <BackAtOnce />
      <Address />
    </MemoryRouter>,
  );
  act(() => now.open("ant"));
  expect(address()).toBe("/admin/service-library");
  expect(now.openId).toBeNull();
});

it("keeps a service with unsaved edits open when Back is answered Cancel, and puts the address back", () => {
  render(<App entry="/admin/service-library?source=settings&service=ant" />);
  const { asked, answer } = unsavedEdits(false);
  act(() => now.close());
  expect(asked).toHaveBeenCalledTimes(1);
  expect(address()).toBe("/admin/service-library?source=settings&service=ant");
  expect(shown).not.toContain(null);

  answer.leave = true;
  act(() => now.close());
  expect(asked).toHaveBeenCalledTimes(2);
  expect(address()).toBe("/admin/service-library?source=settings");
  expect(now.openId).toBeNull();
});

// The browser has already moved when its Back is pressed, and React Router shows the list's
// address at once. The service must stay on screen all the same, or what was typed is gone.
it("keeps a service with unsaved edits on screen through the browser's own Back until the answer", async () => {
  window.history.replaceState(null, "", "/admin/service-library");
  render(<BrowserRouter><Services /></BrowserRouter>);
  act(() => now.open("ant"));
  const { asked, answer } = unsavedEdits(false);
  const sinceOpen = shown.length;

  act(() => window.history.back());
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(window.location.search).toBe("?service=ant"));
  expect(shown.slice(sinceOpen)).not.toContain(null);

  answer.leave = true;
  act(() => window.history.back());
  await waitFor(() => expect(now.openId).toBeNull());
  expect(window.location.search).toBe("");
  expect(asked).toHaveBeenCalledTimes(2);
});

it("asks nothing when a new service takes the place of its form", () => {
  render(<App />);
  act(() => now.open(NEW));
  const { asked } = unsavedEdits(false);
  act(() => now.replace("ant"));
  expect(address()).toBe("/admin/service-library?service=ant");
  expect(now.openId).toBe("ant");
  expect(asked).not.toHaveBeenCalled();
});
