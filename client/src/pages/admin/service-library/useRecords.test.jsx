// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import useRecords from "./useRecords";

// Each read waits until the test answers it.
function heldReads() {
  const reads = [];
  const fetchAll = vi.fn(() => new Promise((resolve, reject) => reads.push({ resolve, reject })));
  return { fetchAll, reads };
}

describe("useRecords", () => {
  it("keeps the newest list when an older read answers last", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    let newer;
    act(() => { newer = result.current.reload(); });

    await act(async () => reads[1].resolve(["new"]));
    await act(async () => reads[0].resolve(["old"]));

    expect(await newer).toEqual(["new"]);
    expect(result.current).toMatchObject({ records: ["new"], loading: false, error: "" });
  });

  it("tells the caller nothing came when a newer read has started", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    let older;
    act(() => { older = result.current.reload(); });
    act(() => { result.current.reload(); });

    await act(async () => reads[1].reject(new Error("Down")));

    expect(await older).toBeNull();
    expect(result.current).toMatchObject({ loading: true, error: "" });
  });

  it("keeps the last list when a read fails, and clears the error on the next one", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    await act(async () => reads[0].resolve(["kept"]));

    let failed;
    act(() => { failed = result.current.reload(); });
    await act(async () => reads[1].reject(new Error("Down")));
    expect(await failed).toBeNull();
    expect(result.current).toMatchObject({ records: ["kept"], loading: false, error: "Down" });

    act(() => { result.current.reload(); });
    await act(async () => reads[2].resolve(["again"]));
    expect(result.current).toMatchObject({ records: ["again"], error: "" });
  });

  it("refreshes behind the list, and tells the caller when that fails", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    await act(async () => reads[0].resolve(["first"]));

    let refreshed;
    act(() => { refreshed = result.current.refresh().catch((error) => error.message); });
    expect(result.current).toMatchObject({ records: ["first"], loading: false });
    await act(async () => reads[1].reject(new Error("Down")));
    expect(await refreshed).toBe("Down");
    expect(result.current).toMatchObject({ records: ["first"], loading: false, error: "" });

    act(() => { result.current.refresh(); });
    act(() => { result.current.reload(); });
    await act(async () => reads[3].resolve(["newest"]));
    await act(async () => reads[2].resolve(["older"]));
    expect(result.current.records).toEqual(["newest"]);
  });

  it("reads only while its list is on screen", async () => {
    const fetchAll = vi.fn(async () => ["row"]);
    const { result, rerender } = renderHook(({ active }) => useRecords(fetchAll, active), { initialProps: { active: false } });
    expect(fetchAll).not.toHaveBeenCalled();

    rerender({ active: true });
    await waitFor(() => expect(result.current.records).toEqual(["row"]));
    expect(fetchAll).toHaveBeenCalledTimes(1);
  });
});
