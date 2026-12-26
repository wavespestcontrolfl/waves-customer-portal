// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../lib/adminFetch";
import useSavedAnswer from "./useSavedAnswer";

vi.mock("../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
const KEY = "saved_answer_test";
const reply = (body, ok = true) => ({ ok, json: async () => body });
const pick = ({ items }) => items.filter((item) => item !== "skip");
const saved = () => JSON.parse(window.localStorage.getItem(KEY));
const show = () => renderHook(() => useSavedAnswer("/tech/things", KEY, pick));

beforeEach(() => { window.localStorage.clear(); adminFetch.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("gives what the device kept at once, then the server's answer, and keeps that one", async () => {
  window.localStorage.setItem(KEY, JSON.stringify(["old"]));
  adminFetch.mockResolvedValue(reply({ items: ["new", "skip"] }));
  const { result } = show();
  expect(result.current).toMatchObject({ data: ["old"] });
  await waitFor(() => expect(result.current.data).toEqual(["new"]));
  expect(result.current.error).toBeUndefined();
  expect(saved()).toEqual(["new"]);
  expect(adminFetch).toHaveBeenCalledWith("/tech/things", expect.anything());
});

it.each([
  ["no signal", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a refusal", async () => reply({ error: "No" }, false)],
  ["an answer without the part to keep", async () => reply({})],
])("keeps the saved answer on %s, says it is not fresh, and asks again on Retry", async (_name, answer) => {
  window.localStorage.setItem(KEY, JSON.stringify(["old"]));
  adminFetch.mockImplementationOnce(answer).mockResolvedValue(reply({ items: ["new"] }));
  const { result } = show();
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(result.current.data).toEqual(["old"]);
  expect(saved()).toEqual(["old"]);
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.data).toEqual(["new"]));
  expect(result.current.error).toBeUndefined();
});

it("asks again by itself when the connection is back, and only after a failure", async () => {
  adminFetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(reply({ items: ["new"] }));
  const { result } = show();
  await waitFor(() => expect(result.current).toMatchObject({ data: null, error: true }));
  act(() => { window.dispatchEvent(new Event("online")); });
  await waitFor(() => expect(result.current.data).toEqual(["new"]));
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(adminFetch).toHaveBeenCalledTimes(2);
});

it("still answers when the device keeps nothing or kept something unreadable", async () => {
  window.localStorage.setItem(KEY, "{not json");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  adminFetch.mockResolvedValue(reply({ items: ["new"] }));
  const { result } = show();
  expect(result.current.data).toBeNull();
  await waitFor(() => expect(result.current.data).toEqual(["new"]));
});

it("stops asking when it is closed", () => {
  adminFetch.mockReturnValue(new Promise(() => {}));
  const { unmount } = show();
  const [, { signal }] = adminFetch.mock.calls[0];
  unmount();
  expect(signal.aborted).toBe(true);
});
