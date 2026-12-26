// admin-ui-standard: v1
// How to do a thing (Guides), what to say to a customer (Scripts) and what to have ready for a visit (Checklists), under the SOPs of
// their view (owner 2026-12-24).
import React, { useMemo, useState } from "react";
import useAnswer from "../../hooks/useAnswer";
import GuideBody, { guideSheets } from "./GuideSheet";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";

// Under "Scripts" the name is what the customer says or asks about, not that they do.
const shortName = (title) => title.replace(/^(?:When Customer (?:Says:|Asks About)|Upselling) /, "").replace(/^"(.*)"$/, "$1");
const Item = ({ item, required, note }) => {
  const small = [required === false && "Optional", note].filter(Boolean).join(". ");
  return <>{item}{small && <span className="block text-14 text-ink-secondary">{small}</span>}</>;
};

const scriptSheet = (row) => ({
  id: row.id, group: "Scripts", line: row.service_line, name: shortName(row.title),
  parts: [["Say", (row.script || "").split(/\n+/)], ["Tone", [row.tone_notes]]],
});
const checklistSheet = (row) => ({
  id: row.id, group: "Checklists", line: row.service_line, name: row.service_type,
  parts: [...row.checklist_items.map(({ category, items }) => [category, items.map((item) => <Item key={item.item} {...item} />)]), ["Notes", [row.notes]]],
});

/** Every guide, script and checklist, in the order they came. A kind that did not load does not take the others with it. */
export function useFieldSheets() {
  const guides = useAnswer("/tech/knowledge/reference?section=articles");
  const scripts = useAnswer("/admin/protocols/scripts");
  const checklists = useAnswer("/admin/protocols/equipment");
  const sheets = useMemo(() => [
    ...guideSheets(guides.data || {}),
    ...(scripts.data?.scripts || []).map(scriptSheet),
    ...(checklists.data?.checklists || []).map(checklistSheet),
  ], [guides.data, scripts.data, checklists.data]);
  const answers = [guides, scripts, checklists];
  const failed = answers.filter(({ error }) => error);
  return { sheets, loaded: answers.every(({ data }) => data), error: failed.length > 0, retry: () => failed.forEach((answer) => answer.retry()) };
}

/** The Guides, Scripts and Checklists cards of the sheets given. A row opens its pop-up. */
export default function FieldSheets({ sheets, className }) {
  const [open, setOpen] = useState(null);
  return <>
    {["Guides", "Scripts", "Checklists"].map((title) => {
      const rows = sheets.filter((sheet) => sheet.group === title);
      return rows.length > 0 && (
        <RowCard key={title} title={title} className={className}>
          {rows.map((sheet) => <OpenRow key={sheet.id} name={sheet.name} onOpen={() => setOpen(sheet)} />)}
        </RowCard>
      );
    })}
    {open && <InfoSheet title={open.name} onClose={() => setOpen(null)}>
      {open.guide ? <GuideBody {...open.guide} /> : open.parts.map(([title, lines]) => <SheetRows key={title} title={title} lines={lines} />)}
    </InfoSheet>}
  </>;
}
