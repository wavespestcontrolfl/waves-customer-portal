// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import RebatesPage from "./RebatesPage";
import { forgetLastLists } from "../../lib/adminReadCache";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: () => {} }));

const program = (extra) => ({ id: "a", name: "Zorvex Rewards", benefit: "5% back", kind: "rebate", products: [], status: "new", group: "now", opensOn: "2026-10-01", closesOn: "2027-01-15", expected: false, confirmed: true, ...extra });
const list = (programs, extra) => ({ today: "2026-12-30", paid: [], programs, ...extra });
const show = async (data) => { adminFetch.mockResolvedValueOnce(data); render(<RebatesPage />); await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull()); };
vi.mock("../../components/ProductPhoto", () => ({ ProductPhotoById: () => null }));
beforeEach(() => { adminFetch.mockReset(); forgetLastLists(); });
afterEach(cleanup);

test("Joined saves the choice and shows the list the server answers with", async () => {
  await show(list([program({ step: "Register", confirmed: false })]));
  expect(screen.getByText("Ends Jan 15, not confirmed")).toBeTruthy();
  adminFetch.mockResolvedValueOnce(list([program({ group: "joined", status: "joined" })]));
  fireEvent.click(screen.getByRole("button", { name: "Joined" }));
  await screen.findByRole("button", { name: "Owed" });
  expect(adminFetch.mock.calls[1]).toEqual(["/admin/rebates/a", { method: "POST", body: JSON.stringify({ action: "joined" }) }]);
});

test("a payment that does not save keeps the box open with what was typed", async () => {
  await show(list([program({ group: "owed", status: "joined", owed: 64.5 })]));
  fireEvent.click(screen.getByRole("button", { name: "Paid" }));
  const box = within(screen.getByRole("dialog"));
  fireEvent.change(box.getByLabelText("Amount"), { target: { value: "60" } });
  adminFetch.mockRejectedValueOnce(new Error("Enter the date."));
  fireEvent.click(box.getByRole("button", { name: "Save" }));
  expect(await box.findByText("Enter the date.")).toBeTruthy();
  expect(box.getByLabelText("Amount").value).toBe("60");
  expect(JSON.parse(adminFetch.mock.calls[1][1].body)).toEqual({ action: "paid", amount: 60, on: "2026-12-30", requestId: expect.any(String) });
  const first = adminFetch.mock.calls[1][1].body;
  adminFetch.mockResolvedValueOnce(list([]));
  fireEvent.click(box.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(adminFetch.mock.calls[2][1].body).toBe(first)); // the same save again, not a second payment
});

test("an amount owed can be corrected, before and after it is claimed", async () => {
  await show(list([program({ group: "owed", status: "joined", owed: 64.5, claimed: true, claimBy: "2027-02-15" })]));
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Paid", "Edit"]);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const box = within(screen.getByRole("dialog"));
  expect([box.getByLabelText("Amount").value, box.getByLabelText("Claim by").value]).toEqual(["64.5", "2027-02-15"]);
  fireEvent.change(box.getByLabelText("Amount"), { target: { value: "46.5" } });
  adminFetch.mockResolvedValueOnce(list([program({ group: "owed", status: "joined", owed: 46.5 })]));
  fireEvent.click(box.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("$46.50")).toBeTruthy();
  expect(JSON.parse(adminFetch.mock.calls[1][1].body)).toMatchObject({ action: "owed", amount: 46.5, on: "2027-02-15" });
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Paid", "Claimed", "Edit"]);
});

test("a guess says usually, and a program too big for us has no buttons", async () => {
  await show(list([program({ group: "later", expected: true, opensOn: "2027-09-01" }), program({ id: "b", name: "Big one", group: "big" })]));
  expect(screen.getByText("Usually opens Sep 1")).toBeTruthy();
  expect(screen.getByText("Too big for us")).toBeTruthy();
  expect(screen.queryAllByRole("button")).toEqual([]);
});

test("the step to take is the first button, and opens the program's own page", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  await show(list([program({ step: "Register", url: "https://zorvex.example/join", products: [{ id: "p", name: "Zorvexone SC" }] })]));
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Register", "Joined", "Skip"]);
  expect(screen.getByText("Zorvexone SC")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Register" }));
  expect(open).toHaveBeenCalledWith("https://zorvex.example/join", "_blank", "noopener,noreferrer");
  expect(adminFetch).toHaveBeenCalledTimes(1);
});
