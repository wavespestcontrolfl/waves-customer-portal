// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useReferralsData } from "./useReferralsData";

afterEach(() => { cleanup(); vi.useRealTimers(); });

const promoter = (n) => ({ id: n, first_name: "Example", last_name: `Promoter ${n}` });
// One answer per path; `queue` answers come from the list, so a test can hold one back.
function reader(queueAnswers) {
  const asked = [];
  const read = vi.fn((path) => {
    asked.push(path);
    if (path === "/admin/referrals/queue") return queueAnswers.shift();
    if (path.startsWith("/admin/referrals/promoters")) return Promise.resolve({ promoters: [promoter(1)], hasMore: true });
    if (path === "/admin/referrals/inbound") return Promise.resolve({ items: [] });
    return Promise.resolve({});
  });
  return { read, asked };
}
const held = () => {
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  return { answer, release };
};

describe("useReferralsData", () => {
  it("shows loading only until the first answer, then reads again in place", async () => {
    const second = held();
    const { read } = reader([Promise.resolve({ referrals: [{ id: "a" }] }), second.answer]);
    const { result } = renderHook(() => useReferralsData(read));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.version).toBe(1);

    let done;
    act(() => { done = result.current.load(); });
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.queue).toEqual([{ id: "a" }]);
    await act(async () => { second.release({ referrals: [] }); await done; });
    expect(result.current.refreshing).toBe(false);
    expect(result.current.queue).toEqual([]);
    expect(result.current.version).toBe(2);
  });

  it("uses the newest read: an older answer that lands late is dropped", async () => {
    const older = held();
    const { read } = reader([Promise.resolve({ referrals: [] }), older.answer, Promise.resolve({ referrals: [{ id: "new" }] })]);
    const { result } = renderHook(() => useReferralsData(read));
    await waitFor(() => expect(result.current.loading).toBe(false));

    let first;
    let second;
    act(() => { first = result.current.load(); });
    await act(async () => { second = result.current.load(); await second; });
    expect(result.current.queue).toEqual([{ id: "new" }]);
    await act(async () => { older.release({ referrals: [{ id: "old" }] }); await first; });
    expect(result.current.queue).toEqual([{ id: "new" }]);
    expect(result.current.version).toBe(2);
  });

  it("keeps a failed read apart from an empty list", async () => {
    const { read } = reader([Promise.reject(new Error("down"))]);
    const { result } = renderHook(() => useReferralsData(read));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.errors).toMatchObject({ queue: true, stats: false, inbound: false });
    expect(result.current.queue).toEqual([]);
  });
});
