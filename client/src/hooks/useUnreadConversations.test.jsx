// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import useUnreadConversations, { notifyUnreadChanged, useConversationCounts } from "./useUnreadConversations";
import { adminFetch } from "../utils/admin-fetch";
vi.mock("../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});
afterEach(cleanup);
it("counts conversations for the global badge", async () => {
  adminFetch.mockResolvedValue({ conversations: 2, messages: 9 });
  const { result } = renderHook(() => useUnreadConversations());
  await waitFor(() => expect(result.current).toBe(2));
  expect(adminFetch).toHaveBeenCalledWith("/admin/communications/unread-count");
});
it("scopes the profile badge and refreshes after an acknowledged read", async () => {
  adminFetch.mockResolvedValueOnce({ conversations: 2 }).mockResolvedValue({ conversations: 0 });
  const { result } = renderHook(() => useUnreadConversations(true, "customer-a"));
  await waitFor(() => expect(result.current).toBe(2));
  expect(adminFetch).toHaveBeenCalledWith("/admin/communications/unread-count?customerId=customer-a");
  act(notifyUnreadChanged);
  await waitFor(() => expect(result.current).toBe(0));
});
it("retains the last confirmed count if refresh fails", async () => {
  adminFetch.mockResolvedValueOnce({ conversations: 3 }).mockRejectedValue(new Error("Unavailable"));
  const { result } = renderHook(() => useUnreadConversations(true, "customer-a"));
  await waitFor(() => expect(result.current).toBe(3));
  act(notifyUnreadChanged);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
  expect(result.current).toBe(3);
});
it("does not read admin counts when disabled", () => {
  const { result } = renderHook(() => useUnreadConversations(false, "customer-a"));
  expect(result.current).toBe(0);
  expect(adminFetch).not.toHaveBeenCalled();
});

it("ignores a previous customer's response after switching customers", async () => {
  let resolvePrevious;
  adminFetch.mockImplementationOnce(() => new Promise(resolve => { resolvePrevious = resolve; }))
    .mockResolvedValue({ conversations: 1 });
  const { result, rerender } = renderHook(({ id }) => useUnreadConversations(true, id), { initialProps: { id: "customer-a" } });
  rerender({ id: "customer-b" });
  await waitFor(() => expect(result.current).toBe(1));
  await act(async () => { resolvePrevious({ conversations: 5 }); });
  expect(result.current).toBe(1);
});

it("does not restore an old count when a poll finishes after the read refresh", async () => {
  let resolvePoll;
  adminFetch.mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }))
    .mockResolvedValue({ conversations: 0 });
  const { result } = renderHook(() => useUnreadConversations(true, "customer-a"));
  act(notifyUnreadChanged);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
  await act(async () => { resolvePoll({ conversations: 3 }); });
  expect(result.current).toBe(0);
});

it.each([{}, { conversations: -1 }, { conversations: "2" }])("retains the confirmed badge for an invalid count payload: %j", async (payload) => {
  adminFetch.mockResolvedValueOnce({ conversations: 3 }).mockResolvedValue(payload);
  const { result } = renderHook(() => useUnreadConversations());
  await waitFor(() => expect(result.current).toBe(3));
  act(notifyUnreadChanged);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
  expect(result.current).toBe(3);
});

it("refreshes from a visible push and removes its listener on unmount", async () => {
  const worker = new EventTarget();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
  try {
    adminFetch.mockResolvedValueOnce({ conversations: 2 }).mockResolvedValue({ conversations: 4 });
    const { result, unmount } = renderHook(() => useUnreadConversations());
    await waitFor(() => expect(result.current).toBe(2));
    act(() => worker.dispatchEvent(new MessageEvent("message", { data: { type: "waves:push-received" } })));
    await waitFor(() => expect(result.current).toBe(4));
    unmount();
    act(() => worker.dispatchEvent(new MessageEvent("message", { data: { type: "waves:push-received" } })));
    expect(adminFetch).toHaveBeenCalledTimes(2);
  } finally {
    delete navigator.serviceWorker;
  }
});

it("refreshes both counts together without adding a second request", async () => {
  adminFetch.mockResolvedValueOnce({ conversations: 2, needsReplyConversations: 5 })
    .mockResolvedValueOnce({ conversations: 0, needsReplyConversations: 5 })
    .mockResolvedValueOnce({ conversations: 0, needsReplyConversations: 0 });
  const { result } = renderHook(() => useConversationCounts());
  await waitFor(() => expect(result.current).toEqual({ unread: 2, needsReply: { total: 5, unread: 2 } }));
  expect(adminFetch).toHaveBeenCalledTimes(1);
  act(notifyUnreadChanged);
  await waitFor(() => expect(result.current).toEqual({ unread: 0, needsReply: { total: 5, unread: 0 } }));
  act(notifyUnreadChanged);
  await waitFor(() => expect(result.current).toEqual({ unread: 0, needsReply: { total: 0, unread: 0 } }));
  expect(adminFetch).toHaveBeenCalledTimes(3);
});

it.each([undefined, -1, 1, 2.5, "5"])("falls back to unread for an unavailable or inconsistent total of %j", async total => {
  adminFetch.mockResolvedValueOnce({ conversations: 0, needsReplyConversations: 5 })
    .mockResolvedValueOnce({ conversations: 2, needsReplyConversations: total });
  const { result } = renderHook(() => useConversationCounts());
  await waitFor(() => expect(result.current.needsReply?.total).toBe(5));
  act(notifyUnreadChanged);
  await waitFor(() => expect(result.current).toEqual({ unread: 2, needsReply: null }));
});

it("keeps the badge independent from unread chats still waiting after Done", async () => {
  adminFetch.mockResolvedValueOnce({ conversations: 2, needsReplyConversations: 1, unreadNeedsReplyConversations: 0 })
    .mockResolvedValueOnce({ conversations: 2, needsReplyConversations: 1, unreadNeedsReplyConversations: 1 });
  const { result } = renderHook(() => useConversationCounts());
  await waitFor(() => expect(result.current).toEqual({ unread: 2, needsReply: { total: 1, unread: 0 } }));
  act(notifyUnreadChanged);
  await waitFor(() => expect(result.current.needsReply).toEqual({ total: 1, unread: 1 }));
});
