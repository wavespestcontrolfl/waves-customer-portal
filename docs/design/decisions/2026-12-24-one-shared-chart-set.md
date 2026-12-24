# 2026-12-24: One shared set of rounded charts

**Decision:** Agents, the Dashboard's cards and the report charts draw from one set: `Exhibit`, `BarRows` and `ChartSlides` in `components/dashboard/exhibits.jsx`, `RoundedColumns.jsx`, and `SliderCard.jsx` for a card with tabs. The Agents copy (`agents/charts.jsx`) and the reports' own columns are gone. The remaining admin charts move to this set.

**Context:** The owner picked the rounded look on the Agents screens. Three lanes then built it on the same day, each with its own code, so blues, corners and motion had already drifted. The owner asked for one set that animates.

**Reasoning:**
- Colors are `--waves-bar`, its soft shade and its track, sampled from the owner's picture. Agents had moved to a brighter blue. Where some calls failed, columns are the soft shade with a red foot, as in the picture.
- Marks start one after another and finish within 700ms. A chart swiped back to draws again; scrolling the page past it does not. Numbers never wait, and reduced motion shows the finished chart.
- Tapping a column puts its figures in the headline, because phones have no hover. Runs over 14 columns are too thin to tap.
- A row can open what it names. More than ten rows start as eight and Load.
- `ChartSlides` sits side by side on a computer. A set too long for that takes `scroll` and stays one row.

**Revisit if:** a chart needs a mark this set does not have. Add it here, never in a page.
