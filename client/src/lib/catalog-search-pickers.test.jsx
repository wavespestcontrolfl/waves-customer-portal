// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rankDiscounts } from './catalog-search';
import { rankProducts } from './fast-complete-products';
import MobileServicePickerSheet from '../components/schedule/MobileServicePickerSheet';
import MobileItemDiscountPickerSheet from '../components/schedule/MobileItemDiscountPickerSheet';
import MobileServiceLibrary from '../components/admin/MobileServiceLibrary';
import { ServicePickerSubtitle, TermiteInspectionHint } from '../components/schedule/ServiceSearchResults';

vi.mock('../hooks/useStaffRole', () => ({
  useStaffRole: () => 'admin',
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SAMPLE_SERVICES = [
  {
    id: 'svc-bond',
    service_key: 'termite_bond_10yr',
    name: 'Termite Bond Service (10-Year Term)',
    short_name: '10-Yr Bond',
    category: 'termite',
    description: 'Includes annual termite inspection and retreatment coverage.',
    base_price: '299.00',
    pricing_type: 'fixed',
    sort_order: 1,
    is_active: true,
  },
  {
    id: 'svc-wdo',
    service_key: 'wdo_inspection',
    name: 'WDO Inspection',
    short_name: 'WDO',
    category: 'termite',
    description: 'FDACS Form 13645 wood-destroying organism inspection report.',
    base_price: '125.00',
    pricing_type: 'fixed',
    sort_order: 5,
    is_active: true,
  },
  {
    id: 'svc-lawn-bi',
    service_key: 'lawn_care_bimonthly',
    name: 'Bi-Monthly Lawn Care',
    short_name: 'Lawn Bi-Mo',
    category: 'lawn_care',
    subcategory: 'Recurring Turf',
    description: 'Regular fertilization and weed control.',
    base_price: '99.00',
    pricing_type: 'fixed',
    sort_order: 2,
    is_active: true,
  },
  {
    id: 'svc-pest',
    service_key: 'general_pest_bi_monthly',
    name: 'Bi-Monthly Pest Control',
    short_name: 'Pest Bi-Mo',
    category: 'pest_control',
    subcategory: 'Recurring Pest',
    description: 'Exterior perimeter treatment for ants, spiders, and roaches.',
    base_price: '89.00',
    pricing_type: 'fixed',
    sort_order: 3,
    is_active: true,
  },
];

describe('PR 1b catalog search helpers', () => {
  it('ranks discounts with multi-word token-AND and title priority', () => {
    const discounts = [
      { id: 'd1', name: 'Annual Prepay', description: 'WaveGuard member 10% prepay', promo_code: 'PREPAY10', discount_type: 'percentage', amount: 10 },
      { id: 'd2', name: 'WaveGuard Gold 15% Off', description: 'Member tier discount', promo_code: 'WGGOLD', discount_type: 'percentage', amount: 15 },
      { id: 'd3', name: 'Senior Citizen 5%', description: 'General discount', discount_type: 'percentage', amount: 5 },
    ];

    expect(rankDiscounts(discounts, 'wave gold').map((d) => d.id)).toEqual(['d2']);
    expect(rankDiscounts(discounts, 'wave\u200B member').map((d) => d.id)).toEqual(['d2', 'd1']);
    expect(rankDiscounts(discounts, 'wggold').map((d) => d.id)).toEqual(['d2']);
    expect(rankDiscounts(discounts, '').map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);
  });

  it('preserves explicit $ currency and % percentage units on equal-valued discount presets', () => {
    const formatAmount = (d) => (
      d.discount_type === 'percentage'
        ? `${Number(d.amount).toFixed(0)}%`
        : `−$${Number(d.amount).toFixed(2)}`
    );
    const presets = [
      { id: 'pct-15', name: 'Spring 15% Off', discount_type: 'percentage', amount: 15 },
      { id: 'pct-15-unnamed', name: 'Loyalty Tier', discount_type: 'percentage', amount: 15 },
      { id: 'fix-150', name: 'Commercial $150 Off', discount_type: 'fixed_amount', amount: 150 },
      { id: 'fix-15', name: 'Neighbor $15 Off', discount_type: 'fixed_amount', amount: 15 },
      { id: 'fix-15-unnamed', name: 'Service Credit', discount_type: 'fixed_amount', amount: 15 },
      { id: 'fix-1250-unnamed', name: 'Adjustment Credit', discount_type: 'fixed_amount', amount: 12.5 },
      { id: 'fix-50', name: 'Promo $50 Off', discount_type: 'fixed_amount', amount: 50 },
    ];

    expect(rankDiscounts(presets, '$15', formatAmount).map((d) => d.id)).toEqual([
      'fix-15',
      'fix-15-unnamed',
      'fix-150',
    ]);
    expect(rankDiscounts(presets, '$15.00', formatAmount).map((d) => d.id)).toEqual([
      'fix-15',
      'fix-15-unnamed',
    ]);
    // Bare decimal query without $ or % still matches an unnamed formatted fixed discount
    expect(rankDiscounts(presets, '12.50', formatAmount).map((d) => d.id)).toEqual([
      'fix-1250-unnamed',
    ]);
    expect(rankDiscounts(presets, '12.5', formatAmount).map((d) => d.id)).toEqual([
      'fix-1250-unnamed',
    ]);
    expect(rankDiscounts(presets, '12.50').map((d) => d.id)).toEqual([
      'fix-1250-unnamed',
    ]);
    // Stored fractional percentage wins over a mobile formatter that rounds to whole numbers
    const fractionalPresets = [
      { id: 'pct-125', name: 'Loyalty', discount_type: 'percentage', amount: 12.5 },
      { id: 'pct-13', name: 'Holiday', discount_type: 'percentage', amount: 13 },
      { id: 'custom-pct', name: 'Custom Tier', discount_type: 'variable_percentage', amount: 10 },
    ];
    const mobileRoundedFormatter = (d) => (
      d.discount_type === 'variable_percentage' ? 'custom %' : `${Number(d.amount || 0).toFixed(0)}%`
    );
    expect(rankDiscounts(fractionalPresets, '12.5%', mobileRoundedFormatter).map((d) => d.id)).toEqual(['pct-125']);
    expect(rankDiscounts(fractionalPresets, '13%', mobileRoundedFormatter).map((d) => d.id)).toEqual(['pct-13']);
    expect(rankDiscounts(fractionalPresets, 'custom %', mobileRoundedFormatter).map((d) => d.id)).toEqual(['custom-pct']);
    // Promo code ending in digits does not steal the $ from the stored discount amount
    const promoWithAmount = [
      { id: 'save10-15', name: 'Spring Credit', promo_code: 'SAVE10', discount_type: 'fixed_amount', amount: 15 },
    ];
    expect(rankDiscounts(promoWithAmount, '$15').map((d) => d.id)).toEqual(['save10-15']);
    expect(rankDiscounts(promoWithAmount, '$10')).toEqual([]);
    expect(rankDiscounts(presets, '15%', formatAmount).map((d) => d.id)).toEqual([
      'pct-15',
      'pct-15-unnamed',
    ]);
    // Without formatLabel, fallback synthesizes unit from discount_type + amount
    expect(rankDiscounts(presets, '$15').map((d) => d.id)).toEqual([
      'fix-15',
      'fix-15-unnamed',
      'fix-150',
    ]);
    expect(rankDiscounts(presets, '15%').map((d) => d.id)).toEqual([
      'pct-15',
      'pct-15-unnamed',
    ]);
    // Plain number without unit matches both fixed and percentage presets, exact amount first
    expect(rankDiscounts(presets, '15', formatAmount).map((d) => d.id)).toEqual([
      'pct-15',
      'fix-15',
      'pct-15-unnamed',
      'fix-15-unnamed',
      'fix-150',
    ]);
    // Thousands separators in currency amounts match stored values and formatted titles
    const largePresets = [
      { id: 'big-stored', name: 'Commercial Contract Credit', discount_type: 'fixed_amount', amount: 1500 },
      { id: 'big-titled', name: 'Annual $1,500 Bundle Credit', discount_type: 'fixed_amount', amount: 1500 },
    ];
    expect(rankDiscounts(largePresets, '$1,500', formatAmount).map((d) => d.id)).toEqual([
      'big-titled',
      'big-stored',
    ]);
    expect(rankDiscounts(largePresets, '$1500', formatAmount).map((d) => d.id)).toEqual([
      'big-titled',
      'big-stored',
    ]);
  });

  it('ranks products with multi-word token-AND across name, display_name, ingredient, and category', () => {
    const products = [
      { id: 'p1', name: 'Arena 50 WDG', display_name: 'Arena WDG', active_ingredient: 'Clothianidin 50%', category: 'insecticide' },
      { id: 'p2', name: 'Arena 0.25 Granules', display_name: 'Arena Granular', active_ingredient: 'Clothianidin 0.25%', category: 'insecticide' },
      { id: 'p3', name: 'Termidor SC', display_name: 'Termidor', active_ingredient: 'Fipronil 9.1%', category: 'termiticide' },
      { id: 'p4', name: 'Bifen I/T', display_name: 'Bifenthrin 7.9%', active_ingredient: 'Bifenthrin', category: 'insecticide' },
      { id: 'p4b', name: 'Bifen XTS', display_name: 'Bifenthrin 25.1%', active_ingredient: 'Bifenthrin', category: 'insecticide' },
      { id: 'p5', name: 'Concentrate 25.0% EC', display_name: 'High Strength 25.0%', active_ingredient: 'Clothianidin 25.0%', category: 'insecticide' },
      { id: 'p6', name: 'Blend 10.25% SC', display_name: 'Blend SC', active_ingredient: 'Active 10.25%', category: 'insecticide' },
      { id: 'p7', name: 'Potash 0-0-5 Fertilizer', display_name: '0-0-5 Potash', active_ingredient: 'Potassium 0-0-5', category: 'fertilizer' },
      { id: 'p8', name: 'Starter 5-0-0 Fertilizer', display_name: '5-0-0 Nitrogen', active_ingredient: 'Nitrogen 5-0-0', category: 'fertilizer' },
      { id: 'p9', name: 'Turf 10-0-5 Fertilizer', display_name: '10-0-5 Turf', active_ingredient: 'Blend 10-0-5', category: 'fertilizer' },
      { id: 'p10', name: 'K-Flow 0-0-25 Liquid Potash', display_name: '0-0-25 Potash', active_ingredient: 'Potassium 0-0-25', category: 'fertilizer' },
      { id: 'p11', name: 'Micro 0-0-2 Trace Blend', display_name: '0-0-2 Micro', active_ingredient: 'Potassium 0-0-2', category: 'fertilizer' },
    ];

    expect(rankProducts(products, 'arena wdg').map((p) => p.id)).toEqual(['p1']);
    expect(rankProducts(products, 'fipronil termiticide').map((p) => p.id)).toEqual(['p3']);
    expect(rankProducts(products, 'bifen 7.9').map((p) => p.id)).toEqual(['p4']);
    expect(rankProducts(products, 'Bifen I/T').map((p) => p.id)).toEqual(['p4']);
    expect(rankProducts(products, 'arena').map((p) => p.id)).toEqual(['p2', 'p1']);
    // Decimal concentrations stay intact: 0.25% does not match 25.0% or 10.25%
    expect(rankProducts(products, '0.25%').map((p) => p.id)).toEqual(['p2']);
    expect(rankProducts(products, '.25%').map((p) => p.id)).toEqual(['p2']);
    expect(rankProducts(products, '0.25').map((p) => p.id)).toEqual(['p2']);
    expect(rankProducts(products, '25.0%').map((p) => p.id)).toEqual(['p5']);
    expect(rankProducts(products, '25%').map((p) => p.id)).toEqual(['p5']);
    expect(rankProducts(products, '10.25%').map((p) => p.id)).toEqual(['p6']);
    // N-P-K fertilizer grades stay intact in exact nutrient order (including en-dash / spaced paste)
    expect(rankProducts(products, '0-0-5').map((p) => p.id)).toEqual(['p7']);
    expect(rankProducts(products, '0\u20130\u20135').map((p) => p.id)).toEqual(['p7']);
    expect(rankProducts(products, '0 - 0 - 5').map((p) => p.id)).toEqual(['p7']);
    expect(rankProducts(products, '5-0-0').map((p) => p.id)).toEqual(['p8']);
    expect(rankProducts(products, '10-0-5').map((p) => p.id)).toEqual(['p9']);
    // Typing a grade prefix keeps longer matching grades visible while ranking exact grades first
    expect(rankProducts(products, '0-0-2').map((p) => p.id)).toEqual(['p11', 'p10']);
    expect(rankProducts(products, '0-0-25').map((p) => p.id)).toEqual(['p10']);
  });
});

describe('MobileServicePickerSheet multi-word & WDO alias search', () => {
  it('shows WDO Inspection with Paid Form 13645 subtitle + member hint and hides description-only bond noise', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ services: SAMPLE_SERVICES }) })),
    );
    render(<MobileServicePickerSheet desktopVisible onClose={() => {}} onSelect={() => {}} />);
    await screen.findByText('WDO Inspection');

    const input = screen.getByRole('searchbox', { name: 'Search' });
    expect(input).not.toHaveAttribute('placeholder');
    fireEvent.change(input, { target: { value: 'termite insp' } });

    expect(screen.getByText('WDO Inspection')).toBeInTheDocument();
    expect(screen.getByText('Paid · Real Estate Form 13645')).toBeInTheDocument();
    expect(screen.getByTestId('member-termite-inspection-hint')).toHaveTextContent(
      /WaveGuard member free annual termite inspection/i,
    );
    expect(screen.queryByText('Termite Bond Service (10-Year Term)')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'lawn bimonthly' } });
    expect(screen.getByText('Bi-Monthly Lawn Care')).toBeInTheDocument();
    expect(screen.queryByText('WDO Inspection')).not.toBeInTheDocument();
  });
});

