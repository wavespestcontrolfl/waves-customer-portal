import React, { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Select } from '../ui';
import { formatMeasuredAmount, formatMeasuredRange } from '../../lib/mix-amount';
import ProtocolMixTable, { rowWarningInfo } from './ProtocolMixTable';
import { formatGenericTag } from '../../lib/approved-product-generics';
import { shortRate } from '../../lib/visit-product-rates';
import { unreadOnly } from '../../lib/quiet-notes';
import { useProductWarnings, useQuiet } from '../ProductWarnings';

// No 110 gal tank on shrubs (owner 2026-12-26).
const TANKS = [{ id: 'bg', gallons: 1 }, { id: 'flowzone', gallons: 4 }];
const heading = 'text-14 font-medium text-ink-tertiary';
const LABEL = { tech: 'text-14 font-medium text-ink-secondary', admin: heading };
const TEXT = { tech: 'text-16 [&_button]:[font:inherit]', admin: 'text-14' };
const SECTIONS = [['routine', 'Routine when due'], ['conditional', 'If you find']];

function ProductDetails({ product, equipment, mode, tank, onTankChange }) {
  const [localChosen, setLocalChosen] = useState(product.equipment?.[0] || '');
  const chosen = product.mix ? tank : localChosen;
  const options = (product.equipment || []).filter(key => equipment[key]);
  const labelClass = LABEL[mode];
  return <div className="space-y-4 border-t border-hairline border-b-0 border-x-0 border-solid border-zinc-200 bg-zinc-50 p-4 text-14 leading-relaxed">
    {product.pending && <p className="text-ink-primary">{product.pending}</p>}
    {options.length > 0 && <div>
      <label className="block space-y-1">
        <span className={labelClass}>Equipment</span>
        <Select data-swipe-free className="min-h-11 text-14" aria-label={`Equipment for ${product.name}`} value={chosen}
          onChange={e => product.mix ? onTankChange(e.target.value) : setLocalChosen(e.target.value)}>
          {options.map(key => <option key={key} value={key}>{equipment[key].name}</option>)}
        </Select>
      </label>
      <p className="mt-1 text-ink-secondary">{equipment[chosen]?.model && `${equipment[chosen].model} · `}{equipment[chosen]?.detail}</p>
    </div>}
    <div><h4 className={labelClass}>{product.targetTitle}</h4><p>{product.targets}</p></div>
    <div><h4 className={labelClass}>How to apply</h4><p>{product.apply}</p></div>
    <div><h4 className={labelClass}>Label rates</h4><dl className="space-y-2 mt-1">{product.rates.map(([rate, target]) => <div key={rate}><dt className="font-medium">{rate}</dt><dd className="text-ink-secondary">{target}</dd></div>)}</dl></div>
    {product.limits?.length > 0 && <div><h4 className={labelClass}>Restrictions</h4><ul className="list-disc pl-5 space-y-1">{product.limits.map(limit => <li key={limit}>{limit}</li>)}</ul></div>}
    {product.program && <p className="text-ink-secondary">{product.program}</p>}
    {product.url ? <a href={product.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-ink-primary underline underline-offset-4">{product.source} ↗</a> : <p className="text-ink-secondary">{product.source}</p>}
  </div>;
}

// A product with a second method dosed another way (Zylam: a soil drench by plant
// height) names the method its tank amount is for, so the amount is never read as the other dose.
function amountFor(product, gallons) {
  const amount = tankAmountFor(product, gallons);
  return product.mix && product.mixLabel ? `${product.mixLabel}: ${amount}` : amount;
}

function tankAmountFor(product, gallons) {
  if (!product.mix) return product.summary;
  if (product.mix[0] === product.mix[1]) {
    // A fixed guide dose is the label minimum (TriTek 1% = 1.28 fl oz/gal):
    // round UP to a measurable quarter ounce so the tank never mixes under it.
    const exact = product.mix[0] * gallons;
    const up = Math.ceil(exact * 4 - 1e-9) / 4;
    const text = formatMeasuredAmount(up, 'fl oz', { truckMeasures: true });
    return up > exact + 1e-9 ? `≈ ${text}` : text;
  }
  return formatMeasuredRange(product.mix[0] * gallons, product.mix[1] * gallons, 'fl oz', { truckMeasures: true });
}

// The stop panel's rate lines for one product, for the tank picked above. One place to put it: its short amount.
// More than one (Zylam sprayed or drenched, TriStar by pest): a line for each, so no dose is hidden behind another.
function rateLines(product, rows, gallons) {
  const single = [{ text: product.mix ? amountFor(product, gallons) : shortRate(product.summary, rows[0]?.dose) }];
  if (rows.length === 0 || (rows.length === 1 && (product.mix || !rows[0].perGallon))) return single;
  const lines = rows.filter(row => row.dose || (row.perGallon && !product.mix)).map(row => ({
    where: row.where,
    text: row.dose || formatMeasuredRange(row.perGallon.amount * gallons, row.perGallon.amountMax ? row.perGallon.amountMax * gallons : null, row.perGallon.unit, { truckMeasures: Boolean(row.perGallon.amountMax) }),
  }));
  return product.mix ? [...single, ...lines] : lines;
}

// "Palms: … Beds: … Trees and larger shrubs: …" is one dose per place: a line for each, in the label's own words.
const DOSE_BREAK_RE = /\. (?=[A-Z][^.:]*: )/;
const DOSE_PLACE_RE = /^([A-Z][^.:(]*): (.+)$/;
function DoseText({ text }) {
  // The split takes each period but the last; it is put back.
  const parts = String(text || '').split(DOSE_BREAK_RE).map((part, i, all) => (i < all.length - 1 ? `${part}.` : part));
  if (parts.length < 2) return <span className="font-medium text-ink-primary">{text}</span>;
  return parts.map((part) => {
    const [, place, dose] = part.match(DOSE_PLACE_RE) || [null, null, part];
    return <span key={part} className="block">{place && `${place}: `}<span className="font-medium text-ink-primary">{dose}</span></span>;
  });
}

// `warningsOnly`: the Job tab has the amount. Its warnings still show here.
function TechRates({ product, rows, gallons, products, warningsOnly }) {
  const shown = useProductWarnings();
  const all = rows.map(row => rowWarningInfo(row, products, shown)).filter(Boolean);
  // The same warning on two rows shows once, in its longest wording. A hold always shows.
  const warnings = all.filter((w, i) => !all.some((o, j) => j !== i && o.isHold === w.isHold && o.text.includes(w.text) && (o.text !== w.text || j < i)));
  return <>
    {!warningsOnly && rateLines(product, rows, gallons).map((line, i) => <span key={i} className="block text-ink-secondary">
      {line.where && <>{line.where}: </>}<DoseText text={line.text} />
    </span>)}
    {rows.some(row => row.labelRateMissing) && <span className="block text-alert-fg">Label rate not on file</span>}
    {!warningsOnly && rows.filter(row => row.spreader?.text).map((row, i) => <span key={i} className="block">{row.spreader.text}</span>)}
    {warnings.map(warning => <span key={warning.text} role="alert" className={`block font-medium ${warning.isHold ? 'text-alert-fg' : 'text-warn-fg'}`}>Warning: {warning.text}</span>)}
  </>;
}

// The full dose, spray volume, placement and limit wording behind the short lines above.
function TechNotes({ rows, labelClass }) {
  const notes = rows.map(row => [row.dose, row.sprayVolume, row.note, row.limit].filter(Boolean).join(' ')).filter(Boolean);
  if (!notes.length) return null;
  return <div className="bg-zinc-50 px-4 pt-4 text-14 leading-relaxed"><h4 className={labelClass}>Dose and limits</h4>{notes.map((note, i) => <p key={i}>{note}</p>)}</div>;
}

const rule = 'border-t border-hairline border-b-0 border-x-0 border-solid border-zinc-200';

// One tap away on a stop; open on the full protocol page.
function Fold({ title, count, open, children }) {
  return <details className={`group ${rule}`} open={open}>
    <summary className="cursor-pointer min-h-12 flex items-center justify-between gap-2 text-16 font-medium u-focus-ring">
      <span>{title}{count > 0 && <span className="font-normal text-ink-secondary"> · {count}</span>}</span>
      <ChevronDown size={18} aria-hidden="true" className="shrink-0 group-open:rotate-180" />
    </summary>
    {children}
  </details>;
}

function PalmTypes({ palmTypes, labelClass }) {
  const { columns, rows } = palmTypes;
  const cells = [['lethalBronzing', columns.lethalBronzing], ['nutrients', columns.nutrients], ['selfCleaning', columns.selfCleaning], ['note', columns.note]];
  return <section aria-label="Palm types" className={`mt-5 ${rule} pt-4`} data-testid="palm-types">
    <h3 className={`${labelClass} mb-2`}>{palmTypes.title}</h3>
    <div className="mb-3 space-y-2"><p>{palmTypes.intro}</p><p className="font-medium">{palmTypes.planNote}</p><p>{palmTypes.countNote}</p><p>{palmTypes.feedingNote}</p></div>
    <table className="w-full border-collapse text-left">
      <thead className="hidden md:table-header-group">
        <tr className="text-14 text-ink-tertiary">
          <th scope="col" className="py-2 pr-3 font-medium">Palm</th>
          {cells.map(([key, label]) => <th key={key} scope="col" className="py-2 pr-3 font-medium">{label}</th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map(row => <tr key={row.key} className={`block md:table-row ${rule} py-3 md:py-0`}>
          <th scope="row" className="block md:table-cell md:py-3 md:pr-3 md:align-top font-medium">
            {row.name}{row.scientific && <span className="block font-normal italic text-ink-secondary">{row.scientific}</span>}
          </th>
          {cells.map(([key, label]) => <td key={key} className="block md:table-cell md:py-3 md:pr-3 md:align-top">
            <span className="md:hidden text-ink-secondary">{label}: </span>{row[key]}
          </td>)}
        </tr>)}
      </tbody>
    </table>
    <div className="mt-3 space-y-2 text-ink-secondary">
      <p>{palmTypes.selfCleaningNote}</p>
      <p>{palmTypes.otherHosts}</p>
      <span className="block">Sources</span>
      <ul className="list-disc pl-5">{palmTypes.sources.map(src => <li key={src.url}><a className="underline" href={src.url} target="_blank" rel="noreferrer">{src.label}</a></li>)}</ul>
    </div>
  </section>;
}

// A stop's own mix rows for one listed product.
const techRows = (guide, product, title) => (guide.mixRates || []).filter(rate => rate.product === product.name && (!rate.condition || rate.condition.startsWith(title)));
const givenOnJobTab = rows => rows.length > 0 && rows.every(row => row.onJobTab);
// Whether an amount still shown on a stop is worked out for the picked tank.
const hasTankAmount = guide => SECTIONS.some(([section, title]) => guide[section].some(({ key }) => {
  const product = guide.products[key];
  const rows = techRows(guide, product, title);
  return !givenOnJobTab(rows) && (product.mix || rows.some(row => row.perGallon));
}));

function PalmChart({ rows, labelClass }) {
  return <section className={`${rule} pt-4`}><h3 className={`${labelClass} mb-2`}>Palm chart · pounds per palm</h3>
    <dl className="grid grid-cols-4 gap-y-3 text-center">{rows.map(row => <div key={row.width}><dt className="text-ink-secondary">{row.width} ft</dt><dd className="font-medium tabular-nums">{row.lb.toFixed(1)} lb</dd></div>)}</dl>
    <p className="mt-3 text-ink-secondary">Canopy width² ÷ 105, rounded down. Weigh each palm’s amount and spread evenly over the whole canopy circle, not a ring. ÷ 105 keeps one application under the 1 lb nitrogen per 1,000 sq ft limit in the Sarasota County fertilizer codes. Do not raise the rate.</p>
  </section>;
}

function MixSize({ guide, tank, setTank, labelClass, className = '' }) {
  return <label className={`block mt-3 max-w-xs space-y-1 ${className}`}>
    <span className={labelClass}>Mix size</span>
    <Select data-swipe-free aria-label="Mix size" className="min-h-11 text-14" value={tank} onChange={e => setTank(e.target.value)}>
      {TANKS.map(t => <option key={t.id} value={t.id}>{guide.equipment[t.id].name}</option>)}
    </Select>
  </label>;
}

// What to bring and what each tool is for.
const VisitTools = ({ tools }) => <dl className="space-y-2">{tools.map(({ tool, use }) => <div key={tool}><dt className="font-medium">{tool}</dt><dd className="text-ink-secondary">{use}</dd></div>)}</dl>;

const ROOT = 'bg-white text-ink-primary leading-relaxed [&_*]:box-border [&_p]:m-0 [&_h2]:mt-0 [&_h3]:mt-0 [&_h4]:m-0 [&_dl]:mb-0 [&_dd]:ml-0 [&_ul]:my-0';
const gallonsOf = tank => TANKS.find(t => t.id === tank).gallons;

// One product on a stop: name, when and where, amounts, warnings. A tap opens the label details.
function StopProduct({ guide, row, title, products, tank, setTank, expanded, onToggle, first }) {
  const panelId = useId();
  const product = guide.products[row.key];
  const rows = techRows(guide, product, title);
  const warningOf = useQuiet(unreadOnly);
  return <div className={first ? '' : rule}>
    <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={onToggle}
      className="appearance-none border-0 bg-transparent px-0 w-full min-h-11 text-left py-3 flex items-start justify-between gap-3 u-focus-ring">
      <span className="min-w-0">
        <span className="font-medium">{product.name}</span>{product.generic && <span className="text-ink-secondary">{formatGenericTag(product.generic)}</span>}
        <span className="block text-ink-secondary">{row.where}</span>
        {warningOf(product.mixWarning) && <span role="alert" className="block text-alert-fg">Warning: {warningOf(product.mixWarning)}</span>}
        <TechRates product={product} rows={rows} gallons={gallonsOf(tank)} products={products} warningsOnly={givenOnJobTab(rows)} />
      </span>
      <ChevronDown size={18} aria-hidden="true" className={`shrink-0 mt-1 text-ink-secondary ${expanded ? 'rotate-180' : ''}`} />
    </button>
    {expanded && <div id={panelId}><TechNotes rows={rows} labelClass={LABEL.tech} /><ProductDetails product={product} equipment={guide.equipment} mode="tech" tank={tank} onTankChange={setTank} /></div>}
  </div>;
}

// Folded work never hides a warning: a section with one starts open.
const hasWarning = (guide, section, title, products, shown) => guide[section].some(({ key }) => {
  const product = guide.products[key];
  return (shown ? product.mixWarning : unreadOnly(product.mixWarning || "")) || techRows(guide, product, title).some(row => row.labelRateMissing || rowWarningInfo(row, products, shown));
});

// The Protocol tab of a stop, in the same order as every other service (VisitProtocol.jsx ProcedureText): what not to do, the
// visit's products, safety, then the "if you find" work and the palm reference behind a tap.
// A mix row marked `onJobTab`: a product the Job tab already gives shows here by name, place and warnings only.
function StopGuide({ guide, safetyRules, products }) {
  const shown = useProductWarnings();
  const [open, setOpen] = useState(null);
  const [tank, setTank] = useState('flowzone');
  const list = ([section, title]) => guide[section].map((row, i) => {
    const key = `${section}-${row.key}-${i}`;
    return <StopProduct key={key} guide={guide} row={row} title={title} products={products} tank={tank} setTank={setTank}
      expanded={key === open} onToggle={() => setOpen(key === open ? null : key)} first={i === 0} />;
  });
  const [routine, conditional] = SECTIONS;
  const title = 'text-16 font-medium';
  return <div className={`${ROOT} ${TEXT.tech}`} data-testid="tree-shrub-field-guide">
    <p className="text-18 font-medium">{guide.month} · {guide.title}</p>
    {guide.dont.length > 0 && <section className="mt-3 rounded-md bg-zinc-50 p-3">
      <h3 className={`${title} mb-1`}><span className="text-alert-fg">Don’t</span></h3>
      <ul className="list-disc pl-5 space-y-1">{guide.dont.map(line => <li key={line}>{line}</li>)}</ul>
    </section>}
    {hasTankAmount(guide) && <MixSize guide={guide} tank={tank} setTank={setTank} labelClass={LABEL.tech} />}
    {guide.routine.length > 0 && <section className="mt-5"><h3 className={title}>{routine[1]}</h3>{list(routine)}</section>}
    {safetyRules.length > 0 && <section aria-label="Program safety rules" className={`mt-2 mb-4 ${rule} pt-4`}>
      <h3 className={`${title} mb-2`}>Safety</h3>
      <ul className="space-y-2 list-disc pl-5">{safetyRules.map(text => <li key={text}>{text}</li>)}</ul>
    </section>}
    {guide.conditional.length > 0 && <Fold title={conditional[1]} count={guide.conditional.length} open={hasWarning(guide, ...conditional, products, shown)}>{list(conditional)}</Fold>}
    {guide.visitTools?.length > 0 && <Fold title="Tools for this visit"><div className="pb-4"><VisitTools tools={guide.visitTools} /></div></Fold>}
    {guide.palmChart.length > 0 && <Fold title="Palm chart"><PalmChart rows={guide.palmChart} labelClass={LABEL.tech} /></Fold>}
    {guide.palmTypes && <Fold title="Palm types"><PalmTypes palmTypes={guide.palmTypes} labelClass={LABEL.tech} /></Fold>}
  </div>;
}

// The full month on the protocol pages.
function MonthGuide({ guide, safetyRules, products }) {
  const mode = 'admin';
  const [open, setOpen] = useState(null);
  const [tank, setTank] = useState('flowzone');
  const instance = useId();
  const labelClass = LABEL[mode];
  const hasMix = Object.values(guide.products).some(p => p.mix);
  const showDesktopMixGrid = !(Array.isArray(guide.mixRates) && guide.mixRates.length > 0);
  return <div className={`${ROOT} ${TEXT[mode]}`} data-testid="tree-shrub-field-guide">
    <header className="border-b border-hairline border-t-0 border-x-0 border-solid border-zinc-200 pb-4 mb-5">
      <h2 className="text-20 font-medium">Tree &amp; Shrub</h2>
      <p className="text-ink-secondary">{guide.month} · {guide.title}</p>
      {hasMix && <MixSize guide={guide} tank={tank} setTank={setTank} labelClass={labelClass} className="md:hidden" />}
    </header>
    {guide.decision && <p className="mb-5 text-ink-secondary">{guide.decision}</p>}
    {/* The month's label-rate amounts for each of the card's tanks (the same TANKS as the product grid); granular and
        per-plant doses as written. */}
    <ProtocolMixTable mixRates={guide.mixRates} sprayers={TANKS.map(t => ({ key: t.id, label: guide.equipment[t.id]?.name || t.id, gallons: t.gallons }))} products={products} />
    {SECTIONS.map(([section, title]) => guide[section].length > 0 && <section key={section} className="mb-6">
      <h3 className={`${labelClass} mb-2`}>{title}</h3>
      {showDesktopMixGrid && <div className="hidden md:grid grid-cols-[minmax(180px,2fr)_repeat(2,minmax(100px,1fr))] gap-3 py-2 border-b border-hairline border-t-0 border-x-0 border-solid border-zinc-200 text-14 text-ink-tertiary">
        <span>Product</span><span>B&amp;G 1 gal</span><span>FlowZone 4 gal</span>
      </div>}
      {guide[section].map((row, i) => {
        const product = guide.products[row.key];
        const gallons = gallonsOf(tank);
        const key = `${section}-${row.key}-${i}`;
        const panelId = `${instance}-${key}`;
        const expanded = key === open;
        return <div key={key} className="border-b border-hairline border-t-0 border-x-0 border-solid border-zinc-200">
          <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={() => setOpen(expanded ? null : key)}
            className={`appearance-none border-0 bg-transparent px-0 w-full min-h-11 text-left py-3 u-focus-ring ${showDesktopMixGrid ? 'md:grid md:grid-cols-[minmax(180px,2fr)_repeat(2,minmax(100px,1fr))] md:gap-3 md:items-center' : ''}`}>
            <span className="block"><span className="font-medium">{product.name}</span>{product.generic ? <span className="font-normal text-ink-secondary">{formatGenericTag(product.generic)}</span> : null}<span aria-hidden="true" className="ml-2">{expanded ? '−' : '+'}</span><span className="block text-ink-secondary">{row.where}</span>{product.mixWarning && <span role="alert" className="block text-alert-fg">Warning: {product.mixWarning}</span>}</span>
            <span className="block text-ink-secondary md:hidden">{amountFor(product, gallons)}</span>
            {showDesktopMixGrid && (product.mix ? TANKS.map(t => <span className="hidden md:block tabular-nums" key={t.id}>{amountFor(product, t.gallons)}</span>) : <span className="hidden md:block md:col-span-2 text-ink-secondary">{product.summary}</span>)}
          </button>
          {expanded && <div id={panelId}><ProductDetails key={key} product={product} equipment={guide.equipment} mode={mode} tank={tank} onTankChange={setTank} /></div>}
        </div>;
      })}
    </section>)}
    {guide.visitTools?.length > 0 && <section className="mb-6"><h3 className={`${labelClass} mb-2`}>Tools for this visit</h3><VisitTools tools={guide.visitTools} /></section>}
    {guide.dont.length > 0 && <section className="mb-6"><h3 className={`${labelClass} mb-2`}><span className="text-alert-fg">Don’t</span></h3><ul className="space-y-1">{guide.dont.map(line => <li key={line}>{line}</li>)}</ul></section>}
    {guide.palmChart.length > 0 && <PalmChart rows={guide.palmChart} labelClass={labelClass} />}
    {guide.palmTypes && <PalmTypes palmTypes={guide.palmTypes} labelClass={labelClass} />}
    {safetyRules.length > 0 && <section aria-label="Program safety rules" className="mt-5 border-t border-hairline border-b-0 border-x-0 border-solid border-zinc-200 pt-4">
      <h3 className={`${labelClass} mb-2`}>Safety</h3>
      <ul className="space-y-1 list-disc pl-5">{safetyRules.map(rule => <li key={rule}>{rule}</li>)}</ul>
    </section>}
  </div>;
}

export default function TreeShrubFieldGuide({ guide, mode = 'admin', safetyRules = [], products }) {
  const Guide = mode === 'tech' ? StopGuide : MonthGuide;
  return <Guide guide={guide} safetyRules={safetyRules} products={products} />;
}
