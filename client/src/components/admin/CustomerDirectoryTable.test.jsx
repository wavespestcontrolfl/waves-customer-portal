// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import CustomerDirectoryTable from "./CustomerDirectoryTable";

const openSms = vi.hoisted(() => vi.fn());
vi.mock("./customer360/CustomerSmsPanel", async (original) => ({ ...(await original()), useCustomerSms: () => openSms }));
const callLink = vi.hoisted(() => vi.fn());
vi.mock("./CallBridgeLink", () => ({
  default: ({ children, phone, customerName, customerIdHint, styledButton, stopPropagation, ...rest }) => phone && (
    <button type="button" onClick={(event) => { if (stopPropagation) event.stopPropagation(); callLink({ phone, customerName, customerIdHint }); }} {...rest}>{children}</button>
  ),
}));

afterEach(() => { cleanup(); openSms.mockReset(); callLink.mockReset(); });

function directory() {
  const customer = { id: "fixture-a", firstName: "Avery", lastName: "Sample" };
  const onOpen = vi.fn();
  render(
    <main tabIndex={-1}>
      <button type="button">Outside</button>
      <CustomerDirectoryTable customers={[customer]} canEdit onOpen={onOpen} />
    </main>,
  );
  const trigger = screen.getByLabelText("Actions for Avery Sample");
  const menu = trigger.closest("details");
  menu.open = true;
  return { customer, onOpen, trigger, menu };
}

