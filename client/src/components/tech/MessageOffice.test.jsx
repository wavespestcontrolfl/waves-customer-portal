// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import MessageOffice from "./MessageOffice";

vi.mock("../../utils/admin-fetch", async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
const at = new Date().toISOString();
beforeEach(() => adminFetch.mockReset().mockResolvedValue({ enabled: true, messages: [
  { id: "m1", sender: "technician", body: "Which gate is it?", photos: [], createdAt: at },
  { id: "m2", sender: "owner", replyToId: "m1", body: "The left one", photos: [], createdAt: at, gotItAt: null }] }));
afterEach(cleanup);

it.each(["/admin/dispatch", "/admin/customers"])("floats one Office button on %s, which opens the sheet", async (pathname) => {
  render(<MessageOffice pathname={pathname} />);
  fireEvent.click(await screen.findByRole("button", { name: "Office" }));
  expect(await screen.findByRole("dialog", { name: "Office" })).toBeInTheDocument();
});

it("shows the office's answer on Schedule and not on other pages", async () => {
  const { rerender } = render(<MessageOffice pathname="/admin/dispatch" />);
  expect(await screen.findByRole("region", { name: "Office answered" })).toHaveTextContent("You asked: Which gate is it?The left one");
  rerender(<MessageOffice pathname="/admin/customers" />);
  expect(screen.queryByRole("region", { name: "Office answered" })).toBeNull();
});

it("stays off Messages, where it would cover Send", async () => {
  render(<MessageOffice pathname="/admin/communications" />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.queryByRole("button", { name: "Office" })).toBeNull();
});
