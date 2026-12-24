// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechFieldReferencePage from './TechFieldReferencePage';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="loc">{location.pathname}{location.search}</output>;
}

function renderPage(entry = '/admin/today/reference?visit=stop-1') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/today/reference" element={<TechFieldReferencePage />} />
        <Route path="/admin/today/tools" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const SAMPLE_PAYLOAD = {
  articles: [
    {
      id: 'kb-1',
      title: 'Rodent Callback SOP',
      category: 'operations',
      summary: 'Inspect attic first.',
      content: 'Seal all exterior gaps over 1/4 inch.',
      tags: ['rodent'],
    },
  ],
  protocols: [
    {
      id: 'area_addon',
      title: 'Area Add-On Treatments',
      category: 'area_addon',
      notes: ['Apply over the sold area only'],
      safetyRules: ['Keep away from blooms'],
      visits: [{
        visit: 3,
        month: 'Any',
        visitType: 'Fire ant yard (one-time add-on)',
        productHints: ['Topchoice Granular Insecticide'],
        primary: 'Broadcast the granules over the lawn.',
        mixRates: [
          { product: 'LESCO Crosscheck Plus', where: 'Exterior perimeter band', perGallon: { amount: 0.625, unit: 'fl oz' }, sprayers: ['flowzone_4_gal'], sprayVolume: '1.5 gal per 1,000 sq ft' },
          { product: 'Termidor Foam', where: 'Active void', dose: 'Ready-to-use dry foam: 5 to 10 sec per void' },
        ],
        labelFacts: {
          rate: '2 lb per 1,000 sq ft',
          limit: 'Once per 12 months.',
          safety: 'Restricted-use product: only a certified applicator applies it.',
        },
      }],
    },
  ],
  products: [
    {
      id: 'p-1',
      name: 'Demand CS',
      activeIngredient: 'Lambda-cyhalothrin',
      moaGroup: '3A',
      signalWord: 'Caution',
      defaultRate: '0.2-0.8',
      defaultUnit: 'fl_oz/gal',
      rateNote: null,
      reentry: 'Until sprays have dried',
      restrictedUse: false,
    },
    {
      id: 'p-2',
      name: 'Unverified Product',
      activeIngredient: 'Sample AI',
      defaultRate: null,
      defaultUnit: null,
      rateNote: 'Check product label for current application rate.',
      restrictedUse: true,
    },
  ],
  species: [
    {
      id: 'german-cockroach',
      title: 'German Cockroach (Blattella germanica)',
      category: 'pests',
      verdict: 'Treat',
      safetyLine: 'Sanitation plus gel bait.',
      whatItMeans: 'Indoor kitchen pest.',
      traits: ['Two dark stripes behind head'],
      techNotes: 'Use IGR plus rotation gel bait.',
    },
  ],
};

const GLANCE_CATALOG = {
  lawn: { tracks: [{ key: 'st_augustine', name: 'St. Augustine Lawn Care Protocol', visits: 12 }] },
  programs: [{ key: 'pest', name: 'Pest Control Protocol', visits: 2 }],
};

const GLANCE_PEST = {
  name: 'Pest Control Protocol',
  safety_rules: ['Keep sprays off blooming plants.'],
  notes: [],
  visits: [
    {
      visit: 1,
      month: 'Any',
      visit_type: 'General pest visit',
      primary: 'Apply exterior perimeter band.',
      mixRates: [{ product: 'Synthetic Perimeter', where: 'Outside', perGallon: { amount: 0.625, unit: 'fl oz' }, sprayers: ['bg_1_gal', 'flowzone_4_gal'] }],
    },
    {
      visit: 3,
      month: 'Any',
      visit_type: 'Ant service',
      primary: 'Place ant gel along trails.',
      mixRates: [{ product: 'Synthetic Ant Gel', where: 'Trails', dose: '0.1 to 1 g per spot' }],
    },
  ],
};

