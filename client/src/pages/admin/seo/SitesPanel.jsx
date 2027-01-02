// admin-ui-standard: v1
// Sites: the calls and leads each website brought in, and the ones no website did.
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui";
import { count } from "../../../lib/chartHeadlines";
import { CELL, SeoNothing, SeoPanel, SeoTiles, some } from "./SeoParts";

const WARN = "text-warn-fg";
const GOOD = "text-green-700";
const LANES = { pest: "Pest", lawn: "Lawn" };
const SITE = [["Calls", "calls"], ["Missed", "missedCalls", WARN], ["Form leads", "formLeads"], ["Call leads", "callLeads"], ["Leads", "leads"], ["Won", "won", GOOD]];
const LINE = [["Calls", "calls"], ["Missed", "missedCalls", WARN]];
const SOURCE = [["Leads", "leads"], ["Won", "won", GOOD]];

// A zero is a blank, and a row with nothing but zeros is left out.
const anyOf = (columns) => (row) => columns.some(([, key]) => row[key] > 0);

function Counts({ title, first, rows, columns, service }) {
  const shown = rows.filter(anyOf(columns));
  if (shown.length === 0) return null;
  return (
    <SeoPanel title={title}>
      <Table layout="records" aria-label={title}>
        <THead>
          <TR>
            <TH>{first}</TH>
            {service && <TH>Service</TH>}
            {columns.map(([label]) => <TH key={label} align="right">{label}</TH>)}
          </TR>
        </THead>
        <TBody>
          {shown.map((row) => (
            <TR key={row.name}>
              <TD className="font-medium">{row.name}</TD>
              {service && <TD data-label="Service">{LANES[row.lane] || row.lane}</TD>}
              {columns.map(([label, key, tone]) => (
                <TD key={label} data-label={label} align="right" className={`u-nums ${CELL} ${tone || ""}`}>{row[key] > 0 ? count(row[key]) : null}</TD>
              ))}
            </TR>
          ))}
        </TBody>
      </Table>
    </SeoPanel>
  );
}

export default function SitesPanel({ data }) {
  const { totals = {}, sites = [], nonSiteLines = [], otherSources = [], unattributed } = data;
  if (!totals.calls && !totals.leads) return <SeoNothing>No calls or leads in this period</SeoNothing>;
  const named = sites.map((site) => ({ ...site, name: site.kind === "hub" ? `${site.domain} (hub)` : site.domain }));
  const sources = unattributed ? [...otherSources, { ...unattributed, name: "No source" }] : otherSources;
  return (
    <>
      <SeoTiles tiles={[
        { label: "Calls", value: Number(totals.calls || 0), sub: some(totals.missedCalls, "missed", "missed"), subTone: WARN },
        { label: "Leads", value: Number(totals.leads || 0), sub: some(totals.won, "won", "won"), subTone: GOOD },
        { label: "Calls from sites", value: Number(totals.siteCalls || 0) },
        { label: "Leads from sites", value: Number(totals.siteLeads || 0) },
      ]} />
      <Counts title="Calls and leads by site" first="Site" rows={named} columns={SITE} service />
      <div className="grid items-start gap-3 empty:hidden sm:grid-cols-2">
        <Counts title="Other lines" first="Line" rows={nonSiteLines.map((line) => ({ ...line, name: line.label }))} columns={LINE} />
        <Counts title="Other lead sources" first="Source" rows={sources} columns={SOURCE} />
      </div>
    </>
  );
}
