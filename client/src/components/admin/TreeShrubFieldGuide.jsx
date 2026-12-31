import React, { useId, useState } from 'react';
import { Select } from '../ui';
import { formatMeasuredAmount, formatMeasuredRange } from '../../lib/mix-amount';
import ProtocolMixTable from './ProtocolMixTable';
import { genericFirst } from '@generic-first';

// No 110 gal tank on shrubs (owner 2026-12-26).
const TANKS = [{ id: 'bg', gallons: 1 }, { id: 'flowzone', gallons: 4 }];
const labelClass = 'text-14 font-medium text-ink-tertiary';
const SECTIONS = [['routine', 'Routine when due'], ['conditional', 'If you find']];

function ProductDetails({ product, equipment, tank, onTankChange }) {
  const [localChosen, setLocalChosen] = useState(product.equipment?.[0] || '');
  const chosen = product.mix ? tank : localChosen;
  const options = (product.equipment || []).filter(key => equipment[key]);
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

const rule = 'border-t border-hairline border-b-0 border-x-0 border-solid border-zinc-200';

function PalmTypes({ palmTypes }) {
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

function PalmChart({ rows }) {
  return <section className={`${rule} pt-4`}><h3 className={`${labelClass} mb-2`}>Palm chart · pounds per palm</h3>
    <dl className="grid grid-cols-4 gap-y-3 text-center">{rows.map(row => <div key={row.width}><dt className="text-ink-secondary">{row.width} ft</dt><dd className="font-medium tabular-nums">{row.lb.toFixed(1)} lb</dd></div>)}</dl>
    <p className="mt-3 text-ink-secondary">Canopy width² ÷ 105, rounded down. Weigh each palm’s amount and spread evenly over the whole canopy circle, not a ring. ÷ 105 keeps one application under the 1 lb nitrogen per 1,000 sq ft limit in the Sarasota County fertilizer codes. Do not raise the rate.</p>
  </section>;
}

function MixSize({ guide, tank, setTank, className = '' }) {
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

function ProductNames({ product }) {
  const { name, tag } = genericFirst(product.name, product.generic);
  return <><span className="font-medium">{name}</span><span className="text-ink-secondary">{tag}</span></>;
}

// The full month on the protocol pages. A stop has its card instead (protocols/TreeShrubCard.jsx).
export default function TreeShrubFieldGuide({ guide, safetyRules = [], products }) {
  const [open, setOpen] = useState(null);
  const [tank, setTank] = useState('flowzone');
  const instance = useId();
  const hasMix = Object.values(guide.products).some(p => p.mix);
  const showDesktopMixGrid = !(Array.isArray(guide.mixRates) && guide.mixRates.length > 0);
  return <div className={`${ROOT} text-14`} data-testid="tree-shrub-field-guide">
    <header className="border-b border-hairline border-t-0 border-x-0 border-solid border-zinc-200 pb-4 mb-5">
      <h2 className="text-20 font-medium">Tree &amp; Shrub</h2>
      <p className="text-ink-secondary">{guide.month} · {guide.title}</p>
      {hasMix && <MixSize guide={guide} tank={tank} setTank={setTank} className="md:hidden" />}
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
            <span className="block"><ProductNames product={product} /><span aria-hidden="true" className="ml-2">{expanded ? '−' : '+'}</span><span className="block text-ink-secondary">{row.where}</span>{product.mixWarning && <span role="alert" className="block text-alert-fg">Warning: {product.mixWarning}</span>}</span>
            <span className="block text-ink-secondary md:hidden">{amountFor(product, gallons)}</span>
            {showDesktopMixGrid && (product.mix ? TANKS.map(t => <span className="hidden md:block tabular-nums" key={t.id}>{amountFor(product, t.gallons)}</span>) : <span className="hidden md:block md:col-span-2 text-ink-secondary">{product.summary}</span>)}
          </button>
          {expanded && <div id={panelId}><ProductDetails key={key} product={product} equipment={guide.equipment} tank={tank} onTankChange={setTank} /></div>}
        </div>;
      })}
    </section>)}
    {guide.visitTools?.length > 0 && <section className="mb-6"><h3 className={`${labelClass} mb-2`}>Tools for this visit</h3><VisitTools tools={guide.visitTools} /></section>}
    {guide.dont.length > 0 && <section className="mb-6"><h3 className={`${labelClass} mb-2`}><span className="text-alert-fg">Don’t</span></h3><ul className="space-y-1">{guide.dont.map(line => <li key={line}>{line}</li>)}</ul></section>}
    {guide.palmChart.length > 0 && <PalmChart rows={guide.palmChart} />}
    {guide.palmTypes && <PalmTypes palmTypes={guide.palmTypes} />}
    {safetyRules.length > 0 && <section aria-label="Program safety rules" className="mt-5 border-t border-hairline border-b-0 border-x-0 border-solid border-zinc-200 pt-4">
      <h3 className={`${labelClass} mb-2`}>Safety</h3>
      <ul className="space-y-1 list-disc pl-5">{safetyRules.map(rule => <li key={rule}>{rule}</li>)}</ul>
    </section>}
  </div>;
}
