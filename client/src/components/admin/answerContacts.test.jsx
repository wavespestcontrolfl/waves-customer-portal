// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderAnswerInline } from "./answerInline";

const show = (text, options) => render(<MemoryRouter><p>{renderAnswerInline(text, options)}</p></MemoryRouter>);
const links = () => [...document.querySelectorAll("p a, p button")].map((el) => el.textContent);

beforeEach(() => vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) })));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("a tapped number asks first, then rings the signed-in person's own phone", async () => {
  show("Sam's number is **(941) 555-0142**.");
  fireEvent.click(screen.getByRole("button", { name: "Call (941) 555-0142" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent("(941) 555-0142");
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Call" })));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ to: "(941) 555-0142", ownCell: true });
});

it("a login without office calls dials from its own phone", () => {
  show("Call (941) 555-0142.", { canCall: false });
  expect(screen.getByRole("link", { name: "(941) 555-0142" })).toHaveAttribute("href", "tel:9415550142");
});

it("an email opens Gmail and an address opens directions", () => {
  show("Write pat@example.com. Unit B at 4907 18th Street West, Bradenton.");
  expect(screen.getByRole("link", { name: "pat@example.com" }).href).toBe("https://mail.google.com/mail/?view=cm&fs=1&to=pat%40example.com");
  const address = screen.getByRole("link", { name: "4907 18th Street West, Bradenton" });
  expect(new URL(address.href).searchParams.get("destination")).toBe("4907 18th Street West, Bradenton, FL");
});

it.each([
  ["Call 941-555-0142 or +19415550143", ["941-555-0142", "+19415550143"]],
  ["At 100 Example Dr, Pat said yes", ["100 Example Dr"]],
  ["12 N Palm Ave, Unit 4, Venice, FL 34285.", ["12 N Palm Ave, Unit 4, Venice, FL 34285"]],
  ["7 Lake House Cove Rd", ["7 Lake House Cove Rd"]],
  ["Invoice 9415550142, INV-941-555-0142, $1,234.56", []],
  ["2 visits on the way, 3 Tree & Shrub, Dec 21 at 2 PM", []],
  ["[Pat, 941-555-0142](/admin/customers?customerId=a)", ["Pat, 941-555-0142"]],
  ["[Pay](http://example.invalid/941-555-0142)", []],
])("finds only real contacts in %s", (text, expected) => {
  show(text);
  expect(links()).toEqual(expected);
});
