// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import CustomerDirectoryTable from "./CustomerDirectoryTable";

afterEach(cleanup);

function directory() {
  const customer = { id: "fixture-a", firstName: "Avery", lastName: "Sample" };
  const onEdit = vi.fn();
  render(
    <main tabIndex={-1}>
      <button type="button">Outside</button>
      <CustomerDirectoryTable customers={[customer]} canEdit onEdit={onEdit} />
    </main>,
  );
  const trigger = screen.getByLabelText("Actions for Avery Sample");
  const menu = trigger.closest("details");
  menu.open = true;
  return { customer, onEdit, trigger, menu };
}

it("keeps a WebKit pointer action available when its containing main receives focus", () => {
  const { customer, onEdit, trigger, menu } = directory();
  const action = screen.getByRole("button", { name: "Edit customer" });
  fireEvent.pointerDown(action);
  screen.getByRole("main").focus();
  expect(menu.open).toBe(true);
  fireEvent.pointerUp(action);
  fireEvent.click(action);
  expect(onEdit).toHaveBeenCalledTimes(1);
  expect(onEdit).toHaveBeenCalledWith(customer);
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

it("keeps an iOS Safari tap available when main receives focus after the pointer is released", () => {
  // iOS order: pointerdown → pointerup → compat mousedown focuses <main>
  // (focusin) → click. The menu must survive that focusin or the click
  // lands on nothing.
  const { customer, onEdit, trigger, menu } = directory();
  const action = screen.getByRole("button", { name: "Edit customer" });
  fireEvent.pointerDown(action);
  fireEvent.pointerUp(action);
  screen.getByRole("main").focus();
  expect(menu.open).toBe(true);
  fireEvent.click(action);
  expect(onEdit).toHaveBeenCalledTimes(1);
  expect(onEdit).toHaveBeenCalledWith(customer);
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

it("opens the profile from a phone tap on Open profile", () => {
  const onOpen = vi.fn();
  render(
    <main tabIndex={-1}>
      <CustomerDirectoryTable customers={[{ id: "fixture-b", firstName: "Blake", lastName: "Sample" }]} onOpen={onOpen} />
    </main>,
  );
  const menu = screen.getByLabelText("Actions for Blake Sample").closest("details");
  menu.open = true;
  const action = screen.getByRole("button", { name: "Open profile" });
  fireEvent.pointerDown(action);
  fireEvent.pointerUp(action);
  screen.getByRole("main").focus();
  fireEvent.click(action);
  expect(onOpen).toHaveBeenCalledWith("fixture-b");
});

it("still dismisses on an outside pointer or keyboard focus change after a pointer action", () => {
  const { menu } = directory();
  const action = screen.getByRole("button", { name: "Edit customer" });
  fireEvent.pointerDown(action);
  fireEvent.pointerCancel(action);
  screen.getByRole("button", { name: "Outside" }).focus();
  expect(menu.open).toBe(false);
  menu.open = true;
  fireEvent.pointerDown(action);
  fireEvent.keyDown(action, { key: "Tab" });
  screen.getByRole("main").focus();
  expect(menu.open).toBe(false);
  menu.open = true;
  fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
  expect(menu.open).toBe(false);
});

it("dismisses with Escape and returns focus to the row actions trigger", () => {
  const { trigger, menu } = directory();
  const action = screen.getByRole("button", { name: "Edit customer" });
  action.focus();
  fireEvent.keyDown(action, { key: "Escape" });
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

// The call bridge is owner-only: the page passes onCall only for an admin, so a
// technician's row menu has no "Call via Waves" item but keeps Messages.
it("offers Call via Waves only when the page supplies a call handler", () => {
  const customer = { id: "fixture-c", firstName: "Casey", lastName: "Sample", phone: "+15555550101" };
  const onCall = vi.fn();
  const first = render(<CustomerDirectoryTable customers={[customer]} onCall={onCall} />);
  fireEvent.click(screen.getByRole("button", { name: "Call via Waves" }));
  expect(onCall).toHaveBeenCalledWith(expect.objectContaining({ id: "fixture-c" }));
  first.unmount();
  render(<CustomerDirectoryTable customers={[customer]} />);
  expect(screen.queryByRole("button", { name: "Call via Waves" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Messages/ })).toBeInTheDocument();
});

it("omits hidden record columns and spans inline rows across the visible columns", () => {
  const customer = {
    id: "fixture-columns",
    firstName: "Dana",
    lastName: "Sample",
    address: "10 Palm Ave",
    tier: "Gold",
    nextServiceDate: "2026-11-10",
    overdueInvoiceCount: 1,
    approximate: true,
  };
  render(
    <CustomerDirectoryTable
      customers={[customer]}
      onOpen={vi.fn()}
      onSort={vi.fn()}
      sortBy="lastName"
      sortDir="asc"
      visibleColumns={["customer", "attention", "actions"]}
      editingId="fixture-columns"
      editor={<div>Edit fixture</div>}
    />,
  );

  expect(screen.getByRole("columnheader", { name: /Customer/ })).toHaveAttribute("data-column", "customer");
  expect(screen.getByRole("columnheader", { name: "Attention" })).toHaveAttribute("data-column", "attention");
  expect(screen.queryByRole("columnheader", { name: "Property" })).not.toBeInTheDocument();
  expect(screen.queryByText("10 Palm Ave")).not.toBeInTheDocument();
  expect(screen.queryByText("Gold")).not.toBeInTheDocument();
  expect(screen.queryByText("Nov 10")).not.toBeInTheDocument();
  expect(screen.getByText("1 overdue invoice")).toBeInTheDocument();
  expect(screen.getByTestId("did-you-mean").closest("td")).toHaveAttribute("colspan", "3");
  expect(screen.getByText("Edit fixture").closest("td")).toHaveAttribute("colspan", "3");
});

// Messages opens the in-place panel via onMessage; hides without phone or for a non-admin without a customer id.
it("triggers onMessage in place and preserves technician eligibility on Messages", () => {
  const customer = { id: "fixture-d", firstName: "Drew", lastName: "Sample", phone: "+15555550102" };
  const onMessage = vi.fn();
  const tech = render(<CustomerDirectoryTable customers={[customer]} onMessage={onMessage} />);
  const menu = screen.getByLabelText("Actions for Drew Sample").closest("details");
  menu.open = true;
  fireEvent.click(screen.getByRole("button", { name: /Messages/ }));
  expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "fixture-d", phone: "+15555550102" }));
  expect(menu.open).toBe(false);
  tech.unmount();

  const noId = render(<CustomerDirectoryTable customers={[{ id: "", firstName: "NoId", lastName: "Sample", phone: "+15555550102" }]} onMessage={onMessage} />);
  expect(screen.queryByRole("button", { name: /Messages/ })).not.toBeInTheDocument();
  noId.unmount();

  render(<CustomerDirectoryTable customers={[{ id: "", firstName: "NoId", lastName: "Sample", phone: "+15555550102" }]} canEdit onMessage={onMessage} />);
  expect(screen.getByRole("button", { name: /Messages/ })).toBeInTheDocument();
});

it("distinguishes same-name phone results by the address and available phone ending on this page", () => {
  const first = { id: "one", firstName: "Jordan", lastName: "Brooks", phone: "(941) 555-0102", address: "9 Lake Rd, Unit 3, Venice, FL 34285", profileLabel: "Beach house" };
  const customers = [
    first, { ...first, id: "two", firstName: " jordan ", lastName: "BROOKS", phone: "+19415550103", address: "4 Main St" },
    { ...first, id: "missing", phone: null, address: null }, { id: "unique", firstName: "Jane", phone: "9415550199" },
  ];
  const view = render(<CustomerDirectoryTable compact canEdit customers={customers} />);
  const address = screen.getByRole("link", { name: first.address });
  expect(address.href).toContain(encodeURIComponent(first.address));
  expect(screen.getAllByRole("button", { name: "Open Jordan Brooks customer profile" })[0])
    .toHaveAccessibleDescription(/9 Lake Rd, Unit 3.*Venice, FL 34285.*0102/);
  expect(screen.getAllByText("Beach house")).toHaveLength(3);
  for (const ending of ["0102", "0103"]) {
    expect(screen.getByText(new RegExp(ending)).closest("button, a")).toBeNull();
  }
  expect(screen.queryByText(/0199/)).toBeNull();
  expect(screen.getAllByText("No address on file")).toHaveLength(2);
  view.rerender(<CustomerDirectoryTable compact canEdit customers={[first]} />);
  expect(screen.queryByText(/0102/)).toBeNull();
  view.rerender(<CustomerDirectoryTable compact canEdit customers={customers} visibleColumns={["customer", "actions"]} />);
  expect(screen.queryByText(/0102|0103/)).toBeNull();
  expect(screen.queryByRole("link", { name: first.address })).toBeNull();
  view.rerender(<CustomerDirectoryTable compact customers={customers} />);
  expect(screen.queryByText(/0102|0103/)).toBeNull();
  view.rerender(<CustomerDirectoryTable canEdit customers={customers} />);
  expect(screen.queryByText(/0102|0103/)).toBeNull();
});

it("waits for a phone menu to open before building actions and preserves focus on dismissal", async () => {
  const customer = { id: "one", firstName: "Jordan", lastName: "Brooks" };
  const onOpen = vi.fn();
  render(<CustomerDirectoryTable compact canEdit customers={[customer]} onOpen={onOpen} />);
  const trigger = screen.getByLabelText("Actions for Jordan Brooks");
  expect(trigger.closest("details").querySelector(".ui-action-menu")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("button", { name: "Open profile" }));
  expect(onOpen).toHaveBeenCalledWith("one");
  expect(trigger.closest("details").open).toBe(false);
  expect(trigger).toHaveFocus();
});

it("omits MapPin and CalendarDays in compact rows while keeping Maps link, date text, and other icons", () => {
  const customers = [
    {
      id: "c1",
      firstName: "Jordan",
      lastName: "Brooks",
      phone: "(941) 555-0102",
      address: "9 Lake Rd, Venice, FL 34285",
      tier: "Gold",
      nextServiceDate: "2026-11-10",
      overdueInvoiceCount: 2,
    },
    {
      id: "c2",
      firstName: "Jordan",
      lastName: "Brooks",
      phone: "(941) 555-0103",
      address: "4 Main St, Venice, FL 34285",
    },
  ];
  const { container } = render(<CustomerDirectoryTable compact canEdit customers={customers} />);
  const firstRow = container.querySelector('tr[data-place-id="c1"]');
  const mapsLink = screen.getByRole("link", { name: "9 Lake Rd, Venice, FL 34285" });
  expect(mapsLink.href).toContain(encodeURIComponent("9 Lake Rd, Venice, FL 34285"));
  expect(mapsLink.querySelector("svg")).toBeNull();
  const nextServiceCell = firstRow.querySelector('td[data-label="Next service"]');
  expect(nextServiceCell).toHaveTextContent("Next Nov 10");
  expect(nextServiceCell.querySelector("svg")).toBeNull();
  expect(firstRow.querySelector(".directory-phone svg")).toBeInTheDocument();
  expect(firstRow.querySelector('td[data-label="WaveGuard Tier"] svg')).toBeInTheDocument();
  expect(firstRow.querySelector('td[data-label="Attention"] svg')).toBeInTheDocument();
});
