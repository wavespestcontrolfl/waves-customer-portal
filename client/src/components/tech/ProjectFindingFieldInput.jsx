// admin-ui-standard: v1
import { renderWithDidYouMean } from '../admin/DidYouMean';
import MoreMatches from '../admin/MoreMatches';
import { useMemo, useState } from 'react';
import AddressAutocomplete from '../AddressAutocomplete';
import useCustomerSuggestions from '../../hooks/useCustomerSuggestions';
import { inProductLane } from '../../lib/fast-complete-products';
import { computePretreatChemistry } from '../../lib/termitePretreatRates';
import { Button, Input, Select, Textarea, cn } from '../ui';
import { inputStyles } from '../ui/Input';
import { Camera, ImagePlus } from 'lucide-react';
import DictationButton from './DictationButton';
import PhotoPickButton from './PhotoPickButton';
import { TapTools } from './TapBar';
import '../../styles/tech-workflow.css';

// Append a dictated chunk to an existing field value with a single space.
function appendDictation(current, chunk) {
  const base = String(current || '');
  return base.trim() ? `${base.replace(/\s+$/, '')} ${chunk}` : chunk;
}

const MENU = 'absolute inset-x-0 top-full z-30 mt-1 max-h-[260px] overflow-y-auto rounded-[10px] border border-solid border-zinc-300 bg-white shadow-lg';
const MENU_ROW = 'w-full min-h-[48px] cursor-pointer border-0 border-b border-solid border-zinc-200 bg-white px-3 py-2 text-left text-14 text-zinc-900 last:border-b-0 hover:bg-zinc-50';
const CHIP = 'u-focus-ring min-h-[44px] cursor-pointer rounded-full border border-solid px-4 text-14 font-medium [overflow-wrap:anywhere]';
// Waves blue in the admin pages. The technician screens load no Waves colours: there it is their text colour, reversed.
const CHIP_ON = 'border-[var(--waves-ice-border,var(--text-primary,#18181b))] bg-[var(--waves-ice,var(--text-primary,#18181b))] text-[var(--waves-ocean,var(--surface-primary,#fff))]';
const CHIP_OFF = 'border-zinc-300 bg-white text-zinc-900';
// Compact yellow talk-to-text mic inside inputs (owner ruling 2026-12-20, #9968).
const MIC_SPOT = 'absolute right-2 flex items-center';
const MIC = { size: 30 };

const IN_BOX = '!h-11 !min-h-0 !w-11 shrink-0 !p-0';

// A longer text box. Its microphone, and the camera and photo library when it takes `photos` ({ onPick(files),
// disabled }), are inside it and show once it is tapped (owner 2026-12-24). `micDisabled` stops the microphone only.
export function DictationTextarea({ dictationContext, micDisabled, onDictate, photos, ...rest }) {
  const [talking, setTalking] = useState(false);
  return (
    <div className="tech-tap relative" data-own-mic="true">
      <Textarea density="touch" className="block focus:!pb-16" {...rest} />
      <TapTools busy={talking} className="absolute bottom-2 right-2 items-center gap-2">
        {photos && (
          <>
            <PhotoPickButton multiple {...photos} className={IN_BOX} label="Take a photo" camera><Camera size={20} aria-hidden="true" /></PhotoPickButton>
            <PhotoPickButton multiple {...photos} className={IN_BOX} label="Add photos"><ImagePlus size={20} aria-hidden="true" /></PhotoPickButton>
          </>
        )}
        <DictationButton size={44} dictationContext={dictationContext} disabled={micDisabled} onAppend={onDictate} onActiveChange={setTalking} />
      </TapTools>
    </div>
  );
}

// Picked on mousedown: the field's blur closes the list before a click lands.
function SuggestionRow({ label, meta, onPick }) {
  return (
    <button type="button" className={cn('block', MENU_ROW)} onMouseDown={(event) => { event.preventDefault(); onPick(); }}>
      <span className="block font-medium">{label}</span>
      {meta && <span className="block text-zinc-500">{meta}</span>}
    </button>
  );
}