function referenceFetchImpl(refPayload = SAMPLE_PAYLOAD) {
  return async (url) => {
    const target = String(url);
    if (target.includes('/api/admin/protocols/programs?services=1')) return { ok: true, json: async () => ({ services: [{ id: 'svc-pest', name: 'Pest service', category: 'pest_control', programKey: 'pest', available: true }] }) };
    if (target.endsWith('/api/admin/protocols/programs')) return { ok: true, json: async () => GLANCE_CATALOG };
    if (target.includes('/api/admin/protocols/programs?program=pest')) return { ok: true, json: async () => ({ program: GLANCE_PEST, viewerRole: 'technician' }) };
    return { ok: true, json: async () => refPayload };
  };
}

describe('TechFieldReferencePage', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
    vi.stubGlobal('fetch', vi.fn(referenceFetchImpl()));
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('loads all 4 reference sections, filters by section and search, and expands label details', async () => {
    renderPage();

    expect(await screen.findByText('Rodent Callback SOP')).toBeInTheDocument();
    expect(screen.getByText('Area Add-On Treatments')).toBeInTheDocument();
    expect(screen.getByText('Demand CS')).toBeInTheDocument();
    expect(screen.getByText(/German Cockroach/)).toBeInTheDocument();

    // Sections are one swipe row of words, the same as every admin page.
    const sections = screen.getByRole('navigation', { name: 'Reference sections' });
    expect(within(sections).getAllByRole('button').map((b) => b.textContent)).toEqual(['All', 'Guides', 'Protocols', 'Products', 'Pest ID', 'Mix safety']);
    expect(within(sections).getByRole('button', { name: 'All' })).toHaveAttribute('aria-current', 'page');
    expect(within(sections).getByRole('button', { name: 'Products' })).not.toHaveAttribute('aria-current');

    // Expanding a protocol shows visitType, productHints, and labelFacts
    fireEvent.click(screen.getByRole('button', { name: /Area Add-On Treatments/ }));
    expect(screen.getByText(/Fire ant yard/i)).toBeInTheDocument();
    expect(screen.getByText(/Topchoice Granular Insecticide/)).toBeInTheDocument();
    expect(screen.getByText(/Once per 12 months/i)).toBeInTheDocument();
    expect(screen.getByText(/only a certified applicator applies it/i)).toBeInTheDocument();
    expect(screen.getByText(/Mix & Dosing/)).toBeInTheDocument();
    expect(screen.getByText(/FlowZone 4 gal: 2\.5 fl oz/)).toBeInTheDocument();
    expect(screen.getByText(/Ready-to-use dry foam: 5 to 10 sec per void/)).toBeInTheDocument();
    const moreResults = screen.getByRole('region', { name: 'More results' });
    expect(within(moreResults).queryByText(/\bmL\b/i)).not.toBeInTheDocument();

    // Filter to Products and check verified vs withheld label rate
    fireEvent.click(screen.getByRole('button', { name: 'Products' }));
    expect(screen.queryByText('Rodent Callback SOP')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Demand CS/ }));
    expect(screen.getByText(/0\.2-0\.8 fl_oz\/gal/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Unverified Product/ }));
    expect(screen.getByText(/Check product label for current application rate/i)).toBeInTheDocument();
    expect(screen.getByText(/Restricted Use Pesticide/i)).toBeInTheDocument();

    // Search filters live
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search protocols' }), {
      target: { value: 'german' },
    });
    expect(screen.getByText(/German Cockroach/)).toBeInTheDocument();
    expect(screen.queryByText('Demand CS')).not.toBeInTheDocument();
  });

  it('shows a retryable error on load failure and recovers on retry', async () => {
    let refAttempt = 0;
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/api/tech/knowledge/reference')) {
        refAttempt += 1;
        if (refAttempt === 1) return { ok: false, status: 503 };
        return { ok: true, json: async () => SAMPLE_PAYLOAD };
      }
      return referenceFetchImpl()(url);
    });

    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Demand CS')).toBeInTheDocument();
  });

  it('renders the deep-linked glance card from stop params while preserving Tools return visit', async () => {
    renderPage('/admin/today/reference?visit=stop-99&program=pest&card=3');
    expect(await screen.findByRole('heading', { name: 'Protocols' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Ant service' })).toBeInTheDocument();
    expect(screen.getByTestId('glance-direct-dose')).toHaveTextContent('0.1 to 1 g per spot');
    expect(screen.getByRole('heading', { name: 'More results' })).toBeInTheDocument();
  });

  it('keeps the shared search input working for More results even when the protocol catalog fails', async () => {
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/api/admin/protocols/programs')) return { ok: false, status: 503 };
      return { ok: true, json: async () => SAMPLE_PAYLOAD };
    });
    renderPage();
    expect(await screen.findByText('Demand CS')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not load protocols/i);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search protocols' }), {
      target: { value: 'german' },
    });
    expect(screen.getByText(/German Cockroach/)).toBeInTheDocument();
    expect(screen.queryByText('Demand CS')).not.toBeInTheDocument();
  });

  it('navigates back to Tools while preserving ?visit= context', async () => {
    renderPage('/admin/today/reference?visit=stop-99');
    await screen.findByText('Demand CS');
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
    expect(screen.getByTestId('loc')).toHaveTextContent('/admin/today/tools?visit=stop-99');
  });

  it('shows spreader dial settings on granular products and protocol mix rows', async () => {
    const withSpreader = {
      ...SAMPLE_PAYLOAD,
      protocols: [{
        ...SAMPLE_PAYLOAD.protocols[0],
        visits: [{
          ...SAMPLE_PAYLOAD.protocols[0].visits[0],
          mixRates: [
            ...SAMPLE_PAYLOAD.protocols[0].visits[0].mixRates,
            {
              product: 'Topchoice Granular Insecticide',
              dose: '2 lb per 1,000 sq ft',
              spreader: { text: 'Spreader: LESCO #8, start number. Weigh test at first use.' },
            },
          ],
        }],
      }],
      products: [
        ...SAMPLE_PAYLOAD.products,
        {
          id: 'p-gran',
          name: 'LESCO 10-0-22',
          activeIngredient: '10-0-22',
          defaultRate: null,
          defaultUnit: null,
          rateNote: 'Check product label for current application rate.',
          restrictedUse: false,
          spreader: {
            spreader: 'LESCO rotary',
            rows: [{ lbPer1000: 4.5, setting: 12, settingLabel: '#12', basis: 'tested', basisLabel: 'Field tested', testedBy: 'Adam' }],
            weighTestOnly: null,
            noNumber: null,
            handheldRule: 'LESCO 5 lb handheld uses a 1-5 dial.',
          },
        },
      ],
    };
    fetch.mockImplementation(referenceFetchImpl(withSpreader));

    renderPage();
    expect(await screen.findByText('LESCO 10-0-22')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Area Add-On Treatments/ }));
    expect(screen.getByText(/Spreader: LESCO #8, start number/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Products' }));
    fireEvent.click(screen.getByRole('button', { name: /LESCO 10-0-22/ }));
    expect(screen.getByText(/Spreader Dial Settings \(LESCO rotary\)/)).toBeInTheDocument();
    expect(screen.getByText('#12')).toBeInTheDocument();
    expect(screen.getByText('Field tested')).toBeInTheDocument();
    expect(screen.getByText(/Tested by Adam/)).toBeInTheDocument();
  });

  it('opens Mix safety tab, renders rules and guardrails, checks pairs, and handles unknown and failed checks safely', async () => {
    const MIX_RULES_PAYLOAD = {
      rules: [
        {
          id: 'r-1',
          productAName: 'Celsius WG',
          productBName: null,
          groupB: 'fertilizer',
          verdict: 'never',
          reason: 'Do not tank mix Celsius with fertilizer.',
          jarTestRequired: false,
        },
      ],
      products: [
        { id: 'prod-a', name: 'Celsius WG' },
        { id: 'prod-b', name: 'LESCO 12-0-0 Iron Plus' },
        { id: 'prod-c', name: 'Certainty Turf Herbicide' },
      ],
      groups: [{ key: 'fertilizer', label: 'Fertilizer' }],
    };

    let failCheck = false;
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/api/admin/product-mix-rules/check')) {
        if (failCheck) return { ok: false, status: 500 };
        return {
          ok: true,
          json: async () => ({
            pairs: [
              {
                productAId: 'prod-a',
                productAName: 'Celsius WG',
                productBId: 'prod-b',
                productBName: 'LESCO 12-0-0 Iron Plus',
                verdict: 'never',
                reason: 'Do not tank mix Celsius with fertilizer.',
                jarTestRequired: false,
                entries: [
                  { verdict: 'never', reason: 'Do not tank mix Celsius with fertilizer.' },
                  { verdict: 'caution', reason: 'LESCO 12-0-0 Iron Plus label: avoid alkaline mixes.' },
                ],
              },
              {
                productAId: 'prod-b',
                productAName: 'LESCO 12-0-0 Iron Plus',
                productBId: 'prod-c',
                productBName: 'Certainty Turf Herbicide',
                verdict: 'unknown',
                reason: 'No rule on file.',
                jarTestRequired: false,
              },
            ],
          }),
        };
      }
      if (String(url).includes('/api/admin/product-mix-rules')) {
        return { ok: true, json: async () => MIX_RULES_PAYLOAD };
      }
      return referenceFetchImpl()(url);
    });

    renderPage();
    await screen.findByText('Demand CS');

    fireEvent.click(screen.getByRole('button', { name: 'Mix safety' }));
    expect(await screen.findByText(/Saved Mix Safety Rules \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/Celsius WG \+ Fertilizer/)).toBeInTheDocument();
    expect(screen.getByText(/A jar test proves physical mixing only/i)).toBeInTheDocument();
    expect(screen.getByText(/Product label mixing order always overrides W-A-L-E-S/i)).toBeInTheDocument();
    expect(screen.getByText(/FlowZone #1 \(SPRAY-001\)/i)).toBeInTheDocument();

    const search = screen.getByRole('searchbox', { name: 'Filter tank mix products' });
    expect(search.placeholder).toBe('');
    const picker = screen.getByLabelText('Pick a product to check');
    fireEvent.change(search, { target: { value: 'Celsius' } });
    expect(picker.textContent).toContain('Celsius WG');
    expect(picker.textContent).not.toContain('LESCO');
    fireEvent.change(search, { target: { value: '' } });
    const addBtn = screen.getByRole('button', { name: 'Add' });
    fireEvent.change(picker, { target: { value: 'prod-a' } });
    fireEvent.click(addBtn);
    fireEvent.change(picker, { target: { value: 'prod-b' } });
    fireEvent.click(addBtn);

    fireEvent.click(screen.getByRole('button', { name: 'Check tank mix' }));
    expect(await screen.findByText(/Do not mix: Celsius WG \+ LESCO 12-0-0 Iron Plus/i)).toBeInTheDocument();
    expect(screen.getByText(/LESCO 12-0-0 Iron Plus label: avoid alkaline mixes/i)).toBeInTheDocument();
    expect(screen.getByText(/No rule on file\. Read both labels\. Jar test\./i)).toBeInTheDocument();

    failCheck = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check tank mix' }));
    expect(await screen.findByText(/Could not check\. Read both labels and jar test before mixing\./i)).toBeInTheDocument();
  });

  it('discards stale in-flight tank-check responses when selection changes', async () => {
    let resolveCheck;
    fetch.mockImplementation(async (url) => {
      if (String(url).includes('/api/admin/product-mix-rules/check')) {
        return new Promise((resolve) => { resolveCheck = resolve; });
      }
      if (String(url).includes('/api/admin/product-mix-rules')) {
        return {
          ok: true,
          json: async () => ({
            rules: [],
            products: [
              { id: 'prod-a', name: 'Celsius WG' },
              { id: 'prod-b', name: 'Certainty Turf Herbicide' },
              { id: 'prod-c', name: 'LESCO 12-0-0 Iron Plus' },
            ],
            groups: [],
          }),
        };
      }
      return referenceFetchImpl()(url);
    });

    renderPage();
    await screen.findByText('Demand CS');
    fireEvent.click(screen.getByRole('button', { name: 'Mix safety' }));
    await screen.findByText(/Saved Mix Safety Rules \(0\)/);

    const picker = screen.getByLabelText('Pick a product to check');
    const addBtn = screen.getByRole('button', { name: 'Add' });
    fireEvent.change(picker, { target: { value: 'prod-a' } });
    fireEvent.click(addBtn);
    fireEvent.change(picker, { target: { value: 'prod-b' } });
    fireEvent.click(addBtn);

    fireEvent.click(screen.getByRole('button', { name: 'Check tank mix' }));
    // Change selection while request is still pending
    fireEvent.change(picker, { target: { value: 'prod-c' } });
    fireEvent.click(addBtn);

    resolveCheck({
      ok: true,
      json: async () => ({
        pairs: [{
          productAId: 'prod-a',
          productAName: 'Celsius WG',
          productBId: 'prod-b',
          productBName: 'Certainty Turf Herbicide',
          verdict: 'ok',
          reason: 'Stale approved pair.',
          jarTestRequired: false,
        }],
      }),
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Stale approved pair/i)).not.toBeInTheDocument();
  });

  it('deduplicates protocols already shown in the primary ProtocolGlancePanel from More results', async () => {
    const withDuplicate = {
      ...SAMPLE_PAYLOAD,
      protocols: [
        ...SAMPLE_PAYLOAD.protocols,
        { id: 'pest', title: 'Pest Control Protocol', category: 'pest', visits: [] },
      ],
    };
    fetch.mockImplementation(referenceFetchImpl(withDuplicate));
    renderPage();
    expect(await screen.findByText('Area Add-On Treatments')).toBeInTheDocument();
    const moreResults = screen.getByRole('region', { name: 'More results' });
    expect(within(moreResults).queryByText('Pest Control Protocol')).not.toBeInTheDocument();
  });

  it('renders expanded field SOP articles with formatted headings, lists, inline code, and tables', async () => {
    const markdownPayload = {
      ...SAMPLE_PAYLOAD,
      articles: [{
        id: 'kb-md',
        title: 'Synthetic Field SOP',
        category: 'operations',
        summary: 'Formatted check',
        content: [
          '## Inspection Steps',
          'Check **`GAP-1`** and *seal openings* first.',
          '- Perimeter check',
          '  - Check utility lines',
          '',
          '| Area | Action |',
          '|---|---|',
          '| Attic | Place traps<br>Log count |',
        ].join('\n'),
        tags: ['sop'],
      }],
    };
    fetch.mockImplementation(referenceFetchImpl(markdownPayload));
    const { container } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic Field SOP/ }));
    expect(screen.getByRole('heading', { name: 'Inspection Steps' })).toBeInTheDocument();
    expect(container.querySelector('strong code')).toHaveTextContent('GAP-1');
    expect(container.querySelector('em')).toHaveTextContent('seal openings');
    expect(container.querySelector('li > ul > li')).toHaveTextContent('Check utility lines');
    expect(container.querySelector('table tbody td:nth-child(2) br')).toBeInTheDocument();
    expect(container).not.toHaveTextContent('## Inspection Steps');
  });

  describe('Pest ID section', () => {
    const entry = (id, title, category, extra = {}) => ({ id, title, category, verdict: 'watch', whatItMeans: 'Synthetic entry', traits: [], aliases: [], ...extra });
    const names = () => screen.getAllByRole('button', { expanded: false }).map((b) => b.textContent).filter((text) => text.endsWith('Show'));

    beforeEach(async () => {
      fetch.mockImplementation(referenceFetchImpl({ ...SAMPLE_PAYLOAD, species: [
        entry('a', 'Plant Scale (Testus scalus)', 'Plant pests'),
        entry('b', 'Ghost Ant (Testus formica)', 'Ants'),
        entry('c', 'Brown Roach', 'Roaches', { aliases: ['palmetto bug'] }),
      ] }));
      renderPage();
      await screen.findByText('Rodent Callback SOP');
      fireEvent.click(screen.getByRole('button', { name: 'Pest ID' }));
    });

    it('shows the name only: no call or watch word and no category', () => {
      expect(names()).toEqual(['Plant ScaleTestus scalusShow', 'Ghost AntTestus formicaShow', 'Brown RoachShow']);
      expect(screen.queryByText('watch')).not.toBeInTheDocument();
      expect(screen.queryByText('Roaches', { ignore: 'option' })).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox', { name: 'Search protocols' })).not.toBeInTheDocument();
    });

    it('searches names and other names, with names that start with the words first', () => {
      const search = screen.getByRole('searchbox', { name: 'Search Pest ID' });
      fireEvent.change(search, { target: { value: 'ant' } });
      expect(names()).toEqual(['Ghost AntTestus formicaShow', 'Plant ScaleTestus scalusShow']);
      fireEvent.change(search, { target: { value: 'palmetto' } });
      expect(names()).toEqual(['Brown RoachShow']);
      fireEvent.change(search, { target: { value: 'watch' } });
      expect(screen.getByText('No matches. Try another word or category.')).toBeInTheDocument();
      fireEvent.change(search, { target: { value: '(' } });
      expect(names()).toHaveLength(2);
    });

    it('picks one category and keeps the typed search when it goes back to all', () => {
      const picker = screen.getByRole('combobox', { name: 'Category' });
      expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['All categories', 'Ants', 'Plant pests', 'Roaches']);
      fireEvent.change(picker, { target: { value: 'Ants' } });
      expect(names()).toEqual(['Ghost AntTestus formicaShow']);
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search Pest ID' }), { target: { value: 'testus' } });
      fireEvent.change(picker, { target: { value: '' } });
      expect(names()).toHaveLength(2);
    });
  });

  describe('Pest ID pictures', () => {
    const PHOTO = {
      id: 'german-cockroach-1', caption: 'Two dark stripes', closeRelative: null, author: 'Pat Sample, Bugwood.org',
      license: 'CC BY 3.0 US', licenseUrl: 'https://creativecommons.org/licenses/by/3.0/us/', source: 'https://example.org/photo/1',
    };
    const withPhotos = (photos) => ({ ...SAMPLE_PAYLOAD, species: [{ ...SAMPLE_PAYLOAD.species[0], libraryPhotos: photos }] });
    const servePhotos = (photos, photoResponse) => fetch.mockImplementation(async (url, options) => (
      String(url).includes('/species-photos/') ? photoResponse(url, options) : referenceFetchImpl(withPhotos(photos))(url, options)));
    const okPhoto = async () => ({ ok: true, blob: async () => new Blob(['x']) });

    beforeEach(() => {
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:photo'), revokeObjectURL: vi.fn() }));
      window.scrollTo = vi.fn();
      // Every row counts as near the screen, so its list picture loads.
      vi.stubGlobal('IntersectionObserver', class {
        constructor(callback) { this.callback = callback; }
        observe() { this.callback([{ isIntersecting: true }]); }
        disconnect() {}
      });
    });

    it('shows our own approved picture next to the library one', async () => {
      const both = withPhotos([PHOTO]);
      both.species[0].photos = [{ id: 'own-1', caption: 'From one of our visits', photoUrl: 'https://photos.example.org/own-1.jpg' }];
      fetch.mockImplementation(async (url, options) => (String(url).includes('/species-photos/') ? okPhoto() : referenceFetchImpl(both)(url, options)));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /German Cockroach/ }));
      expect(screen.getByText('From one of our visits').closest('figure').querySelector('img')).toHaveAttribute('src', 'https://photos.example.org/own-1.jpg');
      expect(screen.getByText('Photo: Pat Sample, Bugwood.org. Resized.')).toBeInTheDocument();
    });

    it('uses our own picture in the list when the library has none', async () => {
      const own = withPhotos([]);
      own.species[0].photos = [{ id: 'own-1', caption: null, photoUrl: 'https://photos.example.org/own-1.jpg' }];
      fetch.mockImplementation(referenceFetchImpl(own));
      renderPage();
      const row = await screen.findByRole('button', { name: /German Cockroach/ });
      expect(row.querySelector('img')).toHaveAttribute('src', 'https://photos.example.org/own-1.jpg');
    });

    it('shows a list picture, then the credited photo, and enlarges it on tap', async () => {
      servePhotos([PHOTO], okPhoto);
      renderPage();
      const row = await screen.findByRole('button', { name: /German Cockroach/ });
      await waitFor(() => expect(within(row).getByTestId('pest-photo-thumb').querySelector('img')).toHaveAttribute('src', 'blob:photo'));
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/species-photos/german-cockroach-1?size=small'),
        expect.objectContaining({ headers: { Authorization: 'Bearer tech-token' } }));

      fireEvent.click(row);
      expect(screen.getByText('Photo: Pat Sample, Bugwood.org. Resized.')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'CC BY 3.0 US' })).toHaveAttribute('href', PHOTO.licenseUrl);
      expect(screen.getByRole('link', { name: 'Source' })).toHaveAttribute('href', PHOTO.source);
      expect(screen.queryByText(/Close relative/)).not.toBeInTheDocument();

      const enlarge = screen.getByRole('button', { name: /Enlarge photo/ });
      await waitFor(() => expect(enlarge).toBeEnabled());
      fireEvent.click(enlarge);
      const viewer = screen.getByRole('dialog', { name: /Two dark stripes/ });
      fireEvent.click(within(viewer).getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('labels a close relative and offers another try when a photo fails', async () => {
      let fail = true;
      servePhotos([{ ...PHOTO, closeRelative: 'Western drywood termite' }], async () => (fail ? { ok: false, status: 503 } : okPhoto()));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /German Cockroach/ }));
      expect(screen.getByText('Close relative shown: Western drywood termite')).toBeInTheDocument();
      const retry = await screen.findByRole('button', { name: /did not load/ });
      fail = false;
      fireEvent.click(retry);
      expect(await screen.findByRole('button', { name: /Enlarge photo/ })).toBeInTheDocument();
    });

    it('shows the field check on an opened entry, and no heading when there is none', async () => {
      const entry = SAMPLE_PAYLOAD.species[0];
      fetch.mockImplementation(referenceFetchImpl({ ...SAMPLE_PAYLOAD, species: [
        { ...entry, fieldChecks: ['Look behind the fridge.'] }, { ...entry, id: 'plain', title: 'Plain Pest', fieldChecks: [] },
      ] }));
      renderPage();
      const row = await screen.findByRole('button', { name: /German Cockroach/ });
      expect(screen.queryByText('Look behind the fridge.')).not.toBeInTheDocument();
      fireEvent.click(row);
      expect(screen.getByText('What to check in the field:').parentElement).toHaveTextContent('Look behind the fridge.');
      fireEvent.click(screen.getByRole('button', { name: /Plain Pest/ }));
      expect(screen.queryByText('What to check in the field:')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Pest ID' }));
      fireEvent.change(await screen.findByRole('searchbox', { name: 'Search Pest ID' }), { target: { value: 'behind the fridge' } });
      expect(screen.getByRole('button', { name: /German Cockroach/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Plain Pest/ })).not.toBeInTheDocument();
    });

    it('keeps the plain row and entry when there is no picture', async () => {
      servePhotos([], okPhoto);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /German Cockroach/ }));
      expect(screen.queryByTestId('pest-photo-thumb')).not.toBeInTheDocument();
      expect(screen.queryByText(/Photo:/)).not.toBeInTheDocument();
    });
  });

  it('a link that searches a word finds it inside a program already listed as an SOP', async () => {
    const pest = { ...SAMPLE_PAYLOAD.protocols[0], id: 'pest', title: 'Pest program text', notes: ['Fixture ants: bait only.'] };
    fetch.mockImplementation(referenceFetchImpl({ ...SAMPLE_PAYLOAD, protocols: [pest] }));
    renderPage('/admin/today/reference?q=fixture%20ants');
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/programs?services=1'), expect.anything()));
    expect(await screen.findByRole('button', { name: /Pest program text/ })).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('searchbox')[0], { target: { value: 'fixture' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: /Pest program text/ })).not.toBeInTheDocument());
  });

  it('search finds every word in any order, a plural finds the singular, and title matches come first', async () => {
    const article = (id, title, content) => ({ id, title, category: 'equipment', summary: null, content, tags: [] });
    fetch.mockImplementation(referenceFetchImpl({ ...SAMPLE_PAYLOAD, articles: [
      article('g1', 'Fixture spraying', 'Keep the spreader dry.'),
      article('g2', 'Fixture push spreader', 'Load half the fertilizer on a tarp.'),
    ] }));
    renderPage('/admin/today/reference?section=articles');
    await screen.findByRole('button', { name: /Fixture push spreader/ });
    const names = () => screen.queryAllByRole('button', { name: /^Fixture/ }).map((row) => row.textContent.match(/^Fixture (?:push spreader|spraying)/)[0]);
    const search = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search protocols' }), { target: { value } });
    search('fertilizer spreader');
    expect(names()).toEqual(['Fixture push spreader']);
    search('Spreaders.');
    expect(names()).toEqual(['Fixture push spreader', 'Fixture spraying']);
    search('fixture termite');
    expect(names()).toEqual([]);
    search('');
    expect(names()).toHaveLength(2);
  });

  it('a lawn visit link opens on the guides, with live numbers marked tested or not and no invented steps', async () => {
    const guide = { id: 'using-the-spreader', title: 'Using the spreader', category: 'Lawn', content: null, photos: [], numbers: { heading: 'Dial numbers', notes: ['Weigh test first.'], rows: [
      { label: 'Fixture fertilizer', value: '#12', detail: '4.5 lb per 1,000 sq ft', basis: 'Field tested', cautions: [] }, { label: 'Fixture granules', value: '#9', detail: '3 lb per 1,000 sq ft', basis: 'Math estimate', cautions: ['Only for the Fixture spreader. Walk 7 ft apart.'] }] } };
    fetch.mockImplementation(referenceFetchImpl({ ...SAMPLE_PAYLOAD, guides: [guide] }));
    renderPage('/admin/today/reference?section=articles&visit=stop-1');
    fireEvent.click(await screen.findByRole('button', { name: /Using the spreader/ }));
    expect(screen.getByRole('heading', { name: 'Guides' })).toBeInTheDocument();
    expect(screen.getByText(/not written yet/)).toBeInTheDocument();
    expect(screen.getByText('Fixture fertilizer').parentElement).toHaveTextContent('#12 for 4.5 lb per 1,000 sq ft Field tested');
    expect(screen.getByText('Fixture granules').parentElement).toHaveTextContent('Math estimateOnly for the Fixture spreader. Walk 7 ft apart.');
    expect(screen.queryByText('Area Add-On Treatments')).not.toBeInTheDocument();
  });
});
