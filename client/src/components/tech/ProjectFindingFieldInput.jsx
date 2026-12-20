import { renderWithDidYouMean } from '../admin/DidYouMean';
import { useMemo, useState } from 'react';
import AddressAutocomplete from '../AddressAutocomplete';
import useCustomerSuggestions from '../../hooks/useCustomerSuggestions';
import { computePretreatChemistry } from '../../lib/termitePretreatRates';
import DictationButton from './DictationButton';

// Append a dictated chunk to an existing field value with a single space.
function appendDictation(current, chunk) {
  const base = String(current || '');
  return base.trim() ? `${base.replace(/\s+$/, '')} ${chunk}` : chunk;
}

/**
 * C3 — the field renderer is shared by four surfaces (admin Jobs page,
 * CreateProjectModal in both themes, and the typed CompletionPanel), so its
 * colors come from a resolved theme instead of hardcoded hexes. Light is the
 * V2 zinc monochrome (the admin default); dark derives from the caller's
 * palette (the tech-portal CreateProjectModal) so dark hosts no longer get
 * light inputs dropped into a dark card. Callers that pass nothing get
 * light — identical treatment for the Jobs page and CompletionPanel.
 */
function resolveFieldTheme(appearance, palette) {
  if (appearance === 'dark' && palette) {
    return {
      inputBg: palette.bg,
      inputBorder: palette.border,
      ink: palette.text,
      muted: palette.muted,
      hairline: palette.border,
      wash: palette.card,
      washSelected: palette.card,
      selectedBg: palette.accent,
      selectedFg: palette.accentText || '#fff',
      popoverBg: palette.card,
      popoverBorder: palette.border,
      popoverShadow: '0 12px 28px rgba(0, 0, 0, 0.45)',
    };
  }
  return {
    inputBg: '#FFFFFF',
    inputBorder: '#D4D4D8',
    ink: '#09090B',
    muted: '#71717A',
    hairline: '#E4E4E7',
    wash: '#FAFAFA',
    washSelected: '#F4F4F5',
    selectedBg: '#09090B',
    selectedFg: '#FFFFFF',
    popoverBg: '#FFFFFF',
    popoverBorder: '#E4E4E7',
    popoverShadow: '0 12px 28px rgba(9, 9, 11, 0.12)',
  };
}

// Same geometry as before (48px touch targets, mobile-first); colors themed.
function themedInputStyle(T) {
  return {
    minHeight: 48,
    border: `1px solid ${T.inputBorder}`,
    borderRadius: 10,
    padding: '12px 14px',
    fontSize: 15,
    fontWeight: 500,
    color: T.ink,
    background: T.inputBg,
    outline: 'none',
  };
}

