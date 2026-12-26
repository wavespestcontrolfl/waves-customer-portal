// admin-ui-standard: v1
// How much of a product goes in the sprayer, the spreader or the bucket, and what may go in with it (owner 2026-12-24). The rates are
// the catalog's, by use. The sizes stay from one product to the next: they are for the same tank.
import React, { useState } from "react";
import useSavedAnswer from "../../hooks/useSavedAnswer";
import { adminFetch } from "../../lib/adminFetch";
import { ProductPhotoById } from "../ProductPhoto";
import { RateSlider } from "../admin/MixParts";
import { ActionFeedback, Button, Input, Select } from "../ui";
import MixGuides, { NumberField, pickGuides } from "./MixGuides";
import MixWith from "./MixWith";
import { ProductLinks } from "./ServiceSopSheet";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import { byWater, counted, dialFor, firstUse, fits, hasRate, mixOf, noDial, rateLimits, sizeOf, usesOf } from "./mixUses";
import { productSearch } from "./fieldProductSearch";
import useProducts from "./useProducts";

const SPRAYERS = { 1: "1 gallon B&G", 3: "3 gallon mist blower", 4: "4 gallon backpack", 100: "100 gallon rig", 110: "110 gallon rig", other: "Other amount" };
const SIZE_NAMES = { sqft: "Lawn (sq ft)", bedSqft: "Beds (sq ft)", dbhIn: "Trunk (inches)", shrubHeightFt: "Height (ft)" };
const PER = { per_1000: "per 1,000 sq ft", per_100_bed: "per 100 sq ft", per_gallon: "per gallon", per_dbh_in: "per inch", per_shrub_ft: "per foot" };

const cautions = ({ burnOrSiteWarning, compatibilityNotes }) => [burnOrSiteWarning, compatibilityNotes];

function Size({ size, sizes, onSizes }) {
  const field = (label, name, help) => <NumberField label={label} help={help} value={sizes[name]} onChange={(value) => onSizes({ [name]: value })} />;
  if (size !== "gallons") return size && field(SIZE_NAMES[size], size);
  const pick = ({ target: { value } }) => onSizes(value === "other" ? { sprayer: value } : { sprayer: value, gallons: value });
  return <>
    <Select aria-label="Sprayer" value={sizes.sprayer} onChange={pick}>
      {Object.entries(SPRAYERS).map(([gallons, name]) => <option key={gallons} value={gallons}>{name}</option>)}
    </Select>
    {sizes.sprayer === "other" && field("Gallons", "gallons", "To top off a tank, only the water you add")}
  </>;
}

// It opens to change the rate or the water, and cannot be folded while one of them is missing or outside the label.
function RateRow({ use, rate, carrier, onRate, onCarrier }) {
  const [open, setOpen] = useState(false);
  const { help: limits, error } = rateLimits(use, Number(rate));
  const help = !use.steps && limits; // the slider shows the range
  const least = byWater(use) && Number(carrier) < use.carrierGalPer1000 && `Label at least ${use.carrierGalPer1000}`;
  const typed = (change) => (value) => { setOpen(true); change(value); };
  return (
    <OpenRow name="Rate" note={help} value={rate && `${counted(rate, use.unit)} ${PER[use.basis] || ""}`.trim()} expanded={open || !rate || Boolean(error || least)} onOpen={() => setOpen(!open)}>
      <div className="grid grid-cols-2 items-start gap-3 px-4 pb-4">
        <NumberField label="Rate" error={error} value={rate} onChange={typed(onRate)} />
        {byWater(use) && <NumberField label="Gallons per 1,000 sq ft" error={least} value={carrier} onChange={typed(onCarrier)} />}
      </div>
    </OpenRow>
  );
}

// The dial for this rate, or why there is none and the rates that have one.
function Dial({ spreader, rate }) {
  const hit = dialFor(spreader.rows, rate);
  return (
    <RowCard title={`${spreader.spreader} spreader`}>
      {!hit && <OpenRow name={noDial(spreader) || "No dial number at this rate. Weigh test."} />}
      {(hit ? [hit] : spreader.rows).map((row) => (
        <OpenRow key={row.lbPer1000} name={`${row.lbPer1000} lb per 1,000 sq ft`} note={[row.basisLabel, row.note].filter(Boolean).join(". ")} value={row.settingLabel} />
      ))}
    </RowCard>
  );
}

