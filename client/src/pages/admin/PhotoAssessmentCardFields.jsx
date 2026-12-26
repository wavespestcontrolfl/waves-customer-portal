import { useId } from "react";
import { Checkbox, Field, Input, Select, Textarea } from "../../components/ui";

// Staff fields for a lawn assessment made of photo cards (server/services/lawn-cards/):
// what staff know when they create one, and the edits to its cards before it is sent.

const FACTS = [
  { key: "grass", label: "Grass (optional)", options: [["st_augustine", "St. Augustine"], ["bermuda", "Bermuda"], ["zoysia", "Zoysia"], ["bahia", "Bahia"], ["mixed", "Mixed"]] },
  { key: "sprinklers", label: "Sprinklers (optional)", options: [["working", "Working"], ["problem", "Problem seen"], ["none", "None"]] },
  { key: "mowing", label: "Mowing (optional)", options: [["good", "Looks fine"], ["too_short", "Cut too short"], ["dull_blade", "Dull blade"]] },
];

export function LawnFacts({ value, onChange }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      {FACTS.map(({ key, label, options }) => (
        <Field key={key} label={label}>
          <Select value={value[key] || ""} onChange={(e) => onChange({ ...value, [key]: e.target.value || undefined })}>
            <option value="">Not sure</option>
            {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
      ))}
    </div>
  );
}

const CARD_LINES = [
  { key: "title", label: "Title", rows: 0 },
  { key: "see", label: "What we see", rows: 3 },
  { key: "could_be", label: "What it could be", rows: 3 },
];

function CardFields({ card, index, limits, disabled, onLine, onShow }) {
  const id = useId();
  return (
    <fieldset className="m-0 min-w-0 border-0 border-t border-hairline border-zinc-200 p-0 pt-3 flex flex-col gap-3">
      <legend className="ui-label p-0">Card {index + 1}</legend>
      <Checkbox id={id} label="Show this card" checked={!card.hidden} disabled={disabled} onChange={(event) => onShow(event.target.checked)} />
      {card.hidden ? null : CARD_LINES.map(({ key, label, rows }) => {
        const Control = rows ? Textarea : Input;
        return (
          <Field key={key} label={label}>
            <Control {...(rows ? { rows } : {})} maxLength={limits[key]} value={card[key]} disabled={disabled} onChange={(event) => onLine(key, event.target.value)} />
          </Field>
        );
      })}
      {card.hidden || !card.visit ? null : (
        <div className="text-ui-caption text-ink-secondary">On your first visit: {card.visit}</div>
      )}
      {card.hidden ? null : (card.fixes || []).map((fix) => (
        <div key={fix.when} className="text-ui-caption text-ink-secondary">{fix.when}: {fix.text}</div>
      ))}
    </fieldset>
  );
}

function CardReportFields({ edits, draft, setDraft, disabled }) {
  const setCard = (id, change) => setDraft((current) => ({
    ...current, cards: current.cards.map((card) => (card.id === id ? { ...card, ...change } : card)),
  }));
  const setLine = (key) => (event) => setDraft((current) => ({ ...current, [key]: event.target.value }));
  return (
    <>
      <Field label="Headline, after the first name">
        <Input maxLength={edits.limits.headline} value={draft.headline} disabled={disabled} onChange={setLine("headline")} />
      </Field>
      <Field label="Opening lines">
        <Textarea rows={3} maxLength={edits.limits.intro} value={draft.intro} disabled={disabled} onChange={setLine("intro")} />
      </Field>
      {draft.cards.map((card, index) => (
        <CardFields
          key={card.id}
          card={card}
          index={index}
          limits={edits.limits}
          disabled={disabled}
          onLine={(key, value) => setCard(card.id, { [key]: value })}
          onShow={(shown) => setCard(card.id, { hidden: !shown })}
        />
      ))}
    </>
  );
}

// Only the lines staff changed are posted, so a box left alone keeps following the report. The server compares
// with `original` (the report's own words), which a line set back to them drops as an edit.
const changed = (now, original) => (now.trim() === (original || "").trim() ? "" : now);

export const CARD_EDITOR = {
  Fields: CardReportFields,
  start: (edits) => ({ headline: edits.headline, intro: edits.intro, cards: edits.cards }),
  body: (draft, edits) => ({
    headline: changed(draft.headline, edits.original.headline),
    intro: changed(draft.intro, edits.original.intro),
    hidden_cards: draft.cards.filter((card) => card.hidden).map((card) => card.id),
    cards: Object.fromEntries(draft.cards.map((card) => [
      card.id,
      Object.fromEntries(CARD_LINES.map(({ key }) => [key, changed(card[key], edits.original.cards[card.id]?.[key])])),
    ])),
  }),
};
