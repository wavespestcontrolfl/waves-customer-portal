// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { pickedServiceCanReadTreeDensity } from '../../lib/estimateEngine';
import { Button, Card, Field, Input, Select } from '../ui';
import { RULES } from './QuickEstimateParts';

// What the price reads about the property, above the services (owner 2026-12-29). It is the same form Details holds.
const YES_NO = [['NO', 'No'], ['YES', 'Yes']];
const DENSITY = [['LIGHT', 'Light'], ['MODERATE', 'Moderate'], ['HEAVY', 'Heavy']];
const COMPLEXITY = [['SIMPLE', 'Simple'], ['MODERATE', 'Moderate'], ['COMPLEX', 'Complex']];
const wordFor = (options, value) => options.find(([option]) => option === value)?.[1] || '';
const count = (value) => (Number(value) > 0 ? Number(value).toLocaleString('en-US') : '');
const SQ_FT = '\u00a0sq\u00a0ft';

const sizes = (...pairs) => {
  const text = pairs.filter(([value]) => count(value)).map(([value, name]) => `${count(value)}\u00a0${name}`).join(', ');
  return text && `${text}${SQ_FT}`;
};

function poolText({ hasPool, hasPoolCage, poolCageSize }) {
  if (hasPoolCage === 'YES') return `${hasPool === 'YES' ? 'Yes, ' : ''}${String(poolCageSize || '').toLowerCase()} cage`;
  return hasPool === 'YES' ? 'Yes, no cage' : 'No';
}

// `number` and `options` are the two kinds of box. A box that no picked service reads is left out.
function propertyRows(tool) {
  const { form } = tool;
  const unproven = tool.profile?.storiesSource === 'default' && !form._storiesEdited;
  return [
    { name: 'Size', facts: sizes([form.homeSqFt, 'home'], [form.lotSqFt, 'lot']), problem: unproven && 'Check the stories', boxes: [
      { field: 'homeSqFt', label: 'Home sq ft', number: true }, { field: 'lotSqFt', label: 'Lot sq ft', number: true }, { field: 'stories', label: 'Stories', number: true },
    ] },
    { name: 'Yard', facts: sizes([tool.lawnSqFt, 'lawn'], [form.bedArea, 'beds']), boxes: [
      { field: 'measuredTurfSf', label: ['Lawn sq ft', tool.lawnSource].filter(Boolean).join(', '), number: true, value: tool.lawnSqFt },
      { field: 'bedArea', label: 'Beds sq ft', number: true }, { field: 'palmCount', label: 'Palms', number: true },
      form.svcTs && !tool.commercial && { field: 'hedgeLinearFt', label: 'Hedge linear ft', number: true },
    ].filter(Boolean) },
    { name: 'Pool', facts: poolText(form), boxes: [
      { field: 'hasPool', label: 'Pool', options: YES_NO }, { field: 'hasPoolCage', label: 'Pool cage', options: YES_NO },
      form.hasPoolCage === 'YES' && { field: 'poolCageSize', label: 'Cage size', options: tool.cageSizes },
    ].filter(Boolean) },
    { name: 'Landscape', facts: `${wordFor(DENSITY, form.shrubDensity)} shrubs, ${form.nearWater === 'YES' ? 'near' : 'no'} water`, boxes: [
      { field: 'shrubDensity', label: 'Shrub density', options: DENSITY },
      pickedServiceCanReadTreeDensity(form) && { field: 'treeDensity', label: 'Tree density', options: DENSITY },
      { field: 'landscapeComplexity', label: 'Complexity', options: COMPLEXITY }, { field: 'nearWater', label: 'Near water', options: YES_NO },
    ].filter(Boolean) },
  ];
}

// Saved when the person leaves the box, so a half-typed size is never priced.
function NumberBox({ id, value, onSave, ...rest }) {
  const saved = String(value || '');
  const [text, setText] = useState(saved);
  useEffect(() => { setText(saved); }, [saved]);
  const save = () => {
    const next = text.replace(/,/g, '').trim();
    if (next === saved) return;
    if (/^\d*$/.test(next)) onSave(next); else setText(saved);
  };
  return <Input id={id} inputMode="numeric" className="min-h-[48px]" value={text} onChange={(event) => setText(event.target.value)} onBlur={save}
    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} {...rest} />;
}

function PropertyRow({ row, tool }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-12 w-full items-center gap-2 px-4 py-2 text-left hover:bg-[var(--surface-hover)] u-focus-ring">
        <span className="w-20 shrink-0 text-14 text-ink-secondary">{row.name}</span>
        <span className="u-nums min-w-0 flex-1 text-16 text-ink-primary">
          {!open && row.facts}
          {row.problem && <span className="block text-14 text-alert-fg">{row.problem}</span>}
        </span>
        <Chevron size={20} strokeWidth={1.8} aria-hidden className="shrink-0 text-ink-secondary" />
      </button>
      {open && (
        <div className="grid grid-cols-2 gap-3 px-4 pb-4">
          {row.boxes.map((box) => (
            <Field key={box.field} id={`quick-${box.field}`} label={box.label}>
              {box.number
                ? <NumberBox value={box.value ?? tool.form[box.field]} onSave={(value) => tool.set(box.field, value)} />
                : <Select className="min-h-[48px]" value={tool.form[box.field] ?? ''} onChange={(event) => tool.set(box.field, event.target.value)}>{box.options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select>}
            </Field>
          ))}
        </div>
      )}
    </div>
  );
}

// Before the lookup the form holds only its own guesses ("no pool"), so no fact is shown. The lookup costs money: it
// starts on a tap here, or when a service is picked.
export default function PropertyFacts({ tool }) {
  const { type } = tool.lookupStatus;
  if (type === 'loading') return null;
  const known = tool.hasProfile || Boolean(tool.editMode) || type !== '';
  if (!known && !tool.form.address?.trim()) return null;
  return (
    <section aria-labelledby="quick-property" className="space-y-2">
      <div className="flex min-h-11 items-center justify-between">
        <h2 id="quick-property" className="m-0 text-18 font-medium text-ink-primary">Property</h2>
        {!known && <Button variant="primary" disabled={tool.busy} onClick={() => tool.lookup()}>Look up</Button>}
      </div>
      {known && <Card className={RULES}>{propertyRows(tool).map((row) => <PropertyRow key={row.name} row={row} tool={tool} />)}</Card>}
    </section>
  );
}