const PLAIN = { "--mix-text": "inherit", "--mix-muted": "inherit" };
const nearestStep = (steps, rate) => steps.reduce((best, step, i) => (Math.abs(step.rate - rate) < Math.abs(steps[best].rate - rate) ? i : best), 0);

// Its rate starts at the catalog's, and starts again when the catalog's own numbers have changed.
function UseMix({ product, use, lines, sizes, onSizes }) {
  const [rate, setRate] = useState(String(use.defaultRate ?? ""));
  const [carrier, setCarrier] = useState(String(use.carrierGalPer1000 || 2));
  const size = sizeOf(use);
  const mix = mixOf({ product, use, rate, carrier, sizes });
  const spreader = size === "sqft" && product.spreader;
  const rules = spreader && !spreader.noNumber ? spreader : {};
  const step = use.steps ? nearestStep(use.steps, Number(rate)) : -1;
  const slide = (to) => { setRate(String(use.steps[to].rate)); if (use.steps[to].gal) setCarrier(String(use.steps[to].gal)); };
  return <>
    <Size size={size} sizes={sizes} onSizes={onSizes} />
    {use.steps && <div style={PLAIN}>
      <RateSlider steps={use.steps} step={step} onStep={slide} name={product.name} />
      {use.steps[step].note && <div role="alert" className="text-14 text-alert-fg">{use.steps[step].note}</div>}
    </div>}
    <RowCard title={size === "gallons" ? "Add to tank" : "Use"}>
      <OpenRow name={<span className="flex items-center gap-3"><ProductPhotoById productId={product.id} size={44} enlarge={product.name} />{product.name}</span>}
        value={<output>{mix.formatted}</output>} />
      {mix.wholeBags > 0 && <OpenRow name={`${mix.bagWeightLb} lb bags`} note={mix.leftoverLb > 0 && `${mix.leftoverLb} lb left over`} value={mix.wholeBags} />}
      {hasRate(use) && <RateRow use={use} rate={rate} carrier={carrier} onRate={setRate} onCarrier={setCarrier} />}
      {mix.coverageSqft > 0 && <OpenRow name="Covers" note={`At ${carrier} gal per 1,000 sq ft`} value={`${mix.coverageSqft.toLocaleString()} sq ft`} />}
      <OpenRow name={<ProductLinks product={product} />} />
    </RowCard>
    {spreader && <Dial spreader={spreader} rate={Number(rate)} />}
    <SheetRows title="Safety" lines={[
      ...cautions(product),
      product.labelVerified === false && "Label not verified. Check the rate on the container before mixing.",
      !fits(use, lines) && "This rate is for another service.",
      use.note,
      rules.firstUseRule,
      rules.handheldRule,
    ]} />
  </>;
}

// A quiet note to the office, so the rate gets filled in.
function ReportRate({ product }) {
  const [state, setState] = useState("");
  const send = async () => {
    setState("sending");
    const res = await adminFetch("/tech/sos/field-flag", { method: "POST", body: { kind: "missing_rate", note: product.name } }).catch(() => null);
    setState(res?.ok ? "sent" : "failed");
  };
  if (state === "sent") return <ActionFeedback>Sent to the office.</ActionFeedback>;
  if (state === "failed") return <ActionFeedback error onRetry={send}>Could not send it.</ActionFeedback>;
  return <Button className="w-full" loading={state === "sending"} onClick={send}>Report</Button>;
}

