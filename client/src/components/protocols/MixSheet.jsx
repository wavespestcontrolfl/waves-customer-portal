// admin-ui-standard: v1
// How much of a product goes in the sprayer, the spreader or the bucket, and what may go in with it (owner 2026-12-24). The rates are
// the catalog's, by use. The sizes stay from one product to the next: they are for the same tank.
import React, { useContext, useEffect, useRef, useState } from "react";
import useYearUse from "../admin/useYearUse";
import useSavedAnswer from "../../hooks/useSavedAnswer";
import { adminFetch } from "../../lib/adminFetch";
import { ProductPhotoById } from "../ProductPhoto";
import { RateSlider } from "../admin/MixParts";
import { VisitRatesContext } from "../admin/useVisitRate";
import { useShownYear, yearWords } from "../admin/YearUse";
import { measureWith } from "../../lib/measure-with";
import { mixingOnly } from "../../lib/quiet-notes";
import { ProductWarning, useGrassLine, useStepNote } from "../ProductWarnings";
import { keepVisitRates, visitRate } from "../../lib/visit-rates";
import { ActionFeedback, Button, SearchInput, Select, cn } from "../ui";
import MixGuides, { NumberField, pickGuides } from "./MixGuides";
import MixWith from "./MixWith";
import { ProductLinks } from "./ServiceSopSheet";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import { byWater, counted, dialFor, firstUse, fits, hasRate, acreMix, mixOf, noDial, rateLimits, sizeOf, usesOf } from "./mixUses";
import { productSearch } from "./fieldProductSearch";
import useProducts from "./useProducts";

const SPRAYERS = [["1", "1 gallon B&G"], ["3.7", "3.7 gallon mist blower"], ["4", "4 gallon backpack"], ["100", "100 gallon rig"], ["110", "110 gallon rig"], ["other", "Other amount"]];
// Shrubs take the B&G or the backpack, never a truck tank (owner 2026-12-26).
const sprayersFor = (lines, use) => ([lines[0], use.serviceLines?.[0]].includes("tree_shrub") ? SPRAYERS.filter(([gallons]) => ["1", "4", "other"].includes(gallons)) : SPRAYERS);
// A sprayer picked for another product that this one does not go in: back to the backpack.
const sizesFor = (offered, sizes) => (offered.some(([gallons]) => gallons === String(sizes.sprayer)) ? sizes : { ...sizes, sprayer: "4", gallons: "4" });
const SIZE_NAMES = { sqft: "Lawn (sq ft)", bedSqft: "Beds (sq ft)", dbhIn: "Trunk (inches)", shrubHeightFt: "Height (ft)" };
const PER = { per_1000: "per 1,000 sq ft", per_100_bed: "per 100 sq ft", per_gallon: "per gallon", per_dbh_in: "per inch", per_shrub_ft: "per foot" };

const cautions = ({ burnOrSiteWarning, compatibilityNotes }) => [burnOrSiteWarning, compatibilityNotes];

