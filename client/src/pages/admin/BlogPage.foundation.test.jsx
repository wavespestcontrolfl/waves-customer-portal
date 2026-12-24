// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ContentCalendar", () => ({
  default: () => <div>Calendar workspace</div>,
}));
vi.mock("./AutonomousContentReviewPage", () => ({
  default: () => <div>Autopilot workspace</div>,
}));

import BlogPage from "./BlogPage";

const post = {
  id: "post-17",
  title: "Synthetic termite guide",
  content: "Synthetic article content",
  meta_description:
    "Synthetic description long enough to exercise the existing blog editor fields without changing their behavior.",
  keyword: "synthetic termites",
  tag: "Termites",
  city: "Sarasota",
  status: "draft",
  author_slug: "author-1",
  reviewer_slug: "",
  technically_reviewed_at: null,
  fact_checked_at: null,
  category: "termite",
  post_type: "diagnostic",
  service_areas_tag: ["Sarasota"],
  related_services: [],
  target_sites: ["wavespestcontrol.com"],
  hero_image_alt: "Synthetic termite evidence",
  featured_image_url: "https://example.invalid/blog.jpg",
  word_count: 3,
  seo_score: 72,
};

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function LocationSearch() {
  return <output data-testid="location-search">{useLocation().search}</output>;
}

