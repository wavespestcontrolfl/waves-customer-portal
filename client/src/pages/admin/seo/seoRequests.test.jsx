// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeoReadState, SeoRefreshFailed, useSeoAction, useSeoRead } from "./seoRequests";

afterEach(cleanup);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("useSeoRead", () => {
  it("drops a slow answer for an earlier choice", async () => {
    const slow = deferred();
    const read = (period) => (period === "week" ? slow.promise : Promise.resolve({ rows: "month" }));
    const { result, rerender } = renderHook(({ period }) => useSeoRead(() => read(period), period), {
      initialProps: { period: "week" },
    });
    rerender({ period: "month" });
    await waitFor(() => expect(result.current.data).toEqual({ rows: "month" }));

    await act(async () => slow.resolve({ rows: "week" }));
    expect(result.current.data).toEqual({ rows: "month" });
    expect(result.current.loading).toBe(false);
  });

  it("reports why a read failed, and reads again on reload", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("Synthetic outage")).mockResolvedValueOnce({ ok: 1 });
    const { result } = renderHook(() => useSeoRead(read));
    await waitFor(() => expect(result.current.error).toBe("Synthetic outage"));
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(false);

    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data).toEqual({ ok: 1 }));
    expect(result.current.error).toBe("");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps the last answer on screen while the same read is asked again", async () => {
    const second = deferred();
    const read = vi.fn().mockResolvedValueOnce({ n: 1 }).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useSeoRead(read));
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));

    act(() => result.current.reload());
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toEqual({ n: 1 });
    await act(async () => second.resolve({ n: 2 }));
    expect(result.current.data).toEqual({ n: 2 });
  });

  it("keeps the last answer when the same read fails on a re-read, and says why", async () => {
    const read = vi.fn().mockResolvedValueOnce({ n: 1 }).mockRejectedValueOnce(new Error("Synthetic outage")).mockResolvedValueOnce({ n: 3 });
    const { result } = renderHook(() => useSeoRead(read));
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));

    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBe("Synthetic outage"));
    expect(result.current.data).toEqual({ n: 1 });

    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data).toEqual({ n: 3 }));
    expect(result.current.error).toBe("");
  });

  it("does not keep one choice's answer under another choice whose read failed", async () => {
    const read = (period) => (period === "week" ? Promise.resolve({ rows: "week" }) : Promise.reject(new Error("Synthetic outage")));
    const { result, rerender } = renderHook(({ period }) => useSeoRead(() => read(period), period), {
      initialProps: { period: "week" },
    });
    await waitFor(() => expect(result.current.data).toEqual({ rows: "week" }));

    rerender({ period: "month" });
    await waitFor(() => expect(result.current.error).toBe("Synthetic outage"));
    expect(result.current.data).toBeNull();
  });

  it("does not ask again when only the function is new, as it is on every render", async () => {
    const read = vi.fn().mockResolvedValue({ ok: 1 });
    const { result, rerender } = renderHook(() => useSeoRead(() => read(), "same"));
    await waitFor(() => expect(result.current.data).toEqual({ ok: 1 }));
    rerender();
    rerender();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("asks nothing while the key is not known yet", async () => {
    const read = vi.fn().mockResolvedValue({ ok: 1 });
    const { result, rerender } = renderHook(({ key }) => useSeoRead(read, key), { initialProps: { key: null } });
    expect(read).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(true);

    rerender({ key: "bradenton|pest control" });
    await waitFor(() => expect(result.current.data).toEqual({ ok: 1 }));
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("useSeoAction", () => {
  it("is busy while the press runs, then says why it failed", async () => {
    const press = deferred();
    const { result } = renderHook(() => useSeoAction());
    let done;
    act(() => {
      done = result.current.run(() => press.promise, "row-7");
    });
    expect(result.current.busy).toBe("row-7");

    await act(async () => {
      press.reject(new Error("Synthetic outage"));
      await done;
    });
    expect(result.current.busy).toBeNull();
    expect(result.current.error).toBe("Synthetic outage");
  });

  it("puts a status the route answers on purpose in staff words", async () => {
    const { result } = renderHook(() => useSeoAction({ 409: "A scan is already running." }));
    await act(() => result.current.run(() => Promise.reject(Object.assign(new Error("409 Conflict"), { status: 409 }))));
    expect(result.current.error).toBe("A scan is already running.");

    await act(() => result.current.run(() => Promise.reject(Object.assign(new Error("Synthetic outage"), { status: 503 }))));
    expect(result.current.error).toBe("Synthetic outage");
  });

  it("clears the last failure when the next press works", async () => {
    const { result } = renderHook(() => useSeoAction());
    await act(() => result.current.run(() => Promise.reject(new Error("Synthetic outage"))));
    expect(result.current.error).toBe("Synthetic outage");
    await act(() => result.current.run(() => Promise.resolve()));
    expect(result.current.error).toBe("");
  });
});

describe("SeoRefreshFailed", () => {
  it("says a re-read failed only while the last answer is still on screen, and asks again on Retry", () => {
    const reload = vi.fn();
    const { container, rerender } = render(<SeoRefreshFailed read={{ data: { n: 1 }, error: "", reload }} what="Site audit" />);
    expect(container).toBeEmptyDOMElement();
    // No answer on screen: SeoReadState says it, not this line.
    rerender(<SeoRefreshFailed read={{ data: null, error: "Synthetic outage", reload }} what="Site audit" />);
    expect(container).toBeEmptyDOMElement();

    rerender(<SeoRefreshFailed read={{ data: { n: 1 }, error: "Synthetic outage", reload }} what="Site audit" />);
    expect(screen.getByText("Site audit not refreshed: Synthetic outage")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("SeoReadState", () => {
  it("says the read is on its way", () => {
    render(<SeoReadState read={{ loading: true, error: "" }} what="Heat map" />);
    expect(screen.getByText("Loading.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("says why the read failed and asks again on Retry", () => {
    const reload = vi.fn();
    render(<SeoReadState read={{ loading: false, error: "Synthetic outage", reload }} what="Heat map" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Heat map unavailable: Synthetic outage");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("says unavailable when the answer came back without what the view needs", () => {
    render(<SeoReadState read={{ loading: false, error: "", reload: vi.fn() }} what="Refresh audit" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Refresh audit unavailable.");
  });
});