function Size({ use, size, sizes, offered, onSizes }) {
  const field = (label, name, help) => <NumberField label={label} help={help} value={sizes[name]} onChange={(value) => onSizes({ [name]: value })} />;
  // A dust for cracks or an attic has no lawn.
  const indoors = size === "sqft" && !use?.serviceLines?.some((line) => line === "lawn" || line === "general");
  if (size !== "gallons") return size && field(indoors ? "Area (sq ft)" : SIZE_NAMES[size], size);
  const pick = ({ target: { value } }) => onSizes(value === "other" ? { sprayer: value, gallons: sizes.gallons } : { sprayer: value, gallons: value });
  // A size kept from before that is no longer a sprayer's own shows as another amount.
  const sprayer = offered.some(([gallons]) => gallons === String(sizes.sprayer)) ? String(sizes.sprayer) : "other";
  return <>
    <Select aria-label="Sprayer" value={sprayer} onChange={pick}>
      {offered.map(([gallons, name]) => <option key={gallons} value={gallons}>{name}</option>)}
    </Select>
    {sprayer === "other" && field("Gallons", "gallons", "To top off a tank, only the water you add")}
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

// The dial number for this rate and how to check it. A rate with no number is weighed.
function DialRows({ spreader, rate }) {
  const [open, setOpen] = useState("");
  const hit = dialFor(spreader.rows, rate);
  const more = (name, text) => text && <OpenRow name={name} expanded={open === name} onOpen={() => setOpen(open === name ? "" : name)}><p className="m-0 px-4 pb-4">{text}</p></OpenRow>;
  return <>
    <OpenRow name="Dial" note={!hit && noDial(spreader)} value={hit ? hit.settingLabel.replace("#", "") : "Weigh test"} />
    {more("Weigh test", [hit?.note, spreader.firstUseRule].filter(Boolean).join(" "))}
    {more("Hand spreader", spreader.handheldRule)}
  </>;
}

const RIG_GAL = 110;
const WAYS = { spots: "Spots", lawn: "Whole lawn" };
// A lawn spray goes on spots, by the backpack, or on the whole lawn, by its size (owner 2026-12-26).
const WayPicker = ({ way, onPick }) => (
  <div role="group" aria-label="Where" className="grid grid-cols-2 gap-2">
    {Object.entries(WAYS).map(([key, name]) => <Button key={key} aria-pressed={key === way} onClick={() => onPick(key)}>{name}</Button>)}
  </div>
);
// The water for the whole lawn, in equal fills of the rig.
function lawnWater(sqft, carrier) {
  const water = (Number(sqft) / 1000) * Number(carrier);
  if (!(water > 0)) return null;
  const fills = Math.ceil(water / RIG_GAL);
  const gallons = Math.max(0.1, Math.round((water / fills) * 10) / 10);
  return { gallons, text: `${gallons} gal${fills > 1 ? `, ${fills} times` : ""}` };
}

const PER_MIX = { per_gallon: "gallon", per_1000: "1000" };
const PLAIN = { "--mix-text": "inherit", "--mix-muted": "inherit" };
const nearestStep = (steps, rate) => steps.reduce((best, step, i) => (Math.abs(step.rate - rate) < Math.abs(steps[best].rate - rate) ? i : best), 0);

// How much of its yearly limit this property has used, with the picked rate on top.
function YearCheck({ visitId, productId, rate, unit }) {
  const yearUse = useShownYear(useYearUse({ visitId, productId, rate, unit }));
  const words = yearUse && yearWords(yearUse);
  return words ? <div role={yearUse.alert ? "alert" : undefined} className={cn("text-14", yearUse.alert && "text-alert-fg")}>{words}</div> : null;
}

const byArea = (use) => use.basis === "per_1000" && !use.perAcre;
const recorded = (use) => PER_MIX[use.basis] && !use.perAcre;
// Where it goes and in how much water. From a backpack some labels take more water than from the rig.
function waterOf({ use, sizes, typedWater }) {
  const either = byWater(use) && use.serviceLines?.includes("lawn");
  const way = sizes.way || use.way || "spots";
  const whole = either && way === "lawn";
  const labelWater = (!whole && use.spotGalPer1000) || use.carrierGalPer1000 || 2;
  const carrier = typedWater ?? String(labelWater);
  return { either, way, whole, labelWater, carrier, water: whole ? lawnWater(sizes.sqft, carrier) : null };
}

// The rate and its water start at the catalog's, and start again when the catalog's own numbers have changed. On a visit, the ones set
// here are the ones its finish screen records.
function useMixRate({ product, use, chosen, sizes }) {
  const visitId = useContext(VisitRatesContext);
  const found = visitRate(visitId, product.id);
  const kept = found?.site === use.site ? found : null;
  const [rate, setRate] = useState(String(kept?.amount || use.defaultRate || ""));
  const [typedWater, setCarrier] = useState(kept?.carrier > 0 && kept.carrier !== waterOf({ use, sizes }).labelWater ? String(kept.carrier) : null);
  const place = waterOf({ use, sizes, typedWater });
  const carrier = use.carrierGalPer1000 && Number(place.carrier);
  const opened = useRef({ rate, carrier, moved: chosen });
  useEffect(() => {
    const was = opened.current;
    was.moved = was.moved || was.rate !== rate || was.carrier !== carrier;
    if (recorded(use)) keepVisitRates(visitId, { [product.id]: { site: use.site, amount: Number(rate), unit: use.unit, per: PER_MIX[use.basis], carrier } }, was.moved);
  }, [visitId, rate, carrier]);
  return { rate, place, setRate: (amount) => setRate(String(amount)), setCarrier };
}

const ADD_TO = { gallons: "Add to tank", sqft: "Spread" };
const addTitle = (use, size) => (use.sprayer ? `Add to ${SPRAYERS.find(([gallons]) => gallons === use.sprayer)[1]}` : ADD_TO[size] || "Use");

// What to add, and what it covers.
function AddCard({ product, use, size, mix, rate, onRate, onCarrier, water, whole, carrier, labelWater }) {
  const picture = <ProductPhotoById productId={product.id} size={44} enlarge={product.name} />;
  const measure = size === "gallons" && measureWith(product.name, mix.formatted);
  return (
    <RowCard title={addTitle(use, size)}>
      {water && <OpenRow name="Water" value={water.text} />}
      <OpenRow name={<span className="flex items-center gap-3">{picture}{product.name}</span>} note={measure && `Measure with: ${measure}`} value={<output>{mix.formatted}</output>} />
      {size === "sqft" && product.spreader && <DialRows spreader={product.spreader} rate={Number(rate)} />}
      {mix.wholeBags > 0 && <OpenRow name={`${mix.bagWeightLb} lb bags`} note={mix.leftoverLb > 0 && `${mix.leftoverLb} lb left over`} value={mix.wholeBags} />}
      {use.rateText && <OpenRow name="Rate" value={mix.limit || use.rateText} />}
      {!use.rateText && hasRate(use) && <RateRow use={{ ...use, carrierGalPer1000: use.carrierGalPer1000 && labelWater }} rate={rate} carrier={carrier} onRate={onRate} onCarrier={onCarrier} />}
      {!whole && mix.coverageSqft > 0 && <OpenRow name="Covers" note={`At ${carrier} gal per 1,000 sq ft`} value={`${mix.coverageSqft.toLocaleString()} sq ft`} />}
      <OpenRow name={<ProductLinks product={product} />} />
    </RowCard>
  );
}

function StepSlider({ use, rate, name, onPick }) {
  const step = nearestStep(use.steps, Number(rate));
  const note = useStepNote()(use.steps[step].note);
  return (
    <div style={PLAIN}>
      <RateSlider steps={use.steps} step={step} onStep={(to) => onPick(use.steps[to])} name={name} />
      {note && <div role="alert" className="text-14 text-alert-fg">{note}</div>}
    </div>
  );
}

function UseMix({ product, use, chosen, lines, offered, forVisit, sizes: picked, onSizes }) {
  // Some go in one sprayer only: nothing to pick.
  const sizes = use.sprayer ? { ...picked, gallons: use.sprayer } : picked;
  const { rate, place, setRate, setCarrier } = useMixRate({ product, use, chosen, sizes });
  const size = sizeOf(use);
  const covers = sizes.covers ?? String(Number(sizes.gallons) * use.coversPerGallon || "");
  const mixSizes = place.whole ? { ...sizes, gallons: place.water?.gallons } : sizes;
  const mix = use.perAcre ? acreMix(use, sizes.gallons, covers) : mixOf({ product, use, rate, carrier: place.carrier, sizes: mixSizes });
  const slide = (to) => { setRate(to.rate); if (to.gal) setCarrier(String(to.gal)); };
  return <>
    {place.either && <WayPicker way={place.way} onPick={(way) => onSizes({ way })} />}
    {!use.sprayer && <Size use={use} size={place.whole ? "sqft" : size} sizes={sizes} offered={offered} onSizes={onSizes} />}
    {use.perAcre && <NumberField label="Area covered (sq ft)" value={covers} onChange={(typed) => onSizes({ covers: typed })} />}
    {use.steps && <StepSlider use={use} rate={rate} name={product.name} onPick={slide} />}
    <YearCheck visitId={forVisit} productId={product.id} {...(byArea(use) && { rate, unit: use.unit })} />
    <AddCard product={product} use={use} size={size} mix={mix} rate={rate} onRate={setRate} onCarrier={setCarrier} {...place} />
    <SheetRows title="Safety" lines={[
      ...cautions(product),
      product.labelVerified === false && "Label not verified. Check the rate on the container before mixing.",
      !fits(use, lines) && "This rate is for another service.",
      use.note,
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

// On a visit, this lawn's grass; off one, every grass the product stays off and what to mind on the others.
const GRASS_NAMES = { st_augustine: "St. Augustine", bermuda: "Bermuda", zoysia: "Zoysia", bahia: "Bahia", carpetgrass: "carpetgrass" };
const onStAugustine = ({ name }, lawnGrass) => lawnGrass?.grassType === "st_augustine" && /speed\W*zone\W*southern/i.test(name) && lawnGrass.speedzone;
function grassLines(product, lines, lawnGrass) {
  const { grassNotes } = product;
  if (!grassNotes || (lines.length && !lines.includes("lawn"))) return [];
  if (lawnGrass) return [(onStAugustine(product, lawnGrass) || { note: grassNotes[lawnGrass.grassType]?.text }).note].filter(Boolean);
  const all = Object.entries(grassNotes);
  const off = all.filter(([, note]) => note.stop).map(([grass]) => GRASS_NAMES[grass]);
  return [off.length > 0 && `Not on ${off.join(", ").replace(/, ([^,]+)$/, " or $1")}.`, ...all.map(([, note]) => !note.stop && note.text)].filter(Boolean);
}

// "Zoysia patch" is not for a Bermuda lawn.
function forThisLawn(siteLabel, lawnGrass) {
  const named = Object.keys(GRASS_NAMES).filter((grass) => (siteLabel || "").includes(GRASS_NAMES[grass]));
  return !lawnGrass || !named.length || named.includes(lawnGrass.grassType);
}

const Warn = ({ children, instead }) => <ProductWarning instead={instead}><div role="alert" className="text-14 text-alert-fg">{children}</div></ProductWarning>;

// With product warnings off, only what the product may be mixed with, and that Celsius and Blindside stay off this Bahia lawn.
function GrassLine({ name, text, onBahia }) {
  const said = useGrassLine(mixingOnly)(name, text, onBahia);
  return said ? <div role="alert" className="text-14 text-alert-fg">{said}</div> : null;
}

function UsePicker({ uses, use, onPick }) {
  return (
    <Select aria-label="Use" value={use?.site || ""} onChange={(event) => onPick(event.target.value)}>
      {!use && <option value="">Use</option>}
      {uses.map(({ site, siteLabel }) => <option key={site} value={site}>{siteLabel}</option>)}
    </Select>
  );
}

function NoRate({ product, links, forVisit }) {
  return <>
    <YearCheck visitId={forVisit} productId={product.id} />
    <SheetRows title="Rate" lines={[product.rateNote || "Check the label.", noDial(product.spreader), links]} />
    <ReportRate product={product} />
    <SheetRows title="Safety" lines={cautions(product)} />
  </>;
}

const NO_AMOUNT = <div className="text-14">No amount for this lawn.</div>;
const onlyWarned = (use) => use.warn && !(use.defaultRate > 0);

function ProductMix({ product, lines, lawnGrass, forVisit, ...sizes }) {
  const visitId = useContext(VisitRatesContext);
  const [picked, setPicked] = useState(() => visitRate(visitId, product.id)?.site || "");
  const uses = usesOf(product).filter(({ siteLabel }) => forThisLawn(siteLabel, lawnGrass));
  const use = uses.find(({ site }) => site === picked) || firstUse(uses, lines);
  const links = <ProductLinks key="links" product={product} />;
  const safety = <SheetRows title="Safety" lines={[...cautions(product), links]} />;
  // Held on this lawn: why, and no amount (owner 2026-12-26).
  const held = onStAugustine(product, lawnGrass);
  if (held?.hold) return <><Warn instead={NO_AMOUNT}>{held.note}</Warn>{safety}</>;
  if (!uses.length) return <NoRate product={product} links={links} forVisit={forVisit} />;
  const mix = () => {
    if (!use) return <SheetRows title="Rate" lines={["No rate on file for this service. Check the label.", ...cautions(product), links]} />;
    if (onlyWarned(use)) return safety;
    const offered = sprayersFor(lines, use);
    return <UseMix key={JSON.stringify(use)} product={product} use={use} chosen={Boolean(picked)} lines={lines} offered={offered} forVisit={forVisit} {...sizes} sizes={sizesFor(offered, sizes.sizes)} />;
  };
  return <>
    {(uses.length > 1 || !use || picked) && <UsePicker uses={uses} use={use} onPick={setPicked} />}
    {grassLines(product, lines, lawnGrass).map((text) => <GrassLine key={text} name={product.name} text={text} onBahia={lawnGrass?.grassType === "bahia"} />)}
    {/* When and where this use may go down (stop at 90°F, spots only): how to use it, always shown. */}
    {use?.warn && <div role="alert" className="text-14 text-alert-fg">{use.warn}</div>}
    {mix()}
  </>;
}

const pickRules = ({ rules }) => rules;

const MOST = 8;
// "gra" starts a word of "Fire Ant Granules"; "0-0-18" and "2,4-D" are words of their own.
function startsWord(text, typed) {
  const said = (text || "").toLowerCase();
  const first = typed.trim().toLowerCase().split(/\s+/)[0];
  for (let at = said.indexOf(first); at >= 0; at = said.indexOf(first, at + 1)) if (!/[a-z0-9]/.test(said[at - 1] || "")) return true;
  return false;
}
// A product by part of its name or of what is in it; this service's first.
function ProductSearch({ products, lines, value, onPick }) {
  const [typed, setTyped] = useState("");
  const picked = products.find(({ id }) => id === value);
  const mine = (product) => usesOf(product).some((use) => fits(use, lines));
  const found = picked ? [] : productSearch(products.map((product) => ({ ...product, product: product.name, searchAlias: product.activeIngredient })), typed)
    .filter(({ name, activeIngredient }) => [name, activeIngredient].some((text) => startsWord(text, typed)))
    .sort((a, b) => mine(b) - mine(a)).slice(0, MOST);
  return <>
    <SearchInput aria-label="Product" density="comfortable" className="min-h-12" value={picked ? picked.name : typed} onChange={({ target }) => { onPick(""); setTyped(target.value); }} />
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
  return { products: products.data?.filter(({ notUsed }) => !notUsed), rules: rules.data || [], guides: guides.data, failed, retry: () => answers.forEach((answer) => answer.retry()), lines: own ? [own] : asked };
}

/** `lawnGrass`: the visit's own lawn. `ownIds`: the products its own sheet mixes. `lines` are the service lines it was opened for: the first one's rates open first, and another service's only once picked. */
export default function MixSheet({ lines: asked = [], visit, layer, lawnGrass, ownIds = [], onClose }) {
  const visitId = useContext(VisitRatesContext);
  const { products, rules, guides, failed, retry, lines } = useMix(asked, visit);
  const [productId, setProductId] = useState("");
  const [sizes, setSizes] = useState({ sprayer: "4", gallons: "4", way: "", sqft: String(lawnGrass?.lawnSqft || ""), bedSqft: "", dbhIn: "", shrubHeightFt: "" });
  const product = products?.find(({ id }) => id === productId);
  return (
    <InfoSheet title="Mix" layer={layer} onClose={onClose}>
      {failed && <ActionFeedback error onRetry={retry}>{failed}</ActionFeedback>}
      {!products && !failed && <ActionFeedback>Loading</ActionFeedback>}
      {products && <ProductSearch products={products} lines={lines} value={productId} onPick={setProductId} />}
      {product && <React.Fragment key={product.id}>
        {/* A product on the visit's own sheet keeps the rate set there. */}
        <VisitRatesContext.Provider value={ownIds.includes(product.id) ? null : visitId}>
          <ProductMix product={product} lines={lines} lawnGrass={lawnGrass} forVisit={visitId} sizes={sizes} onSizes={(next) => setSizes((had) => ({ ...had, ...next }))} />
        </VisitRatesContext.Provider>
        <MixWith product={product} products={products} lines={lines} rules={rules} />
      </React.Fragment>}
      {guides && <MixGuides guides={guides} plants={!lines.length || lines.includes("tree_shrub")} />}
    </InfoSheet>
  );
}