function fixture(url, options = {}) {
  const parsed = new URL(String(url), "http://localhost");
  if (parsed.pathname === "/api/admin/content/blog")
    return { posts: [post], counts: {} };
  if (parsed.pathname === "/api/admin/content/blog/audit")
    return {
      audit: {
        total: 10,
        published: 4,
        drafts: 1,
        queued: 2,
        ideas: 3,
        recommendations: [
          {
            priority: "critical",
            title: "Synthetic content gap",
            action: "Review the synthetic fixture before publishing.",
          },
        ],
        topicDistribution: {
          counts: { Termites: 4, Mosquitoes: 6 },
          gaps: ["Synthetic rodent guide"],
        },
        cityDistribution: {
          counts: { Sarasota: 6, Bradenton: 4 },
          overrepresented: [{ city: "Sarasota" }],
        },
        duplicates: [],
        topPerformers: [{ score: 91, title: "Synthetic top performer" }],
      },
    };
  if (parsed.pathname === "/api/admin/content/authors")
    return {
      authors: [
        { slug: "author-1", name: "Synthetic author", fdacs_license: null },
      ],
    };
  if (parsed.pathname === "/api/public/service-areas")
    return { serviceAreas: [{ slug: "sarasota", city: "Sarasota" }] };
  if (
    parsed.pathname === "/api/admin/content/blog/post-17" &&
    options.method === "PUT"
  )
    return { post: { ...post, ...JSON.parse(options.body) } };
  if (parsed.pathname === "/api/admin/content/blog/post-17") return { post };
  return {};
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, options = {}) => jsonResponse(fixture(url, options))),
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("Blog workspace foundation", () => {
  it("resolves legacy status links and keeps unrelated URL state", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=drafts&keep=yes"]}>
        <BlogPage />
        <LocationSearch />
      </MemoryRouter>,
    );

    await screen.findByText("Synthetic termite guide");
    expect(
      fetch.mock.calls.some(([url]) =>
        String(url).includes("/admin/content/blog?status=draft"),
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Published" }));
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(([url]) =>
          String(url).includes("/admin/content/blog?status=published"),
        ),
      ).toBe(true),
    );
    expect(screen.getByTestId("location-search")).toHaveTextContent("keep=yes");
    expect(screen.getByTestId("location-search")).toHaveTextContent(
      "tab=posts",
    );
    expect(screen.getByTestId("location-search")).toHaveTextContent(
      "status=published",
    );
  });

  it("coming back from a post keeps the search that found it", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?status=draft"]}>
        <BlogPage />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search posts" }), { target: { value: "termite" } });
    fireEvent.click(await screen.findByText("Synthetic termite guide"));
    await screen.findByDisplayValue("Synthetic termite guide");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByRole("searchbox", { name: "Search posts" })).toHaveValue("termite");
    const lists = fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/admin/content/blog?"));
    expect(lists.at(-1)).toContain("search=termite");
  });

  it("opens Drafts for links to the retired Queued and Ideas lists", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=ideas"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    await screen.findByText("Synthetic termite guide");
    expect(
      fetch.mock.calls.some(([url]) =>
        String(url).includes("/admin/content/blog?status=draft"),
      ),
    ).toBe(true);
    expect(
      screen.queryByRole("button", { name: /^(queued|ideas)/i }),
    ).not.toBeInTheDocument();
    cleanup();

    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=posts&status=queued"]}>
        <BlogPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(
        fetch.mock.calls.filter(([url]) =>
          String(url).includes("/admin/content/blog?status=draft"),
        ).length,
      ).toBeGreaterThan(1),
    );
  });

  it("sends an old Calendar link to the same calendar on Social", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=calendar"]}>
        <Routes>
          <Route path="/admin/blog" element={<BlogPage />} />
          <Route path="/admin/social-media" element={<LocationSearch />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("?tab=calendar")).toBeInTheDocument();
  });

  it("offers no manual create: an old Generate link opens Posts", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=generate&keep=yes"]}>
        <BlogPage />
        <LocationSearch />
      </MemoryRouter>,
    );

    await screen.findByText("Synthetic termite guide");
    const nav = screen.getByRole("navigation", { name: "Blog section" });
    expect(
      within(nav).queryByRole("button", { name: /generate/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /create blog/i }),
    ).not.toBeInTheDocument();
    expect(
      fetch.mock.calls.some(([url]) =>
        /\/admin\/content\/(generate|weather|blog\/ideas)/.test(String(url)),
      ),
    ).toBe(false);
    expect(screen.getByTestId("location-search")).toHaveTextContent("keep=yes");
  });

  it("an empty post offers no AI body generation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options = {}) => {
        const parsed = new URL(String(url), "http://localhost");
        if (parsed.pathname === "/api/admin/content/blog/post-17")
          return jsonResponse({
            post: { ...post, status: "idea", content: null, word_count: 0 },
          });
        return jsonResponse(fixture(url, options));
      }),
    );
    render(
      <MemoryRouter initialEntries={["/admin/blog?post=post-17"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    await screen.findByText(/No content yet/);
    expect(
      screen.queryByRole("button", { name: /^(generate content|regenerate)$/i }),
    ).not.toBeInTheDocument();
  });

  it("renders the editor fields and preserves the save payload", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?status=draft"]}>
        <BlogPage />
        <LocationSearch />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("Synthetic termite guide"));
    const title = await screen.findByDisplayValue("Synthetic termite guide");
    expect(screen.getByTestId("location-search")).toHaveTextContent(
      "post=post-17",
    );
    fireEvent.change(title, { target: { value: "Edited synthetic guide" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const request = fetch.mock.calls.find(
        ([url, options]) =>
          String(url).endsWith("/admin/content/blog/post-17") &&
          options?.method === "PUT",
      );
      expect(request).toBeTruthy();
      expect(JSON.parse(request[1].body)).toEqual({
        title: "Edited synthetic guide",
        content: post.content,
        meta_description: post.meta_description,
        keyword: post.keyword,
        tag: post.tag,
        status: post.status,
        author_slug: post.author_slug,
        reviewer_slug: null,
        technically_reviewed_at: null,
        fact_checked_at: null,
        category: post.category,
        post_type: post.post_type,
        service_areas_tag: post.service_areas_tag,
        related_services: post.related_services,
        target_sites: ["wavespestcontrol.com"],
        hero_image_alt: post.hero_image_alt,
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("location-search")).not.toHaveTextContent(
        "post=post-17",
      ),
    );

    expect(
      within(
        screen.getByRole("navigation", { name: "Blog section" }),
      ).getByRole("button", { name: "Posts" }),
    ).toBeInTheDocument();
  });

  it("preserves the existing audit scorecard and distribution charts", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=audit"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Content health")).toBeVisible();
    expect(screen.getByText("Topics")).toBeVisible();
    expect(screen.getByText("Cities")).toBeVisible();
    expect(screen.getByText("Synthetic top performer")).toBeVisible();
    expect(screen.getByText("Synthetic content gap")).toBeVisible();
    expect(screen.getByText(/Synthetic rodent guide/)).toBeVisible();
  });

  it("does not apply Blog token overrides to lazy embedded workspaces", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/blog?tab=autopilot"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Autopilot workspace")).toBeVisible();
    expect(screen.queryByRole("navigation", { name: "Post status" })).not.toBeInTheDocument();
  });

  it("opens bookmarked posts directly and keeps list parameters on close", async () => {
    render(
      <MemoryRouter
        initialEntries={[
          "/admin/blog?tab=posts&status=draft&post=post-17&keep=yes",
        ]}
      >
        <BlogPage />
        <LocationSearch />
      </MemoryRouter>,
    );

    expect(
      await screen.findByDisplayValue("Synthetic termite guide"),
    ).toBeVisible();
    expect(
      fetch.mock.calls.some(([url]) =>
        String(url).endsWith("/admin/content/blog/post-17"),
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Back$/ }));
    await screen.findByText("Synthetic termite guide");
    expect(screen.getByTestId("location-search")).toHaveTextContent("keep=yes");
    expect(screen.getByTestId("location-search")).toHaveTextContent(
      "status=draft",
    );
    expect(screen.getByTestId("location-search")).not.toHaveTextContent(
      "post=post-17",
    );
  });

  it("recovers a bookmarked post after a failed read", async () => {
    let reads = 0;
    fetch.mockImplementation(async (url, options = {}) => {
      const parsed = new URL(String(url), "http://localhost");
      if (
        parsed.pathname === "/api/admin/content/blog/post-17" &&
        !options.method
      ) {
        reads += 1;
        if (reads === 1)
          return jsonResponse({ error: "Synthetic read failed" }, 503);
      }
      return jsonResponse(fixture(url, options));
    });

    render(
      <MemoryRouter initialEntries={["/admin/blog?post=post-17"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Synthetic read failed",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByDisplayValue("Synthetic termite guide"),
    ).toBeVisible();
    expect(reads).toBe(2);
  });

  it("uses MobileListFilters beside search on phones while preserving queues, query and published sort", async () => {
    vi.stubGlobal("innerWidth", 390);
    render(
      <MemoryRouter initialEntries={["/admin/blog"]}>
        <BlogPage />
      </MemoryRouter>,
    );

    const search = await screen.findByRole("searchbox", { name: "Search posts" });
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(search.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^Published/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Drafts/ })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "termite" } });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByRole("combobox", { name: "Topic" }), { target: { value: "Termites" } });
    fireEvent.change(screen.getByRole("combobox", { name: "City" }), { target: { value: "Sarasota" } });
    expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("2");

    await waitFor(() => {
      const urls = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/admin/content/blog?"));
      const last = urls.at(-1);
      expect(last).toContain("status=published");
      expect(last).toContain("tag=Termites");
      expect(last).toContain("city=Sarasota");
      expect(last).toContain("search=termite");
      expect(last).toContain("sort=publish_date&order=desc");
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(search).toHaveValue("termite");
    expect(screen.getByRole("combobox", { name: "Topic" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "City" })).toHaveValue("");
    await waitFor(() => {
      const urls = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/admin/content/blog?"));
      const last = urls.at(-1);
      expect(last).toContain("status=published");
      expect(last).toContain("search=termite");
      expect(last).toContain("sort=publish_date&order=desc");
      expect(last).not.toContain("tag=");
      expect(last).not.toContain("city=");
    });

    fireEvent.click(screen.getByRole("button", { name: /^Drafts/ }));
    await waitFor(() => {
      const urls = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/admin/content/blog?"));
      expect(urls.at(-1)).toContain("status=draft");
    });
  });
});