function formatAddress(parts) {
  return parts?.formatted || [
    parts?.line1,
    [parts?.city, parts?.state].filter(Boolean).join(', '),
    parts?.zip,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function productLabel(product) {
  return String(product?.name || product?.product_name || '').trim();
}

function productMeta(product) {
  return [
    product?.category,
    product?.active_ingredient || product?.activeIngredient,
    product?.epa_reg_number || product?.epaRegNumber,
  ].filter(Boolean).join(' · ');
}

function buildProductOptions(products = [], fallbackOptions = []) {
  const seen = new Set();
  const options = [];
  const add = (value, meta = '') => {
    const label = String(value || '').trim();
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    options.push({ label, value: label, meta, product: null });
  };
  products.forEach((product) => {
    const label = productLabel(product);
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    options.push({ label, value: label, meta: productMeta(product), product });
  });
  fallbackOptions.forEach((option) => add(option));
  return options;
}

function optionNamed(options, text) {
  const label = String(text || '').trim().toLowerCase();
  return options.find((option) => option.label.toLowerCase() === label);
}

function SearchableProductInput({
  id,
  name,
  value,
  onChange,
  placeholder,
  products,
  fallbackOptions,
  lane,
  onProductSelect,
}) {
  const [focused, setFocused] = useState(false);
  const options = useMemo(
    () => buildProductOptions(products, fallbackOptions),
    [products, fallbackOptions],
  );
  const query = String(value || '').trim().toLowerCase();
  const matching = options.filter((option) => !query || option.label.toLowerCase().includes(query) || option.meta.toLowerCase().includes(query));
  // This service's own products (`lane`); any other only when what is typed matches none of them.
  const own = lane ? matching.filter(({ product }) => !product || inProductLane(lane, product)) : matching;
  const filtered = (own.length ? own : matching).slice(0, 8);
  const showOptions = focused && filtered.length > 0;
  const handleValueChange = (nextValue) => {
    const picked = optionNamed(options, nextValue);
    const product = picked?.product || null;
    const previous = optionNamed(options, value)?.product || null;
    // The catalog's spelling, unless a space shows that a longer name is being typed.
    const name = picked && !/\s$/.test(nextValue) ? picked.label : nextValue;
    onChange(name);
    if (product !== previous) onProductSelect?.({ name, product, previous });
  };

  return (
    <div className="relative" data-own-mic="true">
      <Input
        density="touch"
        id={id}
        name={name}
        value={value || ''}
        onChange={(event) => handleValueChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        placeholder={placeholder}
        autoComplete="off"
      />
      {showOptions && (
        <div className={MENU}>
          {filtered.map((option) => (
            <SuggestionRow
              key={option.value}
              label={option.label}
              meta={option.meta}
              onPick={() => { handleValueChange(option.value); setFocused(false); }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function parseMultiSelectValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean);
  }
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatMultiSelectValue(values) {
  return values.map((item) => String(item || '').trim()).filter(Boolean).join(', ');
}

// Always-visible multi-toggle chips (no dropdown) — built for one-thumb
// field completion. Same comma-joined storage as multi_select.
function InlineChipsInput({ id, name, label, value, onChange, options = [] }) {
  const selected = useMemo(() => parseMultiSelectValue(value), [value]);
  const selectedSet = useMemo(() => new Set(selected.map((item) => item.toLowerCase())), [selected]);
  const optionSet = useMemo(() => new Set(options.map((item) => String(item).toLowerCase())), [options]);
  const legacySelections = selected.filter((item) => !optionSet.has(item.toLowerCase()));

  const toggleOption = (option) => {
    const normalized = String(option || '').trim();
    if (!normalized) return;
    const next = selectedSet.has(normalized.toLowerCase())
      ? selected.filter((item) => item.toLowerCase() !== normalized.toLowerCase())
      : [...selected, normalized];
    onChange(formatMultiSelectValue(next));
  };

  return (
    <div id={id} role="group" aria-label={label} className="flex flex-wrap gap-2">
      <input type="hidden" name={name} value={formatMultiSelectValue(selected)} />
      {legacySelections.map((legacy) => (
        <button
          key={`legacy-${legacy}`}
          type="button"
          onClick={() => toggleOption(legacy)}
          aria-label={`Remove legacy value ${legacy}`}
          aria-pressed="true"
          className={cn(CHIP, CHIP_ON)}
        >
          {legacy} ×
        </button>
      ))}
      {options.map((option) => {
        const isSelected = selectedSet.has(String(option).toLowerCase());
        return (
          <button
            key={option}
            type="button"
            onClick={() => toggleOption(option)}
            aria-pressed={isSelected}
            className={cn(CHIP, isSelected ? CHIP_ON : CHIP_OFF)}
          >
            {option}
          </button>
        );
      })}
    </div>
  );
}

// Integer stepper for quick counts (traps checked, captures). Stores the
// number as a string; empty string = not recorded (distinct from 0).
function CountStepperInput({ id, name, value, onChange }) {
  const current = String(value ?? '').trim();
  const n = current === '' ? null : Number(current);
  const setCount = (next) => {
    if (next == null || next < 0) return onChange('');
    onChange(String(Math.min(9999, next)));
  };
  const step = 'u-focus-ring h-12 w-12 cursor-pointer rounded-[10px] border border-solid border-zinc-300 bg-white text-18 font-medium text-zinc-900';
  return (
    <div className="flex items-center gap-2">
      <button type="button" aria-label="Decrease" className={step} onClick={() => setCount(n == null ? null : n - 1)}>−</button>
      <Input
        density="touch"
        id={id}
        name={name}
        type="number"
        inputMode="numeric"
        min={0}
        max={9999}
        value={current}
        placeholder="—"
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === '') return onChange('');
          const parsed = Number(raw);
          if (Number.isInteger(parsed) && parsed >= 0) setCount(parsed);
        }}
        className="!w-[88px] text-center"
      />
      <button type="button" aria-label="Increase" className={step} onClick={() => setCount(n == null ? 1 : n + 1)}>+</button>
    </div>
  );
}

function MultiSelectInput({ id, name, value, onChange, options = [] }) {
  const [open, setOpen] = useState(false);
  const selected = useMemo(() => parseMultiSelectValue(value), [value]);
  const selectedSet = useMemo(() => new Set(selected.map((item) => item.toLowerCase())), [selected]);

  const toggleOption = (option) => {
    const normalized = String(option || '').trim();
    if (!normalized) return;
    const next = selectedSet.has(normalized.toLowerCase())
      ? selected.filter((item) => item.toLowerCase() !== normalized.toLowerCase())
      : [...selected, normalized];
    onChange(formatMultiSelectValue(next));
  };

  return (
    <div className="relative">
      <input type="hidden" name={name} value={formatMultiSelectValue(selected)} />
      <button
        id={id}
        type="button"
        onClick={() => setOpen((current) => !current)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        className="u-focus-ring flex min-h-[48px] w-full cursor-pointer items-center justify-between gap-3 rounded-[10px] border border-solid border-zinc-300 bg-white px-3 py-2 text-left text-16 text-zinc-900"
      >
        <span className={cn('min-w-0 flex-1 [overflow-wrap:anywhere]', !selected.length && 'text-zinc-500')}>
          {selected.length ? selected.join(', ') : 'Select one or more...'}
        </span>
        <span className="text-14 font-medium text-zinc-500">Select</span>
      </button>
      {open && (
        <div className={MENU}>
          {options.map((option) => {
            const checked = selectedSet.has(String(option || '').toLowerCase());
            return (
              <button
                key={option}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => toggleOption(option)}
                className={cn(MENU_ROW, 'flex items-center gap-3', checked && 'font-medium')}
              >
                <span aria-hidden="true" className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] border border-solid', checked ? CHIP_ON : CHIP_OFF)}>
                  {checked && '✓'}
                </span>
                <span>{option}</span>
              </button>
            );
          })}
          {selected.length > 0 && (
            <Button
              variant="ghost"
              density="touch"
              className="w-full"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange('')}
            >
              Clear selections
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function customerDisplayName(customer) {
  const company = String(customer?.companyName || customer?.company_name || '').trim();
  const person = [customer?.firstName || customer?.first_name, customer?.lastName || customer?.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return company || person;
}

function customerContactSummary(customer) {
  return [
    customerDisplayName(customer),
    customer?.phone || customer?.phone_number || customer?.mobile || '',
    customer?.email || customer?.email_address || '',
  ].map((item) => String(item || '').trim()).filter(Boolean).join(' · ');
}

function customerSearchValue(customer, field) {
  if (field?.customerValue === 'contact_summary') {
    return customerContactSummary(customer) || customerDisplayName(customer) || '';
  }
  return customerDisplayName(customer) || '';
}

function customerSearchMeta(customer, field) {
  if (field?.customerValue === 'contact_summary') {
    return [
      customer?.phone || customer?.phone_number || customer?.mobile,
      customer?.email || customer?.email_address,
      customer?.city,
    ].filter(Boolean).join(' · ');
  }
  return [customer.address, customer.city].filter(Boolean).join(' · ');
}

function noDictationInputProps(field = {}) {
  const noDictationKeys = new Set([
    'property_address',
    'requested_by',
    'inspection_fee',
    'structure_sqft',
    'structures_inspected',
    'structure_footprint',
    'structure_footprint_approx',
    'structure_footprint_approx_sq_ft',
    'structure_footprint_sqft',
    'structure_footprint_sq_ft',
    'report_sent_to',
  ]);
  if (!field.disableDictation && !noDictationKeys.has(field.key)) return {};
  return {
    autoComplete: 'off',
    inputMode: field.inputMode || 'text',
    enterKeyHint: 'done',
    spellCheck: false,
    'data-no-dictation': 'true',
  };
}

function CustomerSearchInput({ id, name, value, onChange, placeholder, field }) {
  const [focused, setFocused] = useState(false);
  const { results, failed, paging } = useCustomerSuggestions(value, focused);

  return (
    <div className="relative" data-own-mic="true">
      <Input
        density="touch"
        id={id}
        name={name}
        value={value || ''}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        placeholder={placeholder}
        autoComplete="off"
        {...noDictationInputProps(field)}
      />
      {focused && failed && (
        <div role="status" className="mt-1 text-14 text-zinc-500">Couldn't search customers. Try again.</div>
      )}
      {focused && results.length > 0 && (
        <div className={MENU} onMouseDown={(event) => event.preventDefault()}>
          {renderWithDidYouMean(results, (customer) => {
            const label = customerDisplayName(customer) || 'Customer';
            return (
              <SuggestionRow
                label={label}
                meta={customerSearchMeta(customer, field)}
                onPick={() => { onChange(customerSearchValue(customer, field) || label); setFocused(false); }}
              />
            );
          })}
          <MoreMatches {...paging} />
        </div>
      )}
    </div>
  );
}

export function hasCatalogBackedProjectFields(fields = []) {
  return fields.some((field) => field.type === 'product_search'
    || (Array.isArray(field.fields) && hasCatalogBackedProjectFields(field.fields)));
}

export function normalizeApplicationRows(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && typeof row === 'object' && !Array.isArray(row));
}

const PRODUCT_FACTS = [
  ['epa_registration', (product) => product?.epa_reg_number || product?.epaRegNumber || ''],
  ['active_ingredient', (product) => product?.active_ingredient || product?.activeIngredient || ''],
];

// The EPA number and active ingredient print beside the product on a state certificate, so they
// follow it. A catalog product sets both, blank when none is on file (the applicator's ID follows
// the same rule). A typed name that is not in the catalog takes back what the last product filled in.
export function productFacts(fields, values, { product, previous }) {
  const facts = {};
  for (const [key, read] of PRODUCT_FACTS) {
    if (!fields?.some((field) => field.key === key)) continue;
    if (product) facts[key] = read(product);
    else if (read(previous) && values[key] === read(previous)) facts[key] = '';
  }
  return facts;
}

function rowChemistryInputs(row = {}) {
  return {
    productName: row.product_name,
    squareFootage: row.square_footage,
    linearFeet: row.linear_feet,
    foundationType: row.foundation_type,
    trenchDepthFt: row.trench_depth_ft,
    concentrationPct: row.concentration_pct,
  };
}

// Keep a row's concentration/gallons in step with the label-rate calculation,
// with the same ownership rule as the primary application's sync effect but
// expressed purely: a field is rewritten only while blank or still holding
// the previous inputs' computed value — a hand-typed labeled rate survives.
// A known bait/wood product force-clears both (no finished-solution chemistry
// exists, so anything here would print wrong on the certificate).
function applyRowChemistry(prevRow, nextRow) {
  const prevChem = computePretreatChemistry(rowChemistryInputs(prevRow));
  const nextChem = computePretreatChemistry(rowChemistryInputs(nextRow));
  if (nextChem.status === 'unknown_product') return nextRow;
  if (nextChem.status === 'not_applicable') {
    return { ...nextRow, concentration_pct: '', gallons_applied: '' };
  }
  const owns = (key, prevAuto) => {
    const current = String(nextRow[key] || '').trim();
    return current === '' || current === String(prevAuto ?? '');
  };
  const out = { ...nextRow };
  if (owns('concentration_pct', prevChem.status === 'ok' ? prevChem.concentrationPct : '')) {
    out.concentration_pct = nextChem.concentrationPct;
  }
  if (owns('gallons_applied', prevChem.status === 'ok' ? prevChem.gallonsText : '')) {
    out.gallons_applied = nextChem.gallonsText || '';
  }
  return out;
}

const CHEMISTRY_INPUTS = ['product_name', 'square_footage', 'linear_feet', 'foundation_type', 'trench_depth_ft', 'concentration_pct'];

// One edit of the findings. A certificate's first application keeps these same keys at the top
// level. Only an edit of one of the inputs recalculates: the numbers of a saved certificate do
// not move because another field was corrected.
export function editedFindings(fields, findings, key, value) {
  const next = { ...findings, [key]: value };
  const recalculates = CHEMISTRY_INPUTS.includes(key) && fields?.some((field) => field.key === 'gallons_applied');
  return recalculates ? applyRowChemistry(findings, next) : next;
}

// Repeatable per-product application block (pre-treatment certificate):
// each row carries its own method + product + EPA/A.I./concentration +
// coverage so a combined job (soil barrier + wood treatment) records one
// FDACS 5E-14.106 entry per product. Rows live in the findings as an array
// of objects; the primary application stays in the flat top-level keys.
function ApplicationsRepeaterInput({ field, id, name, value, onChange, products }) {
  const rows = normalizeApplicationRows(value);
  const subFields = Array.isArray(field.fields) ? field.fields : [];
  const indexOffset = Number(field.itemIndexOffset) || 1;
  const itemLabel = field.itemLabel || 'Item';

  const updateRow = (index, key, nextValue) => {
    const next = rows.map((row, i) => {
      if (i !== index) return row;
      return applyRowChemistry(row, { ...row, [key]: nextValue });
    });
    onChange(next);
  };

  const handleRowProductSelect = (index, change) => {
    onChange(rows.map((row, i) => (i === index
      ? applyRowChemistry(row, { ...row, product_name: change.name, ...productFacts(subFields, row, change) })
      : row)));
  };

  const addRow = () => onChange([...rows, {}]);
  const removeRow = (index) => onChange(rows.filter((_, i) => i !== index));

  return (
    <div id={id} className="grid gap-3">
      {rows.map((row, index) => {
        const chem = computePretreatChemistry(rowChemistryInputs(row));
        const note = (key) => {
          if (key === 'product_name') return chem.status === 'not_applicable' && chem.note;
          if (!['concentration_pct', 'gallons_applied'].includes(key)) return '';
          if (chem.status === 'not_applicable') return 'Not applicable for this product, kept blank on the certificate.';
          if (chem.status !== 'ok') return '';
          if (key === 'gallons_applied') return chem.needsDepth ? chem.note : chem.note && `Auto-calculated: ${chem.note}.`;
          return "Auto-filled with the label's standard pre-construction dilution. Overtype to record a different labeled rate.";
        };
        return (
          <div key={index} className="grid gap-3 rounded-[14px] border border-solid border-zinc-200 p-3">
            <div className="flex items-center justify-between gap-2 text-14 font-medium text-zinc-900">
              <span>
                {itemLabel} {index + indexOffset}
                {row._scheduled_service_label && <span className="ml-2 text-zinc-500">Scheduled · {row._scheduled_service_label}</span>}
              </span>
              <Button variant="ghost" density="touch" onClick={() => removeRow(index)}>Remove</Button>
            </div>
            {subFields.map((subField) => (
              <div key={subField.key} className="grid gap-1.5">
                <label htmlFor={`${id}-${index}-${subField.key}`} className="ui-label">{subField.label}</label>
                <ProjectFindingFieldInput
                  field={subField}
                  id={`${id}-${index}-${subField.key}`}
                  name={`${name}[${index}].${subField.key}`}
                  value={row[subField.key] || ''}
                  onChange={(nextValue) => updateRow(index, subField.key, nextValue)}
                  products={products}
                  onProductSelect={(change) => handleRowProductSelect(index, change)}
                />
                {note(subField.key) && <div className="text-14 text-zinc-500">{note(subField.key)}</div>}
              </div>
            ))}
          </div>
        );
      })}
      <Button density="touch" className="w-full" onClick={addRow}>+ {field.addLabel || `Add ${itemLabel.toLowerCase()}`}</Button>
    </div>
  );
}

export default function ProjectFindingFieldInput({
  field,
  id,
  name,
  value,
  onChange,
  products = [],
  onProductSelect,
  // { customerId, serviceId } of the record these findings belong to: the
  // field's mic sends it so server dictation spells that customer's name.
  dictationContext, photos,
}) {
  if (field.type === 'applications') {
    return (
      <ApplicationsRepeaterInput
        field={field}
        id={id}
        name={name}
        value={value}
        onChange={onChange}
        products={products}
      />
    );
  }

  if (field.type === 'address' && field.key !== 'property_address') {
    return (
      <AddressAutocomplete
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        onSelect={(parts) => onChange(formatAddress(parts))}
        placeholder={field.placeholder || 'Start typing the treatment address'}
        appearance="admin"
        className={inputStyles({ density: 'touch' })}
      />
    );
  }

  if (field.type === 'product_search') {
    return (
      <SearchableProductInput
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        placeholder={field.placeholder}
        products={products} lane={field.lane}
        fallbackOptions={field.options || []}
        onProductSelect={onProductSelect}
      />
    );
  }

  if (field.type === 'customer_search') {
    return (
      <CustomerSearchInput
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        placeholder={field.placeholder}
        field={field}
      />
    );
  }

  if (field.type === 'select') {
    // Options are plain strings, or { value, label } pairs when the stored
    // value and the display text differ (e.g. the applicator picker stores
    // a technician id behind a name label).
    const options = (field.options || []).map((option) => (
      option && typeof option === 'object'
        ? { value: String(option.value), label: String(option.label ?? option.value) }
        : { value: String(option), label: String(option) }
    ));
    const currentValue = String(value || '').trim();
    const hasCurrentOption = !currentValue || options.some((option) => option.value === currentValue);
    return (
      <Select density="touch" id={id} name={name} value={value || ''} onChange={(event) => onChange(event.target.value)}>
        <option value="">Select...</option>
        {!hasCurrentOption && (
          <option value={currentValue}>{currentValue}</option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    );
  }

  if (field.type === 'multi_select') {
    return (
      <MultiSelectInput
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        options={field.options || []}
      />
    );
  }

  if (field.type === 'chips') {
    return (
      <InlineChipsInput
        id={id}
        name={name}
        label={field.label}
        value={value || ''}
        onChange={onChange}
        options={field.options || []}
      />
    );
  }

  if (field.type === 'count') {
    return (
      <CountStepperInput
        id={id}
        name={name}
        value={value}
        onChange={onChange}
      />
    );
  }

  if (field.type === 'textarea') {
    const box = {
      id, name, rows: 3, value: value || '', placeholder: field.placeholder || '', onChange: (event) => onChange(event.target.value),
    };
    const noDictationProps = noDictationInputProps(field);
    if (noDictationProps['data-no-dictation']) return <Textarea density="touch" {...box} {...noDictationProps} />;
    return <DictationTextarea {...box} photos={photos} dictationContext={dictationContext} onDictate={(text) => onChange(appendDictation(value, text))} />;
  }

  const isDateOrTime = field.type === 'date' || field.type === 'time';
  const noDictationProps = noDictationInputProps(field);
  const suppressDictation = Boolean(noDictationProps['data-no-dictation']);
  return (
    <div className="relative" data-own-mic="true">
      <Input
        density="touch"
        id={id}
        name={name}
        type={isDateOrTime ? field.type : 'text'}
        value={value || ''}
        onChange={(event) => onChange(event.target.value)}
        placeholder={field.placeholder || ''}
        {...noDictationProps}
        // iOS WebKit gives date/time inputs an intrinsic width that can exceed 100%: without the
        // native appearance the field tracks its container like the text inputs.
        className={cn(isDateOrTime ? 'max-w-full appearance-none' : !suppressDictation && '!pr-12')}
      />
      {!isDateOrTime && !suppressDictation && (
        <div className={cn(MIC_SPOT, 'inset-y-0')}>
          <DictationButton {...MIC} dictationContext={dictationContext} onAppend={(text) => onChange(appendDictation(value, text))} />
        </div>
      )}
    </div>
  );
}

// One field of a report form: the heading when a new section starts, the label with an optional button
// beside it, the control, and an optional line below it.
export function ProjectFindingRow({ field, previous, id, action, note, noteError = false, ...control }) {
  return (
    <div className="grid gap-1.5">
      {field.section && field.section !== previous?.section && (
        <h3 className="m-0 mb-1 mt-4 border-0 border-b border-solid border-[var(--border-default,theme(colors.zinc.200))] pb-2 text-16 font-semibold">{field.section}</h3>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* A field named after its section would say it twice. */}
        {field.label !== field.section && <label className="ui-label" htmlFor={id}>{field.label}</label>}
        {action}
      </div>
      <ProjectFindingFieldInput field={field} id={id} name={`findings.${field.key}`} {...control} />
      {note && <p className={cn('m-0', noteError ? 'text-alert-fg' : 'text-ink-secondary')}>{note}</p>}
    </div>
  );
}
