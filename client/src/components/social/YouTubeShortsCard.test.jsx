// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import YouTubeShortsCard from "./YouTubeShortsCard";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("YouTubeShortsCard", () => {
  it("does not fetch on mount and loads on button click", async () => {
    fetch.mockResolvedValueOnce(
      jsonResponse({
        configured: false,
        uploadGateLive: false,
        stats: null,
        statsError: null,
        eligibleClips: [],
      }),
    );

    render(<YouTubeShortsCard />);
    expect(fetch).not.toHaveBeenCalled();

    const loadBtn = screen.getByRole("button", { name: "Load YouTube Shorts & Stats" });
    fireEvent.click(loadBtn);

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/api/admin/social-media/youtube/overview",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer synthetic-admin-token",
          }),
        }),
      );
    });

    expect(await screen.findByText("Missing YOUTUBE_REFRESH_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("Upload Gate: Off (dark)")).toBeInTheDocument();
  });

  it("renders disconnected status and eligible clips with disabled upload button when gate is off", async () => {
    fetch.mockResolvedValueOnce(
      jsonResponse({
        configured: false,
        uploadGateLive: false,
        stats: null,
        statsError: null,
        eligibleClips: [
          {
            id: "clip-1",
            tagCode: "fire_ant_mound",
            tagLabel: "Fire Ant Mound Treatment",
            serviceType: "pest_control",
            locationArea: "Front Yard",
            mediaDurationSeconds: 22,
            youtubeOkAt: "2026-11-28T16:00:00Z",
          },
        ],
      }),
    );

    render(<YouTubeShortsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Load YouTube Shorts & Stats" }));

    expect(await screen.findByText("Fire Ant Mound Treatment")).toBeInTheDocument();
    expect(screen.getByText("Missing YOUTUBE_REFRESH_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("Upload Gate: Off (dark)")).toBeInTheDocument();
    expect(screen.getByText("GATE_YOUTUBE_AUTO_POST is off")).toBeInTheDocument();

    const uploadBtn = screen.getByRole("button", { name: "Upload Short" });
    expect(uploadBtn).toBeDisabled();
  });

  it("renders connected 28-day channel stats and recentVideos table", async () => {
    fetch.mockResolvedValueOnce(
      jsonResponse({
        configured: true,
        uploadGateLive: false,
        stats: {
          configured: true,
          days: 28,
          totals: {
            views: 1540,
            estimatedMinutesWatched: 612.5,
            averageViewDuration: 24.3,
            subscribersGained: 14,
          },
          recentVideos: [
            {
              videoId: "yt-v1",
              title: "Perimeter Barrier Check — Waves Pest Control",
              publishedAt: "2026-11-20T15:00:00Z",
              url: "https://www.youtube.com/watch?v=yt-v1",
              views: 830,
              likes: 41,
              comments: 5,
            },
          ],
        },
        statsError: null,
        eligibleClips: [],
      }),
    );

    render(<YouTubeShortsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Load YouTube Shorts & Stats" }));

    expect(await screen.findByText("OAuth configured")).toBeInTheDocument();
    expect(screen.getByText("1540")).toBeInTheDocument();
    expect(screen.getByText("612.5")).toBeInTheDocument();
    expect(screen.getByText("24.3")).toBeInTheDocument();
    expect(screen.getByText("14")).toBeInTheDocument();
    expect(screen.getByText("Perimeter Barrier Check — Waves Pest Control")).toBeInTheDocument();
    expect(screen.getByText("830")).toBeInTheDocument();
  });

  it("uploads an eligible clip when uploadGateLive is true", async () => {
    fetch
      .mockResolvedValueOnce(
        jsonResponse({
          configured: true,
          uploadGateLive: true,
          stats: null,
          statsError: "Analytics temporarily rate limited",
          eligibleClips: [
            {
              id: "clip-live-1",
              tagLabel: "Wasp Nest Removal",
              serviceType: "pest_control",
              locationArea: "Lanai",
              mediaDurationSeconds: 15,
              youtubeOkAt: "2026-11-28T16:00:00Z",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          uploaded: true,
          videoId: "yt-short-777",
          url: "https://www.youtube.com/watch?v=yt-short-777",
        }),
      );

    render(<YouTubeShortsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Load YouTube Shorts & Stats" }));

    expect(await screen.findByText("Upload Gate: Live")).toBeInTheDocument();
    expect(screen.getByText(/Analytics temporarily rate limited/)).toBeInTheDocument();

    const titleInput = screen.getByLabelText("Short Title");
    const descInput = screen.getByLabelText("Description");
    const tagsInput = screen.getByLabelText("Tags (comma-separated)");
    const privacySelect = screen.getByLabelText("Privacy");

    fireEvent.change(titleInput, { target: { value: "Wasp Nest Removal — Waves Pest Control" } });
    fireEvent.change(descInput, { target: { value: "Safe lanai nest removal clip." } });
    fireEvent.change(tagsInput, { target: { value: "wasp control, Sarasota, Waves Pest Control" } });
    fireEvent.change(privacySelect, { target: { value: "public" } });

    const uploadBtn = screen.getByRole("button", { name: "Upload Short" });
    expect(uploadBtn).toBeEnabled();
    fireEvent.click(uploadBtn);

    await waitFor(() => {
      const postCall = fetch.mock.calls.find(
        ([url, opts]) =>
          url === "/api/admin/social-media/youtube/upload/clip-live-1" && opts?.method === "POST",
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(postCall[1].body)).toEqual({
        title: "Wasp Nest Removal — Waves Pest Control",
        description: "Safe lanai nest removal clip.",
        tags: ["wasp control", "Sarasota", "Waves Pest Control"],
        privacyStatus: "public",
      });
    });

    expect(await screen.findByText(/Uploaded Short \(yt-short-777\)/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Short Title")).not.toBeInTheDocument();
  });

  it("generates sentence-cased default titles for catalog labels like Moisture Issue and No Major Activity", async () => {
    fetch.mockResolvedValueOnce(
      jsonResponse({
        configured: true,
        uploadGateLive: true,
        stats: null,
        statsError: null,
        eligibleClips: [
          { id: "clip-cat-1", tagLabel: "Moisture Issue", serviceType: "pest", locationArea: "Front Yard", youtubeOkAt: "2026-11-28T16:00:00Z" },
          { id: "clip-cat-2", tagLabel: "No Major Activity", serviceType: "lawn", locationArea: "Garage Side", youtubeOkAt: "2026-11-28T16:00:00Z" },
        ],
      }),
    );

    render(<YouTubeShortsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Load YouTube Shorts & Stats" }));

    const titleInputs = await screen.findAllByLabelText("Short Title");
    expect(titleInputs[0]).toHaveValue("Moisture issue (front yard) — Waves Pest Control");
    expect(titleInputs[1]).toHaveValue("No major activity (garage side) — Waves Pest Control");
  });
});