it("keeps a WebKit pointer action available when its containing main receives focus", () => {
  const { customer, onOpen, trigger, menu } = directory();
  const action = screen.getByRole("button", { name: "Open profile" });
  fireEvent.pointerDown(action);
  screen.getByRole("main").focus();
  expect(menu.open).toBe(true);
  fireEvent.pointerUp(action);
  fireEvent.click(action);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(customer.id);
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

it("keeps an iOS Safari tap available when main receives focus after the pointer is released", () => {
  // iOS order: pointerdown → pointerup → compat mousedown focuses <main>
  // (focusin) → click. The menu must survive that focusin or the click
  // lands on nothing.
  const { customer, onOpen, trigger, menu } = directory();
  const action = screen.getByRole("button", { name: "Open profile" });
  fireEvent.pointerDown(action);
  fireEvent.pointerUp(action);
  screen.getByRole("main").focus();
  expect(menu.open).toBe(true);
  fireEvent.click(action);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(customer.id);
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

const menuLabels = (name) => [...screen.getByLabelText(`Actions for ${name}`).closest("details").querySelectorAll(".ui-menu-action")].map((item) => item.textContent);

it("offers Call, Message, Email and Open profile, never a delete, and leaves out what has no phone or email", () => {
  const full = { id: "fixture-full", firstName: "Blake", lastName: "Sample", phone: "+15555550103", email: "blake@example.com" };
  const bare = { id: "fixture-bare", firstName: "Casey", lastName: "Sample" };
  const onEmail = vi.fn();
  const office = render(<CustomerDirectoryTable customers={[full, bare]} canEdit onOpen={vi.fn()} onEmail={onEmail} />);
  expect(menuLabels("Blake Sample")).toEqual(["Call Blake", "Message Blake", "Email Blake", "Open profile"]);
  expect(menuLabels("Casey Sample")).toEqual(["Open profile"]);
  fireEvent.click(screen.getByRole("button", { name: "Email Blake Sample" }));
  expect(onEmail).toHaveBeenCalledWith("blake@example.com");
  office.unmount();
  render(<CustomerDirectoryTable customers={[full]} onOpen={vi.fn()} onEmail={onEmail} />);
  expect(menuLabels("Blake Sample")).toEqual(["Message Blake", "Open profile"]);
});

it("still dismisses on an outside pointer or keyboard focus change after a pointer action", () => {
  const { menu } = directory();
  const action = screen.getByRole("button", { name: "Open profile" });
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
  const action = screen.getByRole("button", { name: "Open profile" });
  action.focus();
  fireEvent.keyDown(action, { key: "Escape" });
  expect(menu.open).toBe(false);
  expect(trigger).toHaveFocus();
});

it("calls through the bridge with the customer's id, for the office only", () => {
  const customer = { id: "fixture-c", firstName: "Casey", lastName: "Sample", phone: "+15555550101" };
  const office = render(<CustomerDirectoryTable customers={[customer]} canEdit />);
  const menu = screen.getByLabelText("Actions for Casey Sample").closest("details");
  menu.open = true;
  const call = screen.getByRole("button", { name: "Call Casey Sample" });
  expect(call).toHaveTextContent(/^Call Casey$/);
  expect(screen.getByRole("button", { name: "Message Casey Sample" })).toHaveTextContent(/^Message Casey$/);
  fireEvent.click(call);
  expect(callLink).toHaveBeenCalledWith({ phone: "+15555550101", customerName: "Casey Sample", customerIdHint: "fixture-c" });
  expect(menu.open).toBe(false);
  office.unmount();
  render(<CustomerDirectoryTable customers={[customer]} />);
  expect(screen.queryByText("Call Casey")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Message / })).toBeInTheDocument();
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
});

it("opens the message panel in place and hides Messages when it cannot open", () => {
  const customer = { id: "fixture-d", firstName: "Drew", lastName: "Sample", phone: "+15555550102" };
  const noId = { ...customer, id: "", firstName: "NoId" };
  const tech = render(<CustomerDirectoryTable customers={[customer]} />);
  const menu = screen.getByLabelText("Actions for Drew Sample").closest("details");
  menu.open = true;
  fireEvent.click(screen.getByRole("button", { name: /^Message / }));
  expect(openSms).toHaveBeenCalledWith(expect.objectContaining({ id: "fixture-d", phone: "+15555550102" }), { layout: "sheet" });
  expect(menu.open).toBe(false);
  tech.rerender(<CustomerDirectoryTable customers={[noId]} />);
  expect(screen.queryByRole("button", { name: /^Message / })).not.toBeInTheDocument();
  tech.rerender(<CustomerDirectoryTable customers={[noId]} canEdit />);
  expect(screen.getByRole("button", { name: /^Message / })).toBeInTheDocument();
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
    .toHaveAccessibleDescription(/9 Lake Rd, Unit 3 ?, Venice.*0102/);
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

it("omits MapPin in compact rows while keeping the Maps link and other icons", () => {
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
  expect(firstRow.querySelector(".directory-phone svg")).toBeInTheDocument();
  expect(firstRow.querySelector('td[data-label="Attention"] svg')).toBeInTheDocument();
});

it.each([true, false])("shows the WaveGuard shield right after the score and leaves an unbooked visit blank (compact: %s)", (compact) => {
  const { container } = render(<CustomerDirectoryTable compact={compact} customers={[
    { id: "gold", firstName: "Jordan", lastName: "Brooks", healthScore: 50, tier: "gold", nextServiceDate: "2026-11-10" },
    { id: "none", firstName: "Avery", lastName: "Sample", healthScore: 56 },
  ]} />);
  const score = screen.getByRole("img", { name: "Health score: 50/100" });
  expect(score.nextElementSibling).toBe(screen.getByRole("img", { name: "WaveGuard Gold" }));
  expect(screen.getAllByRole("img", { name: /^WaveGuard/ })).toHaveLength(1);
  if (compact) {
    const date = screen.getByRole("img", { name: "Next visit Nov 10" });
    expect(screen.getByRole("img", { name: "WaveGuard Gold" }).nextElementSibling).toBe(date);
    expect(screen.getAllByRole("img", { name: /^Next visit/ })).toHaveLength(1);
    expect(container.querySelector('td[data-label="Next service"]')).toBeNull();
  } else {
    expect(container.querySelector('tr[data-place-id="gold"] td[data-label="Next service"]')).toHaveTextContent("Nov 10");
    expect(container.querySelector('tr[data-place-id="none"] td[data-label="Next service"]')).toBeEmptyDOMElement();
  }
});

it("names only the street and city on a phone row while the link maps the full address", () => {
  const address = "9 Lake Rd, Venice, FL 34285";
  render(<CustomerDirectoryTable compact customers={[{ id: "one", firstName: "Jordan", address }]} />);
  const link = screen.getByRole("link", { name: address });
  expect(link).toHaveTextContent(/^9 Lake Rd, Venice$/);
  expect(link.href).toContain(encodeURIComponent(address));
});
