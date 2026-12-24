// admin-ui-standard: v1
/**
 * <NamedSearchesTable> — the eight-search scoreboard on the SEO page's
 * Geo-Grid view: the four priority cities × pest and lawn, with the map-pack
 * position in the latest scan and the change since last month.
 *
 * Pure presentational over the /admin/seo/geo-grid/named-searches response.
 * It reads stored scans only; nothing here starts a scan.
 */
import { Card as UiCard, Table, TBody, TD, TH, THead, TR } from "../ui";

// Text classes that hold their contrast in both themes.
const UP = "text-green-700";
const DOWN = "text-alert-fg";
const FLAT = "text-ink-secondary";

function shortDate(ymd) {
  const [, m, d] = String(ymd || "").split("-");
  return m && d ? `${Number(m)}/${Number(d)}` : "";
}

// What changed between the baseline scan and the latest one, in words the
// table can show without a legend. Positive positionChange = moved up.
export function describeChange(search) {
  const { current, baseline, positionChange } = search;
  if (!current) return { text: "—", tone: FLAT };
  if (!baseline) return { text: "No scan a month back yet", tone: FLAT };
  const since = `since ${shortDate(baseline.scanDate)}`;
  if (current.position == null && baseline.position == null)
    return { text: `Still not in the pack ${since}`, tone: FLAT };
  if (baseline.position == null)
    return { text: `New in the pack ${since}`, tone: UP };
  if (current.position == null)
    return { text: `Dropped out of the pack ${since}`, tone: DOWN };
  if (!positionChange)
    return { text: `No change ${since} (was ${baseline.position})`, tone: FLAT };
  const places = Math.abs(positionChange);
  return positionChange > 0
    ? { text: `Up ${places} ${since} (was ${baseline.position})`, tone: UP }
    : { text: `Down ${places} ${since} (was ${baseline.position})`, tone: DOWN };
}

function positionText(search) {
  const { current } = search;
  if (!current) return "—";
  if (current.position == null) return "Not in the pack";
  return String(current.position);
}

// Each row carries its own scan date: a manual scan covers one office and
// keyword, so the eight rows can be different ages. A keyword that has left
// the scan list keeps its old numbers but says they will not update.
export function scannedText(search) {
  const { current, tracked, keyword } = search;
  const untracked = `add "${keyword}" under Keywords`;
  if (!current) return tracked ? "Not scanned yet" : `Not tracked: ${untracked}`;
  const date = shortDate(current.scanDate);
  return tracked ? date : `${date}, no longer tracked: ${untracked}`;
}

export default function NamedSearchesTable({ data }) {
  const searches = data?.searches || [];
  if (!searches.length) return null;
  // The server names what the Sunday scan is missing (empty = it runs). The screen says only that it is off.
  const scanOff = (data?.weeklyScanBlockedBy || []).length > 0;
  return (
    <UiCard className="p-6 [margin-bottom:16px]">
      <div className="text-ui-body font-medium text-zinc-900 [margin-bottom:12px]">
        Eight searches we watch
      </div>
      {scanOff && (
        <div className="text-ui-body text-ink-secondary [margin-bottom:12px]">
          The weekly scan is switched off, so these numbers will not update.
        </div>
      )}
      <div className="overflow-x-auto">
        {/* One record per search on a phone: five columns do not fit 390px. */}
        <Table layout="records" className="[width:100%] [border-collapse:collapse]">
          <THead>
            <TR>
              <TH>Search</TH>
              <TH className="text-right u-nums">Avg position</TH>
              <TH className="text-right u-nums">In top 3</TH>
              <TH>Change since last month</TH>
              <TH>Scanned</TH>
            </TR>
          </THead>
          <TBody>
            {searches.map((s) => {
              const change = describeChange(s);
              return (
                <TR key={`${s.officeId}-${s.keyword}`} data-named-search>
                  <TD className="font-medium">{s.label}</TD>
                  <TD
                    data-label="Avg position"
                    className={
                      s.current?.position != null
                        ? "text-right u-nums whitespace-nowrap"
                        : "text-right text-ink-secondary whitespace-nowrap"
                    }
                  >
                    {positionText(s)}
                  </TD>
                  <TD data-label="In top 3" className="text-right u-nums whitespace-nowrap">
                    {s.current
                      ? `${s.current.top3Pct}% of ${s.current.pins} points`
                      : "—"}
                  </TD>
                  <TD data-label="Change" className={change.tone}>{change.text}</TD>
                  <TD data-label="Scanned" className={s.tracked && s.current ? "u-nums" : "text-ink-secondary"}>
                    {scannedText(s)}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </div>
    </UiCard>
  );
}