describe('MobileItemDiscountPickerSheet multi-word search', () => {
  it('matches non-adjacent words in discount names', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ([
          { id: 'disc-1', name: 'WaveGuard Gold 15% Off', discount_type: 'percentage', amount: 15, is_active: true, show_in_invoices: true },
          { id: 'disc-2', name: 'New Neighbor $25 Off', discount_type: 'fixed_amount', amount: 25, is_active: true, show_in_invoices: true },
          { id: 'disc-3', name: 'Loyalty', discount_type: 'percentage', amount: 12.5, is_active: true, show_in_invoices: true },
        ]),
      })),
    );
    render(<MobileItemDiscountPickerSheet desktopVisible onClose={() => {}} onSelect={() => {}} />);
    await screen.findByText('WaveGuard Gold 15% Off');

    const input = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.change(input, { target: { value: 'wave 15' } });
    expect(screen.getByText('WaveGuard Gold 15% Off')).toBeInTheDocument();
    expect(screen.queryByText('New Neighbor $25 Off')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '12.5%' } });
    expect(screen.getByText('Loyalty')).toBeInTheDocument();
    expect(screen.getByText('12.5%')).toBeInTheDocument();
    expect(screen.queryByText('13%')).not.toBeInTheDocument();
  });
});

describe('MobileServiceLibrary multi-word search across views', () => {
  it('matches multi-word queries and aliases in All Services and Categories', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ services: SAMPLE_SERVICES }) })),
    );
    render(<MobileServiceLibrary initialView="services" />);
    await screen.findByText('WDO Inspection');

    const input = screen.getByRole('searchbox', { name: 'Search All Services' });
    fireEvent.change(input, { target: { value: 'termite letter' } });
    expect(screen.getByText('WDO Inspection')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'pest bimonthly' } });
    expect(screen.getByText('Bi-Monthly Pest Control')).toBeInTheDocument();
    expect(screen.queryByText('Bi-Monthly Lawn Care')).not.toBeInTheDocument();

    cleanup();
    render(<MobileServiceLibrary initialView="categories" />);
    await screen.findByRole('heading', { name: 'Categories' });
    await waitFor(() => expect(screen.getByText(/Recurring Turf|Lawn Care/i)).toBeInTheDocument());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search Categories' }), {
      target: { value: 'recurring turf' },
    });
    expect(screen.getByText(/Lawn Care/i)).toBeInTheDocument();
    expect(screen.queryByText(/Pest Control/i)).not.toBeInTheDocument();
  });
});

describe('ServicePickerSubtitle and TermiteInspectionHint', () => {
  it('renders Paid Form 13645 subtitle for WDO and WaveGuard member termite inspection note', () => {
    render(
      <div>
        <ServicePickerSubtitle service={SAMPLE_SERVICES[1]} />
        <ServicePickerSubtitle service={SAMPLE_SERVICES[0]} />
        <TermiteInspectionHint query="termite insp" />
      </div>,
    );
    expect(screen.getByText('Paid · Real Estate Form 13645')).toBeInTheDocument();
    expect(screen.getByTestId('member-termite-inspection-hint')).toHaveTextContent(
      /WaveGuard member free annual termite inspection/i,
    );
  });

  it('hides the termite inspection hint while loading or on error', () => {
    const { rerender } = render(<TermiteInspectionHint query="termite insp" loading />);
    expect(screen.queryByTestId('member-termite-inspection-hint')).not.toBeInTheDocument();
    rerender(<TermiteInspectionHint query="termite insp" error="unavailable" />);
    expect(screen.queryByTestId('member-termite-inspection-hint')).not.toBeInTheDocument();
  });
});
