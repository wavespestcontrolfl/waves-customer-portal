// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import HomePeopleSection from "./HomePeopleSection";

const NEIGHBOR = { id: "john", firstName: "John", lastName: "Sampleton", phone: "9415550102", pipelineStage: "new_lead", matchedVia: "primary", address: { line1: "123 Palm Ave" } };
const TENANT = { customerId: "pat", name: "Pat Renter", phone: null, stage: "active_customer", isHome: true, role: "tenant", roleLabel: "Tenant", setByAgent: true, address: null };
const OWNER_HOME = { customerId: "grace", name: "Grace Owner", phone: null, stage: null, isHome: false, role: "tenant", roleLabel: "Tenant", setByAgent: false, address: "9 Shore Dr" };

afterEach(cleanup);

function show({ people = [], after, neighbors = [], ...props } = {}) {
  let saved = false;
  const request = vi.fn((path, options) => {
    if (options) { saved = true; return after instanceof Error ? Promise.reject(after) : Promise.resolve({ people: [] }); }
    return Promise.resolve({ people: saved && after ? after : people });
  });
  render(<MemoryRouter><HomePeopleSection customerId="jane" canEdit neighbors={neighbors} request={request} stageLabels={{ new_lead: "New lead" }} {...props} /></MemoryRouter>);
  return request;
}
const writes = (request) => request.mock.calls.filter(([, options]) => options);

it("lists tied people first, then others at the address, each once, and says which tie the agent made", async () => {
  show({ people: [TENANT], neighbors: [NEIGHBOR, { ...NEIGHBOR, id: "pat", firstName: "Pat", lastName: "Renter" }] });
  await screen.findByRole("combobox", { name: "Role: Pat Renter" });
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent("Pat RenterAgent");
  expect(within(rows[0]).getByRole("combobox")).toHaveValue("tenant");
  expect(rows[1]).toHaveTextContent("John Sampleton");
  expect(rows[1]).toHaveTextContent("(941) 555-0102 · New lead");
  expect(within(rows[1]).getByRole("combobox")).toHaveValue("");
});

it("picking a role ties a person at the same address to this home", async () => {
  const request = show({ neighbors: [NEIGHBOR], after: [{ ...TENANT, customerId: "john", name: "John Sampleton", role: "household", setByAgent: false }] });
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "household" } });
  await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("household"));
  expect(writes(request)).toEqual([["/admin/home-people/jane/john", { method: "PUT", body: JSON.stringify({ role: "household" }) }]]);
});

it("from the other person's page the role is this customer's, and a change keeps the home as it was", async () => {
  const request = show({ people: [OWNER_HOME] });
  const picker = await screen.findByRole("combobox", { name: "Role: Home of Grace Owner" });
  fireEvent.change(picker, { target: { value: "past_resident" } });
  await waitFor(() => expect(writes(request)).toHaveLength(1));
  expect(writes(request)[0][0]).toBe("/admin/home-people/grace/jane");
});

it("Not at this home takes the tie away", async () => {
  const request = show({ people: [TENANT], after: [] });
  fireEvent.change(await screen.findByRole("combobox"), { target: { value: "not_here" } });
  await waitFor(() => expect(screen.queryByTestId("home-people")).toBeNull());
  expect(writes(request)).toEqual([["/admin/home-people/jane/pat", { method: "DELETE" }]]);
});

it("nothing can be changed until the ties are read", async () => {
  const request = vi.fn(() => new Promise(() => {}));
  render(<MemoryRouter><HomePeopleSection customerId="jane" canEdit neighbors={[NEIGHBOR]} request={request} /></MemoryRouter>);
  expect(await screen.findByRole("combobox")).toBeDisabled();
});

it("a save that fails says why and shows the old role", async () => {
  show({ people: [TENANT], after: new Error("One of these two customers was merged or deleted.") });
  fireEvent.change(await screen.findByRole("combobox"), { target: { value: "other" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("was merged or deleted");
  expect(screen.getByRole("combobox")).toHaveValue("tenant");
});

it("a change that saved but did not load again says so, and nothing can be changed on the old list", async () => {
  let reads = 0;
  const request = vi.fn(async (_path, options) => {
    if (options) return { ok: true };
    reads += 1;
    if (reads > 1) throw new Error("made-up outage");
    return { people: [TENANT] };
  });
  render(<MemoryRouter><HomePeopleSection customerId="jane" canEdit neighbors={[NEIGHBOR]} request={request} /></MemoryRouter>);
  fireEvent.change(await screen.findByRole("combobox", { name: "Role: Pat Renter" }), { target: { value: "other" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("Saved, but the list did not load again");
  expect(screen.getByRole("combobox")).toBeDisabled();
});

it("opens the person's record, and shows nothing when nobody else is there", async () => {
  const onSelectCustomer = vi.fn();
  show({ people: [TENANT], onSelectCustomer });
  fireEvent.click(await screen.findByRole("button", { name: /Pat Renter/ }));
  expect(onSelectCustomer).toHaveBeenCalledWith("pat");
  cleanup();
  const request = show();
  await waitFor(() => expect(request).toHaveBeenCalled());
  expect(screen.queryByTestId("home-people")).toBeNull();
});

it("without the office's right it lists the others at the address, asks for no ties and offers no role", async () => {
  const request = show({ canEdit: false, neighbors: [NEIGHBOR] });
  expect(await screen.findByText("John Sampleton")).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
