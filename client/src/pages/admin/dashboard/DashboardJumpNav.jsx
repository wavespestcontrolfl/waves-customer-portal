// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { LayoutDashboard } from "lucide-react";
import AdminCommandHeader from "../../../components/admin/AdminCommandHeader";
import { Button, Card, CardBody, Field, Input } from "../../../components/ui";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";

// Every window ends today; the server resolves each id (periodStartDate in admin-dashboard.js).
const PERIODS = [
  { id: "wtd", label: "This week" },
  { id: "mtd", label: "This month" },
  { id: "qtd", label: "This quarter" },
  { id: "ytd", label: "This year" },
  { id: "today", label: "1 day" }, // "Today" is already a section tab right above
  { id: "last_7", label: "7 days" },
  { id: "last_30", label: "30 days" },
  { id: "last_90", label: "90 days" },
];

// A clicked tab keeps its highlight while its smooth scroll runs; the hold
// ends once scrolling has been quiet this long.
const JUMP_SETTLE_MS = 200;

// The nearest scrolling ancestor: the admin shell's main pane (overflow-y
// auto) on desktop, else the document.
function scrollParent(el) {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return document.scrollingElement || document.documentElement;
}

// Scroll mode's active section, from live geometry: the last section whose
// top has passed a line a quarter of the way down the area under the sticky
// nav (measured, since the nav's height changes with the breakpoint). A
// jumped-to heading lands at its scroll margin just under the nav, above that
// line. At the very end of the page the last section wins: a short one can
// never reach the line.
function activeSectionId(els, navBottom, atEnd) {
  if (atEnd) return els[els.length - 1].id;
  const line = navBottom + (window.innerHeight - navBottom) / 4;
  let id = els[0].id;
  for (const el of els) {
    if (el.getBoundingClientRect().top <= line) id = el.id;
  }
  return id;
}

// One swipe row of periods. Custom asks for a start date and runs through today.
function PeriodRow({ period, customRange, onSelectPeriod, onApplyCustomRange }) {
  const [draftFrom, setDraftFrom] = useState(null); // null = the date box is closed
  const today = etDateString();
  return (
    <div className="relative">
      <div role="group" aria-label="Period" className="u-scroll-strip flex gap-2">
        {PERIODS.map((p) => (
          <Button
            key={p.id}
            aria-pressed={period === p.id}
            className="shrink-0"
            onClick={() => { onSelectPeriod(p.id); setDraftFrom(null); }}
          >
            {p.label}
          </Button>
        ))}
        <Button
          aria-pressed={period === "custom"}
          className="shrink-0"
          onClick={() => setDraftFrom(draftFrom === null ? customRange?.from || "" : null)}
        >
          {period === "custom" && customRange
            ? `Since ${formatETDateOnly(customRange.from, { month: "short", day: "numeric", year: "numeric" })}`
            : "Custom"}
        </Button>
      </div>
      {draftFrom !== null && (
        <Card className="absolute right-0 top-full z-30 mt-1 w-[min(320px,100%)]">
          <CardBody className="space-y-3">
            <Field label="Since">
              <Input type="date" max={today} value={draftFrom} onChange={(e) => setDraftFrom(e.target.value)} />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="ghost" className="w-full" onClick={() => setDraftFrom(null)}>Cancel</Button>
              <Button
                className="w-full"
                disabled={!draftFrom || draftFrom > today}
                onClick={() => { onApplyCustomRange(draftFrom); setDraftFrom(null); }}
              >
                Apply
              </Button>
            </div>
          </CardBody>
        </Card>
      )}
    </div>
  );
}

// Sticky section tabs + the period selector that drives the period-scoped
// panels (Core-KPI tiles + Marketing Attribution). Two modes:
//   - scroll mode (default): sections are anchors on the same page; the active
//     tab tracks scroll position (activeSectionId above).
//   - controlled mode (activeSection + onSelectSection passed — the mobile
//     scorecard): the pills are real tabs; the parent owns which single
//     section renders, so scroll tracking is skipped entirely.
export default function DashboardJumpNav({
  sections,
  activeSection,
  onSelectSection,
  ...periodProps
}) {
  const controlled = typeof onSelectSection === "function";
  const [active, setActive] = useState(sections[0]?.id || null);
  const navRef = useRef(null);
  // Set while scroll mode is tracking: hold(id) keeps a clicked section lit
  // while its smooth scroll passes other sections.
  const tracker = useRef(null);
  const current = controlled ? activeSection : active;

  useEffect(() => {
    // Controlled mode renders one section at a time — nothing to track.
    const nav = navRef.current;
    if (controlled || !nav) return undefined;
    const scroller = scrollParent(nav);
    const scrollEvents = scroller === document.documentElement || scroller === document.body ? window : scroller;
    let frame = null;
    let holdId = null;
    let holdTimer = null;
    const sync = () => {
      frame = null;
      const els = sections.map((s) => document.getElementById(s.id)).filter(Boolean);
      const navRect = nav.getBoundingClientRect();
      // Nothing laid out yet (or no layout at all, as in jsdom): no geometry
      // to read, so keep the current highlight.
      if (holdId || !els.length || !navRect.height) return;
      const atEnd = scroller.scrollHeight > scroller.clientHeight
        && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      setActive(activeSectionId(els, navRect.bottom, atEnd));
    };
    // The click's scroll went quiet. The clicked section stays lit while its
    // heading is on screen under the nav, even when it is too short to reach
    // the line; if the user scrolled it away mid-flight, follow them instead.
    const release = () => {
      const target = holdId && document.getElementById(holdId);
      holdId = null;
      if (!target) return;
      const { top } = target.getBoundingClientRect();
      if (top < nav.getBoundingClientRect().bottom - 1 || top >= window.innerHeight) sync();
    };
    const settle = () => {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(release, JUMP_SETTLE_MS);
    };
    const onScroll = () => {
      if (holdId) {
        settle();
        return;
      }
      if (frame == null) frame = requestAnimationFrame(sync);
    };
    tracker.current = {
      hold(id) {
        holdId = id;
        settle();
      },
    };
    scrollEvents.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    frame = requestAnimationFrame(sync);
    return () => {
      scrollEvents.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame != null) cancelAnimationFrame(frame);
      clearTimeout(holdTimer);
      tracker.current = null;
    };
  }, [sections, controlled]);

  const jumpTo = (id) => {
    if (controlled) {
      onSelectSection(id);
      return;
    }
    setActive(id);
    const el = document.getElementById(id);
    if (el && typeof el.scrollIntoView === "function") {
      tracker.current?.hold(id);
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  // The negative offset lets the title row scroll away: only the tabs and the periods stay in view.
  return (
    <div ref={navRef} data-qa="dashboard-jump-nav" className="z-20 mb-4 md:sticky md:-top-20 md:bg-surface-page md:pb-2">
      <AdminCommandHeader
        title="Dashboard"
        icon={LayoutDashboard}
        sections={sections.map((section) => ({ key: section.id, label: section.label }))}
        activeKey={current}
        onSectionChange={jumpTo}
        ariaLabel="Dashboard sections"
        navGridClassName="grid-cols-5"
        variant="workspace" hideSectionPicker
        sticky={false}
        className="!mb-2 md:!pb-0"
      />
      <PeriodRow {...periodProps} />
    </div>
  );
}
