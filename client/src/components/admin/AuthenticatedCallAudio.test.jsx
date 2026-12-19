// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AuthenticatedCallAudio from "./AuthenticatedCallAudio";

const createObjectURLDescriptor = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const revokeObjectURLDescriptor = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

function restoreUrlMethod(name, descriptor) {
  if (descriptor) Object.defineProperty(URL, name, descriptor);
  else delete URL[name];
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => "blob:call-recording"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  restoreUrlMethod("createObjectURL", createObjectURLDescriptor);
  restoreUrlMethod("revokeObjectURL", revokeObjectURLDescriptor);
});

describe("AuthenticatedCallAudio", () => {
  it("waits for explicit intent, then keeps the JWT in Authorization and uses a Blob URL", async () => {
    const token = "staff.header.payload.signature";
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    localStorage.setItem("waves_admin_token", token);
    fetch.mockResolvedValue({ ok: true, status: 200, blob: vi.fn().mockResolvedValue(blob) });

    const { container, unmount } = render(
      <AuthenticatedCallAudio recordingId="RE id/with spaces" className="w-full" />,
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("audio")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load call recording" }));

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [requestUrl, options] = fetch.mock.calls[0];
    expect(requestUrl).toBe("/api/admin/call-recordings/audio/RE%20id%2Fwith%20spaces");
    expect(requestUrl).not.toContain("?");
    expect(options.headers.Authorization).toBe(`Bearer ${token}`);
    expect(options.cache).toBe("no-store");
    expect(container.innerHTML).not.toContain(token);

    const player = await screen.findByLabelText("Call recording");
    await waitFor(() => expect(player).toHaveAttribute("src", "blob:call-recording"));
    expect(player).toHaveAttribute("controls");
    expect(player).toHaveAttribute("preload", "none");
    expect(player.parentElement).toHaveAttribute("data-audio-state", "ready");
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);

    const signal = options.signal;
    unmount();
    expect(signal.aborted).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:call-recording");
  });

  it("does not issue an unauthenticated request and exposes an accessible retry", async () => {
    render(<AuthenticatedCallAudio recordingId="RE123" />);

    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Load call recording" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Recording unavailable");
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Retry call recording" })).toBeInTheDocument();
  });

  it("retries a failed request once when the user asks", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    fetch
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        blob: vi.fn().mockResolvedValue(blob),
      });

    render(<AuthenticatedCallAudio recordingId="RE123" />);
    fireEvent.click(screen.getByRole("button", { name: "Load call recording" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Recording unavailable");

    fireEvent.click(screen.getByRole("button", { name: "Retry call recording" }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading recording");
    await screen.findByLabelText("Call recording");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("AuthenticatedCallAudio playback handle", () => {
  it("seekTo before load triggers the authenticated load and positions (no autoplay); a loaded seek plays; timeupdate reports seconds", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    fetch.mockResolvedValue({ ok: true, status: 200, blob: vi.fn().mockResolvedValue(blob) });
    const play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const onTimeUpdate = vi.fn();
    const ref = React.createRef();

    render(<AuthenticatedCallAudio ref={ref} recordingId="RE123" onTimeUpdate={onTimeUpdate} />);
    expect(fetch).not.toHaveBeenCalled();

    act(() => ref.current.seekTo(12.5));
    expect(screen.getByRole("status")).toHaveTextContent("Loading recording");

    const player = await screen.findByLabelText("Call recording");
    await waitFor(() => expect(player.currentTime).toBe(12.5));
    // The deferred seek runs after the fetch, outside the click's user
    // activation — it must not claim autoplay there.
    expect(play).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(12.5);

    act(() => ref.current.seekTo(3));
    expect(player.currentTime).toBe(3);
    expect(play).toHaveBeenCalledTimes(1);

    player.currentTime = 7;
    fireEvent.timeUpdate(player);
    expect(onTimeUpdate).toHaveBeenCalledWith(7);

    act(() => ref.current.seekTo("nope"));
    expect(player.currentTime).toBe(7);
    play.mockRestore();
  });
});

describe("AuthenticatedCallAudio one-tap listening (playOnLoad)", () => {
  it("asks the same mounted element to play inside the tap, plays it once loaded, and takes the caller's label and style", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    let resolveFetch;
    fetch.mockImplementation(() => new Promise((resolve) => {
      resolveFetch = () => resolve({ ok: true, status: 200, blob: vi.fn().mockResolvedValue(blob) });
    }));
    const play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    const { container } = render(
      <AuthenticatedCallAudio recordingId="RE123" aria-label="Voicemail" loadLabel="Listen" playOnLoad buttonStyle={{ fontSize: 14 }} />,
    );
    // Mounted from the start, hidden and with no source: nothing is downloaded before the tap.
    const audio = container.querySelector("audio");
    expect(audio).not.toBeVisible();
    expect(audio.getAttribute("src")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Listen" });
    expect(button).toHaveStyle({ fontSize: "14px" });
    fireEvent.click(button);
    // Inside the tap, before the recording arrives, that element was asked to play (iOS WebKit's rule).
    expect(play).toHaveBeenCalledTimes(1);
    expect(play.mock.instances[0]).toBe(audio);
    expect(screen.getByRole("status")).toHaveTextContent("Loading recording");

    resolveFetch();
    await waitFor(() => expect(audio.getAttribute("src")).toBe("blob:call-recording"));
    // The same element, never remounted, now shown and played.
    expect(container.querySelector("audio")).toBe(audio);
    expect(audio).toBeVisible();
    await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(play.mock.instances[1]).toBe(audio);
    play.mockRestore();
  });

  it("without playOnLoad mounts no audio before the load and never plays on its own", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    fetch.mockResolvedValue({ ok: true, status: 200, blob: vi.fn().mockResolvedValue(blob) });
    const play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    const { container } = render(<AuthenticatedCallAudio recordingId="RE123" />);
    expect(container.querySelector("audio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load call recording" }));
    expect(await screen.findByLabelText("Call recording")).toBeVisible();
    expect(play).not.toHaveBeenCalled();
    play.mockRestore();
  });

  it("pauses playback and cancels pending playOnLoad autoplay when active becomes false", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    const blob = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    let resolveFetch;
    fetch.mockImplementation(() => new Promise((resolve) => {
      resolveFetch = () => resolve({ ok: true, status: 200, blob: vi.fn().mockResolvedValue(blob) });
    }));
    const play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pause = vi.spyOn(window.HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { container, rerender } = render(
      <AuthenticatedCallAudio active={true} recordingId="RE123" loadLabel="Listen" playOnLoad />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    expect(play).toHaveBeenCalledTimes(1);

    rerender(<AuthenticatedCallAudio active={false} recordingId="RE123" loadLabel="Listen" playOnLoad />);
    expect(pause).toHaveBeenCalledTimes(1);

    resolveFetch();
    await waitFor(() => expect(container.querySelector("audio")?.getAttribute("src")).toBe("blob:call-recording"));
    expect(play).toHaveBeenCalledTimes(1);

    rerender(<AuthenticatedCallAudio active={true} recordingId="RE123" loadLabel="Listen" playOnLoad />);
    expect(play).toHaveBeenCalledTimes(1);

    play.mockRestore();
    pause.mockRestore();
  });
});
