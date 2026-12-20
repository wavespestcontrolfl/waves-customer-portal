// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render as renderPlain, waitFor } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnsavedLeaveGuard } from "./useUnsavedLeaveGuard";
import { confirmLeaveIfGuarded } from "../lib/navigation-guard";

const render = (ui) => renderPlain(ui, { wrapper: MemoryRouter });

function Harness({ dirty, message }) {
  useUnsavedLeaveGuard(dirty, message);
  return <a href="/admin/other">Other</a>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useUnsavedLeaveGuard", () => {
  it("guards beforeunload, registerLeaveGuard, and in-app link clicks only when dirty", () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { rerender } = render(<Harness dirty={false} message="Leave?" />);

    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
    expect(confirmLeaveIfGuarded()).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();

    rerender(<Harness dirty message="Leave this page?" />);

    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
    expect(confirmLeaveIfGuarded()).toBe(false);
    expect(confirmSpy).toHaveBeenCalledWith("Leave this page?");

    const link = document.querySelector("a");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);

    rerender(<Harness dirty={false} message="Leave this page?" />);
    expect(confirmLeaveIfGuarded()).toBe(true);
  });

  it("skips prompt on same-document #hash anchors while guarding cross-page #hash links", () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    function HashHarness() {
      useUnsavedLeaveGuard(true, "Leave?");
      return (
        <div>
          <a id="same-hash" href="#section">Same</a>
          <a id="other-hash" href="/admin/customers#comms">Other</a>
        </div>
      );
    }
    render(<HashHarness />);

    const sameClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("same-hash").dispatchEvent(sameClick);
    expect(sameClick.defaultPrevented).toBe(false);
    expect(confirmSpy).not.toHaveBeenCalled();

    const crossClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("other-hash").dispatchEvent(crossClick);
    expect(crossClick.defaultPrevented).toBe(true);
    expect(confirmSpy).toHaveBeenCalledWith("Leave?");
  });

  it("does not ask for a phone number, a download or another site, which never leave the editor", () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    function StayHarness() {
      useUnsavedLeaveGuard(true, "Leave?");
      return (
        <div onClick={(event) => event.preventDefault()}>
          <a href="tel:+19415550100">Call</a>
          <a href="/files/example.pdf" download>Save file</a>
          <a href="https://example.com/">Other site</a>
        </div>
      );
    }
    render(<StayHarness />);
    document.querySelectorAll("a").forEach((link) => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("asks on another URL of the same page unless that page keeps its editor open", () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const here = `${window.location.pathname}?invoice=example`;
    function SamePageHarness({ samePageKeepsWork }) {
      useUnsavedLeaveGuard(true, "Leave?", { samePageKeepsWork });
      return <div onClick={(event) => event.preventDefault()}><a href={here}>Same page</a></div>;
    }
    const click = () => document.querySelector("a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const { rerender } = render(<SamePageHarness />);
    click();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    rerender(<SamePageHarness samePageKeepsWork />);
    click();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });

  it("asks per URL of the page when only some of them keep the editor open", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    let navigate;
    function ReportHarness() {
      navigate = useNavigate();
      useUnsavedLeaveGuard(true, "Leave?", { samePageKeepsWork: (url) => url.searchParams.get("report") === "a" });
      return (
        <div onClick={(event) => event.preventDefault()}>
          <a href="/admin/reports?report=a&tab=photos">Same report</a>
          <a href="/admin/reports?report=b">Other report</a>
          <a href="/admin/bids?report=a">Other page</a>
        </div>
      );
    }
    window.history.replaceState(null, "", "/admin/reports?report=b");
    renderPlain(<BrowserRouter><ReportHarness /></BrowserRouter>);
    act(() => navigate("/admin/reports?report=a"));
    act(() => navigate("/admin/reports?report=a&tab=photos"));
    const click = (name) => [...document.querySelectorAll("a")].find((link) => link.textContent === name)
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    click("Same report");
    expect(confirmSpy).not.toHaveBeenCalled();
    click("Other report");
    click("Other page");
    expect(confirmSpy).toHaveBeenCalledTimes(2);

    act(() => { window.history.back(); });
    await waitFor(() => expect(window.location.search).toBe("?report=a"));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    act(() => { window.history.back(); });
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(window.location.search).toBe("?report=a"));
  });

  it("asks before Back leaves, and returns to the open URL, after the page added URLs of its own", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    let navigate;
    function PushHarness() {
      navigate = useNavigate();
      useUnsavedLeaveGuard(true, "Leave?");
      return null;
    }
    renderPlain(<BrowserRouter><PushHarness /></BrowserRouter>);
    act(() => navigate("/admin/bids"));
    act(() => navigate("/admin/bids?tab=files"));
    window.history.go(-2);
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.search).toBe("?tab=files"));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });
});
