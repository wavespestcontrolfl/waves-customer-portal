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

const BUILD_WORDS = { CBS: 'concrete block', MIXED: 'mixed walls' };
// What the records or the pictures say the home is built of. A wood frame is what makes termites likelier.
function buildRow({ constructionMaterial: walls, foundationType: base } = {}) {
  const known = [walls, base && base !== 'UNKNOWN' && `${base} foundation`].filter((word) => word && word !== 'UNKNOWN');
  const text = known.map((word) => BUILD_WORDS[word] || word.toLowerCase().replace(/_/g, ' ')).join(', ');
  return text && { name: 'Built', facts: text[0].toUpperCase() + text.slice(1), problem: ['WOOD_FRAME', 'MIXED'].includes(walls) && 'Higher termite risk' };
}

// The most lawn the county records leave room for is known, and the photos read under a quarter of it: bare ground, a
// yard planted since the photo, or a wrong read. A size someone typed or that is on file is not questioned.
function littleLawnSeen({ profile, lawnSource }) {
  const room = Number(profile?.countyTurfCeilingSf);
  return lawnSource === 'estimate' && profile?.turfSource === 'vision' && room > 0 && Number(profile.estimatedTurfSf) < room / 4;
}

// The county has no size for a new home, so the lookup used the permit, a listing or nothing (owner 2026-12-30). Quiet once someone types a size.
function newHomeSizeProblem({ form, profile }) {
  const { basis, disagrees } = profile?.homeSizeChoice || {};
  if (!basis || Number(form.homeSqFt || 0) !== Number(profile.homeSqFt || 0)) return null;
  if (basis === 'ask') return 'No home size found. Ask for the builder\u2019s floor plan';
  if (basis === 'listing') return 'Home size is from a listing. Check it';
  return disagrees && 'Permit and web sizes differ. Check the home size';
}

// `number` and `options` are the two kinds of box. A box that no picked service reads is left out.
function propertyRows(tool) {
  const { form } = tool;
  const unproven = tool.profile?.storiesSource === 'default' && !form._storiesEdited;
  return [
    { name: 'Size', facts: sizes([form.homeSqFt, 'home'], [form.lotSqFt, 'lot']), problem: newHomeSizeProblem(tool) || (unproven && 'Check the stories'), boxes: [
      { field: 'homeSqFt', label: 'Home sq ft', number: true }, { field: 'lotSqFt', label: 'Lot sq ft', number: true }, { field: 'stories', label: 'Stories', number: true },
    ] },
    { name: 'Yard', facts: sizes([tool.lawnSqFt, 'lawn'], [form.bedArea, 'beds']), problem: littleLawnSeen(tool) && 'Photos show little lawn. Check the yard', boxes: [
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
    buildRow(tool.profile || undefined),
  ].filter(Boolean);
}

// The county's newest photos come first and say when they were taken. Google's never do.
function homePictures(satellite) {
  const county = (satellite?.countyPhotos || []).map(({ url, flown }) => ({ url, taken: flown }));
  const google = ['closeUrl', 'superCloseUrl', 'ultraCloseUrl', 'microCloseUrl', 'wideUrl'].map((key) => satellite?.[key]).filter(Boolean);
  return [...county, ...google.map((url) => ({ url, taken: 'Google, no date' }))];
}

export function HomePictures({ satellite }) {
  const [failed, setFailed] = useState([]);
  const pictures = homePictures(satellite).filter(({ url }) => !failed.includes(url));
  if (!pictures.length) return null;
  return (
    <div role="group" aria-label="Pictures from above" tabIndex={0} className="u-scroll-strip flex gap-2 u-focus-ring">
      {pictures.map(({ url, taken }, index) => (
        <figure key={url} className="m-0 w-44 shrink-0 space-y-1">
          <img src={url} alt={`The home from above, ${index + 1} of ${pictures.length}`} onError={() => setFailed((urls) => [...urls, url])} className="aspect-square w-full rounded-[14px] border-hairline border-[var(--border-default)] object-cover" />
          <figcaption className="text-14 text-ink-secondary">{taken}</figcaption>
        </figure>
      ))}
    </div>
  );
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

const RowText = ({ row, open }) => (
  <>
    <span className="w-20 shrink-0 text-14 text-ink-secondary">{row.name}</span>
    <span className="u-nums min-w-0 flex-1 text-16 text-ink-primary">
      {!open && row.facts}
      {row.problem && <span className="block text-14 text-alert-fg">{row.problem}</span>}
    </span>
  </>
);

function PropertyRow({ row, tool }) {
  const [open, setOpen] = useState(false);
  if (!row.boxes) return <div className="flex min-h-12 items-center gap-2 px-4 py-2"><RowText row={row} /></div>;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-12 w-full items-center gap-2 px-4 py-2 text-left hover:bg-[var(--surface-hover)] u-focus-ring">
        <RowText row={row} open={open} />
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
      {known && <HomePictures satellite={tool.satellite} />}
      {known && <Card className={RULES}>{propertyRows(tool).map((row) => <PropertyRow key={row.name} row={row} tool={tool} />)}</Card>}
    </section>
  );
}
