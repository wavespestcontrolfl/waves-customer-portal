// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import useOpenService, { NEW } from "./useOpenService";

afterEach(cleanup);

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}
const address = () => screen.getByRole("status").textContent;
let now;
function Services() {
  now = useOpenService();
  return null;
}
const App = ({ services = true }) => (
  <MemoryRouter initialEntries={["/admin/service-library"]}>
    {services && <Services />}
    <Address />
  </MemoryRouter>
);

it("opens, replaces and closes the service in the address", () => {
  render(<App />);
  act(() => now.open(NEW));
  expect(address()).toBe("/admin/service-library?service=new");
  act(() => now.replace("ant"));
  expect(address()).toBe("/admin/service-library?service=ant");
  act(() => now.close());
  expect(address()).toBe("/admin/service-library");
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
