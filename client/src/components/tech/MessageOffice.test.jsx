// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import MessageOffice from "./MessageOffice";

vi.mock("../../utils/admin-fetch", async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
const at = new Date().toISOString();
beforeEach(() => adminFetch.mockReset().mockResolvedValue({ enabled: true, messages: [
  { id: "m1", sender: "technician", body: "Which gate is it?", photos: [], createdAt: at },
  { id: "m2", sender: "owner", replyToId: "m1", body: "The left one", photos: [], createdAt: at, gotItAt: null }] }));
afterEach(cleanup);

it.each(["/admin/dispatch", "/admin/customers"])("counts the answers on the button on %s, and opens them in the sheet", async (pathname) => {
  render(<MessageOffice pathname={pathname} />);
  fireEvent.click(await screen.findByRole("button", { name: "Office, 1 new" }));
  expect(await screen.findByRole("dialog", { name: "Office" })).toHaveTextContent("You asked: Which gate is it?The left one");
});

it("stays off Messages, where it would cover Send, and asks for nothing there", async () => {
  const { rerender } = render(<MessageOffice pathname="/admin/communications" />);
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.queryByRole("button", { name: /Office/ })).toBeNull();
  expect(adminFetch).not.toHaveBeenCalled();
  rerender(<MessageOffice pathname="/admin/customers" />);
  expect(await screen.findByRole("button", { name: "Office, 1 new" })).toBeInTheDocument();
});

it("keeps an open sheet and its words when the page changes to Messages", async () => {
  const { rerender } = render(<MessageOffice pathname="/admin/customers" />);
  fireEvent.click(await screen.findByRole("button", { name: "Office, 1 new" }));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "On my way" } });
  rerender(<MessageOffice pathname="/admin/communications" />);
  expect(screen.getByLabelText("Message")).toHaveValue("On my way");
  expect(screen.getByRole("dialog", { name: "Office" })).toHaveTextContent("The left one");
});