function ProductMix({ product, lines, ...sizes }) {
  const [picked, setPicked] = useState("");
  const uses = usesOf(product);
  const use = uses.find(({ site }) => site === picked) || firstUse(uses, lines);
  const links = <ProductLinks key="links" product={product} />;
  if (!uses.length) return <>
    <SheetRows title="Rate" lines={[product.rateNote || "Check the label.", noDial(product.spreader), links]} />
    <ReportRate product={product} />
    <SheetRows title="Safety" lines={cautions(product)} />
  </>;
  return <>
    {(uses.length > 1 || !use || picked) && <Select aria-label="Use" value={use?.site || ""} onChange={(event) => setPicked(event.target.value)}>
      {!use && <option value="">Use</option>}
      {uses.map(({ site, siteLabel }) => <option key={site} value={site}>{siteLabel}</option>)}
    </Select>}
    {use ? <UseMix key={JSON.stringify(use)} product={product} use={use} lines={lines} {...sizes} />
      : <SheetRows title="Rate" lines={["No rate on file for this service. Check the label.", ...cautions(product), links]} />}
  </>;
}

const pickRules = ({ rules }) => rules;

const MOST = 8;
// A product by part of its name or of what is in it; this service's first.
function ProductSearch({ products, lines, value, onPick }) {
  const [typed, setTyped] = useState("");
  const picked = products.find(({ id }) => id === value);
  const mine = (product) => usesOf(product).some((use) => fits(use, lines));
  const found = picked ? [] : productSearch(products.map((product) => ({ ...product, product: product.name, searchAlias: product.activeIngredient })), typed)
    .filter(({ name, activeIngredient }) => [name, activeIngredient].some((text) => ` ${text || ""}`.toLowerCase().match(/[^a-z0-9]+[a-z0-9]+/g)?.some((word) => word.replace(/[^a-z0-9]/g, "").startsWith(typed.trim().toLowerCase().split(/\s+/)[0]))))
    .sort((a, b) => mine(b) - mine(a)).slice(0, MOST);
  return <>
    <Input type="search" aria-label="Product" placeholder="Search products" autoComplete="off" value={picked ? picked.name : typed} onChange={({ target }) => { onPick(""); setTyped(target.value); }} />
    {found.length > 0 && <RowCard>{found.map(({ id, name }) => <OpenRow key={id} picture={<ProductPhotoById productId={id} size={44} />} name={name} onOpen={() => { setTyped(name); onPick(id); }} />)}</RowCard>}
    {!picked && typed.trim().length > 1 && !found.length && <ActionFeedback>No product by that name.</ActionFeedback>}
  </>;
}

/** What it reads, whether all of it came, and the service lines it is for: from a visit that visit's own, else the ones it was opened for. */
function useMix(asked, visit) {
  const products = useProducts();
  const rules = useSavedAnswer("/admin/product-mix-rules", "waves_mix_rules_v1", pickRules);
  const guides = useSavedAnswer("/tech/mix-plan", "waves_mix_guides_v1", pickGuides);
  const answers = [products, rules, guides];
  const own = guides.data?.visits?.[visit];
  const failed = answers.some(({ error }) => error) && (answers.every(({ data }) => data) ? "Not up to date." : "Could not load everything.");
  return { products: products.data, rules: rules.data || [], guides: guides.data, failed, retry: () => answers.forEach((answer) => answer.retry()), lines: own ? [own] : asked };
}

/** `lines` are the service lines it was opened for: the first one's rates open first, and another service's only once picked. */
export default function MixSheet({ lines: asked = [], visit, layer, onClose }) {
  const { products, rules, guides, failed, retry, lines } = useMix(asked, visit);
  const [productId, setProductId] = useState("");
  const [sizes, setSizes] = useState({ sprayer: "4", gallons: "4", sqft: "", bedSqft: "", dbhIn: "", shrubHeightFt: "" });
  const product = products?.find(({ id }) => id === productId);
  return (
    <InfoSheet title="Mix" layer={layer} onClose={onClose}>
      {failed && <ActionFeedback error onRetry={retry}>{failed}</ActionFeedback>}
      {!products && !failed && <ActionFeedback>Loading</ActionFeedback>}
      {products && <ProductSearch products={products} lines={lines} value={productId} onPick={setProductId} />}
      {product && <React.Fragment key={product.id}>
        <ProductMix product={product} lines={lines} sizes={sizes} onSizes={(next) => setSizes((had) => ({ ...had, ...next }))} />
        <MixWith product={product} products={products} lines={lines} rules={rules} />
      </React.Fragment>}
      {guides && <MixGuides guides={guides} plants={!lines.length || lines.includes("tree_shrub")} />}
    </InfoSheet>
  );
}
