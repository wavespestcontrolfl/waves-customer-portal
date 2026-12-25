// admin-ui-standard: v1
// What to say to a customer (Scripts) and what to have ready for a visit (Checklists), under the SOPs of their view (owner 2026-12-24).
import React, { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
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

const ask = (path, signal) => adminFetch(`/admin/protocols/${path}`, { signal }).then((res) => { if (!res.ok) throw new Error(); return res.json(); });

/** Every script and checklist, in the order they came. A failed load is asked again when the connection is back. */
export function useFieldSheets() {
  const [turn, setTurn] = useState(0);
  const [state, setState] = useState({ sheets: [] });
  const retry = useCallback(() => setTurn((n) => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([ask("scripts", controller.signal), ask("equipment", controller.signal)])
      .then(([{ scripts }, { checklists }]) => setState({ loaded: true, sheets: [...scripts.map(scriptSheet), ...checklists.map(checklistSheet)] }))
      .catch(() => { if (!controller.signal.aborted) setState({ sheets: [], error: true }); });
    return () => controller.abort();
  }, [turn]);
  useEffect(() => {
    if (!state.error) return undefined;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [state.error, retry]);
  return { ...state, retry };
}

/** The Scripts and Checklists cards of the sheets given. A row opens its pop-up. */
export default function FieldSheets({ sheets, className }) {
  const [open, setOpen] = useState(null);
  return <>
    {["Scripts", "Checklists"].map((title) => {
      const rows = sheets.filter((sheet) => sheet.group === title);
      return rows.length > 0 && (
        <RowCard key={title} title={title} className={className}>
          {rows.map((sheet) => <OpenRow key={sheet.id} name={sheet.name} onOpen={() => setOpen(sheet)} />)}
        </RowCard>
      );
    })}
    {open && <InfoSheet title={open.name} onClose={() => setOpen(null)}>
      {open.parts.map(([title, lines]) => <SheetRows key={title} title={title} lines={lines} />)}
    </InfoSheet>}
  </>;
}
