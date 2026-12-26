import { describe, expect, it } from "vitest";
import { staffSlides, weekHours } from "./staff-slides";

const slide = (feed, name) => staffSlides({ value: feed }).find((s) => s.name === name);
const month = (n, paidHours, jobHours) => ({ start: `2026-${n}-01`, end: `2026-${n}-28`, paidHours, jobHours });

describe("the week's hours", () => {
  const day = (date, minutes, extra) => ({ technician_id: "t1", work_date: date, total_shift_minutes: minutes, ...extra });
  const week = { weekStart: "2026-12-21", today: "2026-12-23", weekDailies: [day("2026-12-21", 480, { overtime_minutes: 60, revenue_generated: "900" }), day("2026-12-23", 90)] };

  it("adds the days up to today, and a day off is zero", () => {
    const card = weekHours(week, false);
    expect(card.say).toBe("The team worked 9.5 hours this week, the most on Monday");
    expect(weekHours({ ...week, weekDailies: week.weekDailies.slice(0, 1) }, false).say).toBe("The team worked 8 hours this week"); // one day has no "most"
    expect(card.line.map((p) => [p.label, p.text])).toEqual([["Mon", "8"], ["Tue", "0"], ["Wed", "1.5"]]);
    expect(card).toMatchObject({ unfinished: true, note: "$900.00 revenue, 1 hour of overtime" });
  });

  it("gives a technician their own hours, no money and no overtime", () => {
    expect(weekHours(week, true)).toMatchObject({ say: "You worked 9.5 hours this week, the most on Monday", note: null });
  });
});

describe("the office's cards", () => {
  it("names who brings in the most an hour, only with enough hours", () => {
    const techs = [{ id: "a", name: "New Hire", hours: 4, revenue: 800 }, { id: "b", name: "Tech One", hours: 100, revenue: 12000 }, { id: "c", name: "Tech Two", hours: 100, revenue: 9000 }];
    expect(slide({ techs, buckets: [] }, "Revenue an hour")).toMatchObject({ say: "Tech One brings in the most an hour", rows: [{ value: "$200" }, { value: "$120" }, { value: "$90" }] });
    expect(slide({ techs: [techs[2]], buckets: [] }, "Revenue an hour").say).toBe("Each paid hour brings in $90");
    expect(slide({ techs: [], buckets: [] }, "Revenue an hour")).toEqual({ name: "Revenue an hour", say: "No jobs done yet" });
  });

  it("compares the share of paid time on jobs, and leaves out months nobody clocked", () => {
    const buckets = [month("07", 0, 0), month("08", 100, 62), month("09", 100, 71)];
    const card = slide({ techs: [], unit: "month", buckets }, "Time on jobs");
    expect(card.say).toBe("71% of paid time is on jobs, up from 62%");
    expect(card.line.map((p) => p.text)).toEqual(["62%", "71%"]);
    expect(slide({ techs: [], unit: "month", buckets: [month("07", 0, 0)] }, "Time on jobs").line).toBeUndefined();
  });
});
