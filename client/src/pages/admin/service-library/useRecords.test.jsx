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

  it("keeps the newer copy of a row when a read that began before it answers last", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    const at = (minute) => `2026-12-19T15:0${minute}:00.000Z`;
    await act(async () => reads[0].resolve([{ id: 1, price: 40, updated_at: at(0) }, { id: 2, name: "Ant", updated_at: at(0) }]));

    act(() => { result.current.reload(); });
    act(() => result.current.showSaved({ id: 1, price: 55, updated_at: at(5) }));
    await act(async () => reads[1].resolve([{ id: 1, price: 50, updated_at: at(2) }, { id: 2, name: "Ants", updated_at: at(3) }]));

    expect(result.current.records).toEqual([{ id: 1, price: 55, updated_at: at(5) }, { id: 2, name: "Ants", updated_at: at(3) }]);
  });

  it("tells the newer copy by its time, however the two times are written", async () => {
    const { fetchAll, reads } = heldReads();
    const { result } = renderHook(() => useRecords(fetchAll));
    await act(async () => reads[0].resolve([{ id: 1, price: 40, updated_at: "2026-12-19T15:00:00Z" }]));

    act(() => { result.current.reload(); });
    act(() => result.current.showSaved({ id: 1, price: 55, updated_at: "2026-12-19T15:05:00.500Z" }));
    await act(async () => reads[1].resolve([{ id: 1, price: 50, updated_at: "2026-12-19T15:05:00Z" }]));

    expect(result.current.records).toEqual([{ id: 1, price: 55, updated_at: "2026-12-19T15:05:00.500Z" }]);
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

  it("reads only while its list is on screen", async () => {
    const fetchAll = vi.fn(async () => ["row"]);
    const { result, rerender } = renderHook(({ active }) => useRecords(fetchAll, active), { initialProps: { active: false } });
    expect(fetchAll).not.toHaveBeenCalled();

    rerender({ active: true });
    await waitFor(() => expect(result.current.records).toEqual(["row"]));
    expect(fetchAll).toHaveBeenCalledTimes(1);
  });
});
