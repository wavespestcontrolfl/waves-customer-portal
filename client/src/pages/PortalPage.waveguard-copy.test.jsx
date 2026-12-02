// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({ default: {} }));

import { buildArticles, SERVICE_CATALOG, SERVICE_COVERAGE } from './PortalPage';

describe('WaveGuard customer app copy (2026-12-01)', () => {
  it('does not claim WaveGuard Gold or Platinum include monthly mosquito service', () => {
    const articles = buildArticles();
    const mosquitoArticle = articles.find((a) => a.title === 'Mosquito Season in SWFL');
    expect(mosquitoArticle).toBeDefined();
    expect(mosquitoArticle.tips.join(' ')).not.toMatch(/Gold and Platinum include monthly mosquito/i);
  });

  it('does not claim Arborjet or palm injections are included in Tree & Shrub', () => {
    const treeShrubCatalog = SERVICE_CATALOG.find((s) => s.id === 'tree_shrub');
    expect(treeShrubCatalog).toBeDefined();
    expect(treeShrubCatalog.description).not.toMatch(/palm injection|arborjet/i);
    expect((treeShrubCatalog.products || []).join(' ')).not.toMatch(/arborjet/i);

    const treeShrubCoverage = SERVICE_COVERAGE.tree_shrub;
    expect(treeShrubCoverage).toBeDefined();
    expect(treeShrubCoverage.summary).not.toMatch(/palm injection|arborjet/i);
    expect((treeShrubCoverage.details || []).join(' ')).not.toMatch(/palm.*injection|arborjet/i);
  });
});