function themedPopoverStyle(T) {
  return {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 'calc(100% + 6px)',
    zIndex: 30,
    background: T.popoverBg,
    border: `1px solid ${T.popoverBorder}`,
    borderRadius: 12,
    boxShadow: T.popoverShadow,
    maxHeight: 220,
    overflowY: 'auto',
  };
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
  inputStyle,
  products,
  fallbackOptions,
  onProductSelect,
  T,
}) {
  const [focused, setFocused] = useState(false);
  const options = useMemo(
    () => buildProductOptions(products, fallbackOptions),
    [products, fallbackOptions],
  );
  const query = String(value || '').trim().toLowerCase();
  const filtered = options
    .filter((option) => !query || option.label.toLowerCase().includes(query) || option.meta.toLowerCase().includes(query))
    .slice(0, 8);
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
    <div style={{ position: 'relative' }} data-own-mic="true">
      <input
        id={id}
        name={name}
        type="text"
        value={value || ''}
        onChange={(event) => handleValueChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        placeholder={placeholder || 'Search products...'}
        autoComplete="off"
        style={{ ...inputStyle, ...themedInputStyle(T) }}
      />
      {showOptions && (
        <div style={themedPopoverStyle(T)}>
          {filtered.map((option, index) => (
            <button
              key={option.value}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault();
                handleValueChange(option.value);
                setFocused(false);
              }}
              style={{
                width: '100%',
                display: 'block',
                textAlign: 'left',
                border: 0,
                borderBottom: index === filtered.length - 1 ? 'none' : `1px solid ${T.hairline}`,
                background: T.popoverBg,
                color: T.ink,
                padding: '11px 14px',
                cursor: 'pointer',
              }}
            >
              <span style={{ display: 'block', fontSize: 14, fontWeight: 500 }}>{option.label}</span>
              {option.meta && (
                <span style={{ display: 'block', marginTop: 2, fontSize: 12, color: T.muted }}>
                  {option.meta}
                </span>
              )}
            </button>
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
function InlineChipsInput({ id, name, value, onChange, options = [], T }) {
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
    <div id={id} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      <input type="hidden" name={name} value={formatMultiSelectValue(selected)} />
      {legacySelections.map((legacy) => (
        <button
          key={`legacy-${legacy}`}
          type="button"
          onClick={() => toggleOption(legacy)}
          aria-label={`Remove legacy value ${legacy}`}
          aria-pressed="true"
          style={{
            minHeight: 38,
            padding: '8px 14px',
            borderRadius: 999,
            border: `1px solid ${T.selectedBg}`,
            background: T.selectedBg,
            color: T.selectedFg,
            fontSize: 14,
            fontWeight: 500,
            cursor: 'pointer',
          }}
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
            style={{
              minHeight: 38,
              padding: '8px 14px',
              borderRadius: 999,
              border: `1px solid ${isSelected ? T.selectedBg : T.inputBorder}`,
              background: isSelected ? T.selectedBg : T.wash,
              color: isSelected ? T.selectedFg : T.ink,
              fontSize: 14,
              fontWeight: 500,
              cursor: 'pointer',
              overflowWrap: 'anywhere',
            }}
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
function CountStepperInput({ id, name, value, onChange, T }) {
  const current = String(value ?? '').trim();
  const n = current === '' ? null : Number(current);
  const setCount = (next) => {
    if (next == null || next < 0) return onChange('');
    onChange(String(Math.min(9999, next)));
  };
  const buttonStyle = {
    width: 48,
    height: 48,
    borderRadius: 10,
    border: `1px solid ${T.inputBorder}`,
    background: T.wash,
    color: T.ink,
    fontSize: 20,
    fontWeight: 500,
    cursor: 'pointer',
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <button type="button" aria-label="Decrease" style={buttonStyle} onClick={() => setCount(n == null ? null : n - 1)}>−</button>
      <input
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
        style={{ ...themedInputStyle(T), width: 88, textAlign: 'center' }}
      />
      <button type="button" aria-label="Increase" style={buttonStyle} onClick={() => setCount(n == null ? 1 : n + 1)}>+</button>
    </div>
  );
}

// optionDisabledReason(option) → string | null: a non-null reason renders the
// unchecked option disabled with the reason as its tooltip (already-checked
// options stay tappable so a stale selection can always be removed).
function MultiSelectInput({ id, name, value, onChange, inputStyle, options = [], T, optionDisabledReason = null }) {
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
    <div style={{ position: 'relative' }}>
      <input type="hidden" name={name} value={formatMultiSelectValue(selected)} />
      <button
        id={id}
        type="button"
        onClick={() => setOpen((current) => !current)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        style={{
          ...inputStyle,
          ...themedInputStyle(T),
          width: '100%',
          minHeight: 48,
          textAlign: 'left',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          cursor: 'pointer',
        }}
      >
        <span style={{ flex: 1, color: selected.length ? T.ink : T.muted, lineHeight: 1.35 }}>
          {selected.length ? selected.join(', ') : 'Select one or more...'}
        </span>
        <span style={{ color: T.muted, fontSize: 12, fontWeight: 500 }}>Select</span>
      </button>
      {open && (
        <div style={{ ...themedPopoverStyle(T), maxHeight: 260, padding: 6 }}>
          {options.map((option) => {
            const checked = selectedSet.has(String(option || '').toLowerCase());
            const disabledReason = !checked && optionDisabledReason
              ? optionDisabledReason(option)
              : null;
            return (
              <button
                key={option}
                type="button"
                disabled={!!disabledReason}
                title={disabledReason || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={disabledReason ? undefined : () => toggleOption(option)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  textAlign: 'left',
                  border: 0,
                  borderRadius: 8,
                  background: checked ? T.washSelected : T.popoverBg,
                  color: T.ink,
                  padding: '10px 10px',
                  cursor: disabledReason ? 'not-allowed' : 'pointer',
                  opacity: disabledReason ? 0.45 : 1,
                  fontSize: 14,
                  fontWeight: checked ? 500 : 400,
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    border: `1px solid ${checked ? T.selectedBg : T.inputBorder}`,
                    background: T.popoverBg,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flex: '0 0 auto',
                  }}
                >
                  {checked && (
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: T.selectedBg,
                        display: 'block',
                      }}
                    />
                  )}
                </span>
                <span>{option}</span>
              </button>
            );
          })}
          {selected.length > 0 && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange('')}
              style={{
                width: '100%',
                marginTop: 4,
                border: `1px solid ${T.hairline}`,
                borderRadius: 8,
                background: T.popoverBg,
                color: T.muted,
                padding: '9px 10px',
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 500,
              }}
            >
              Clear selections
            </button>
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

function CustomerSearchInput({ id, name, value, onChange, placeholder, inputStyle, field, T }) {
  const [focused, setFocused] = useState(false);
  const { results, failed } = useCustomerSuggestions(value, focused);

  return (
    <div style={{ position: 'relative' }} data-own-mic="true">
      <input
        id={id}
        name={name}
        type="text"
        value={value || ''}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        placeholder={placeholder || 'Search customers or type contractor name'}
        autoComplete="off"
        {...noDictationInputProps(field)}
        style={{ ...inputStyle, ...themedInputStyle(T) }}
      />
      {focused && failed && (
        <div role="status" style={{ marginTop: 6, fontSize: 14, color: T.muted }}>Couldn't search customers. Try again.</div>
      )}
      {focused && results.length > 0 && (
        <div style={themedPopoverStyle(T)}>
          {renderWithDidYouMean(results, (customer, index) => {
            const label = customerDisplayName(customer) || 'Customer';
            const meta = customerSearchMeta(customer, field);
            return (
              <button
                key={customer.id || `${label}-${index}`}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  onChange(customerSearchValue(customer, field) || label);
                  setFocused(false);
                }}
                style={{
                  width: '100%',
                  display: 'block',
                  textAlign: 'left',
                  border: 0,
                  borderBottom: index === results.length - 1 ? 'none' : `1px solid ${T.hairline}`,
                  background: T.popoverBg,
                  color: T.ink,
                  padding: '11px 14px',
                  cursor: 'pointer',
                }}
              >
                <span style={{ display: 'block', fontSize: 14, fontWeight: 500 }}>{label}</span>
                {meta && (
                  <span style={{ display: 'block', marginTop: 2, fontSize: 12, color: T.muted }}>
                    {meta}
                  </span>
                )}
              </button>
            );
          })}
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

const CHEMISTRY_INPUTS = ['product_name', 'square_footage', 'linear_feet', 'trench_depth_ft', 'concentration_pct'];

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
function ApplicationsRepeaterInput({ field, id, name, value, onChange, inputStyle, products, palette, appearance, T }) {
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
    <div id={id} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {field.description && (
        <div style={{ fontSize: 12, color: T.muted, lineHeight: 1.5 }}>{field.description}</div>
      )}
      {rows.map((row, index) => {
        const chem = computePretreatChemistry(rowChemistryInputs(row));
        return (
          <div
            key={index}
            style={{
              border: `1px solid ${T.hairline}`,
              borderRadius: 12,
              background: T.wash,
              padding: '12px 14px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 500, color: T.ink }}>
                {itemLabel} {index + indexOffset}
                {row._scheduled_service_label ? (
                  <span style={{ marginLeft: 7, color: T.muted, fontSize: 11, fontWeight: 500 }}>
                    Scheduled · {row._scheduled_service_label}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => removeRow(index)}
                style={{
                  border: `1px solid ${T.hairline}`,
                  borderRadius: 8,
                  background: T.popoverBg,
                  color: T.muted,
                  fontSize: 12,
                  fontWeight: 500,
                  padding: '6px 10px',
                  cursor: 'pointer',
                }}
              >
                Remove
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {subFields.map((subField) => {
                return (
                  <div key={subField.key}>
                    <label
                      htmlFor={`${id}-${index}-${subField.key}`}
                      style={{ display: 'block', fontSize: 12, fontWeight: 500, color: T.ink, marginBottom: 6 }}
                    >
                      {subField.label}
                    </label>
                    <ProjectFindingFieldInput
                      field={subField}
                      id={`${id}-${index}-${subField.key}`}
                      name={`${name}[${index}].${subField.key}`}
                      value={row[subField.key] || ''}
                      onChange={(nextValue) => updateRow(index, subField.key, nextValue)}
                      inputStyle={inputStyle}
                      products={products}
                      onProductSelect={(change) => handleRowProductSelect(index, change)}
                      palette={palette}
                      appearance={appearance}
                    />
                    {subField.key === 'product_name' && chem.status === 'not_applicable' && chem.note && (
                      <div style={{ fontSize: 11, color: T.muted, marginTop: 6 }}>{chem.note}</div>
                    )}
                    {subField.key === 'concentration_pct' && chem.status === 'ok' && (
                      <div style={{ fontSize: 11, color: T.muted, marginTop: 6 }}>
                        Auto-filled with the label&apos;s standard pre-construction dilution — overtype to record a different labeled rate.
                      </div>
                    )}
                    {subField.key === 'gallons_applied' && chem.status === 'ok' && chem.note && (
                      <div style={{ fontSize: 11, color: T.muted, marginTop: 6 }}>
                        Auto-calculated: {chem.note}.
                      </div>
                    )}
                    {(subField.key === 'concentration_pct' || subField.key === 'gallons_applied') && chem.status === 'not_applicable' && (
                      <div style={{ fontSize: 11, color: T.muted, marginTop: 6 }}>
                        Not applicable for this product — kept blank on the certificate.
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      <button
        type="button"
        onClick={addRow}
        style={{
          border: `1px dashed ${T.inputBorder}`,
          borderRadius: 10,
          background: T.popoverBg,
          color: T.ink,
          fontSize: 14,
          fontWeight: 500,
          padding: '12px 14px',
          cursor: 'pointer',
          textAlign: 'center',
        }}
      >
        + {field.addLabel || `Add ${itemLabel.toLowerCase()}`}
      </button>
    </div>
  );
}

export default function ProjectFindingFieldInput({
  field,
  id,
  name,
  value,
  onChange,
  inputStyle,
  products = [],
  onProductSelect,
  palette,
  appearance = 'light',
  optionDisabledReason = null,
  // { customerId, serviceId } of the record these findings belong to: the
  // field's mic sends it so server dictation spells that customer's name.
  dictationContext,
}) {
  const T = resolveFieldTheme(appearance, palette);
  if (field.type === 'applications') {
    return (
      <ApplicationsRepeaterInput
        field={field}
        id={id}
        name={name}
        value={value}
        onChange={onChange}
        inputStyle={inputStyle}
        products={products}
        palette={palette}
        appearance={appearance}
        T={T}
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
        style={{ ...inputStyle, ...themedInputStyle(T) }}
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
        inputStyle={inputStyle}
        products={products}
        fallbackOptions={field.options || []}
        onProductSelect={onProductSelect}
        T={T}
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
        inputStyle={inputStyle}
        field={field}
        T={T}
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
      <select
        id={id}
        name={name}
        value={value || ''}
        onChange={(event) => onChange(event.target.value)}
        style={{ ...inputStyle, ...themedInputStyle(T) }}
      >
        <option value="">Select...</option>
        {!hasCurrentOption && (
          <option value={currentValue}>{currentValue}</option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }

  if (field.type === 'multi_select') {
    return (
      <MultiSelectInput
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        inputStyle={inputStyle}
        options={field.options || []}
        T={T}
        optionDisabledReason={optionDisabledReason}
      />
    );
  }

  if (field.type === 'chips') {
    return (
      <InlineChipsInput
        id={id}
        name={name}
        value={value || ''}
        onChange={onChange}
        options={field.options || []}
        T={T}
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
        T={T}
      />
    );
  }

  if (field.type === 'textarea') {
    const noDictationProps = noDictationInputProps(field);
    const suppressDictation = Boolean(noDictationProps['data-no-dictation']);
    return (
      <div style={{ position: 'relative' }}>
        <textarea
          id={id}
          name={name}
          value={value || ''}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder || ''}
          rows={3}
          data-own-mic={suppressDictation ? undefined : 'true'}
          {...noDictationProps}
          style={{
            ...inputStyle,
            ...themedInputStyle(T),
            resize: 'vertical',
            minHeight: 92,
            ...(suppressDictation ? {} : { paddingRight: 44 }),
          }}
        />
        {!suppressDictation && (
          <div style={{ position: 'absolute', right: 8, bottom: 8 }}>
            <DictationButton palette={palette} dictationContext={dictationContext} onAppend={(text) => onChange(appendDictation(value, text))} />
          </div>
        )}
      </div>
    );
  }

  const isDateOrTime = field.type === 'date' || field.type === 'time';
  const noDictationProps = noDictationInputProps(field);
  const suppressDictation = Boolean(noDictationProps['data-no-dictation']);
  // iOS WebKit gives date/time inputs an intrinsic shadow-DOM width that can
  // exceed width:100% — clamp it and drop the native appearance so the field
  // tracks the container like the sibling text inputs (same treatment the
  // project-date input in CreateProjectModal already carries).
  const dateOrTimeClamp = isDateOrTime
    ? { WebkitAppearance: 'none', appearance: 'none', minWidth: 0, maxWidth: '100%' }
    : {};
  return (
    <div style={{ position: 'relative' }} data-own-mic="true">
      <input
        id={id}
        name={name}
        type={isDateOrTime ? field.type : 'text'}
        value={value || ''}
        onChange={(event) => onChange(event.target.value)}
        placeholder={field.placeholder || ''}
        {...noDictationProps}
        style={{
          ...inputStyle,
          ...themedInputStyle(T),
          ...dateOrTimeClamp,
          ...((isDateOrTime || suppressDictation) ? {} : { paddingRight: 44 }),
        }}
      />
      {!isDateOrTime && !suppressDictation && (
        <div style={{ position: 'absolute', right: 7, top: '50%', transform: 'translateY(-50%)' }}>
          <DictationButton palette={palette} dictationContext={dictationContext} onAppend={(text) => onChange(appendDictation(value, text))} />
        </div>
      )}
    </div>
  );
}
