const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../services/content-astro/github-client', () => ({
  listDir: jest.fn(),
  getFile: jest.fn(),
}));

const GitHubClient = require('../services/content-astro/github-client');
const loader = require('../services/content/astro-corpus-loader');

describe('astro-corpus-loader', () => {
  beforeEach(() => jest.clearAllMocks());

  test('loads markdown files from a local Astro checkout and derives URLs from slug or path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astro-corpus-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/content/blog'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'src/content/services'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'src/content/blog/ghost-ants.md'),
        '---\ntitle: Ghost Ants\nslug: "pest-control/ghost-ants"\n---\nBody text.\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'src/content/services/termite-control.md'),
        '---\ntitle: Termite Control\n---\nService body.\n',
      );

      const corpus = loader.loadAstroCorpus(tmp, { collections: ['blog', 'services'] });
      expect(corpus).toEqual([
        {
          file: 'src/content/blog/ghost-ants.md',
          body: expect.stringContaining('Ghost Ants'),
          url: '/pest-control/ghost-ants/',
        },
        {
          file: 'src/content/services/termite-control.md',
          body: expect.stringContaining('Termite Control'),
          url: '/termite-control/',
        },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('loads markdown files recursively from GitHub', async () => {
    GitHubClient.listDir
      .mockResolvedValueOnce([
        { type: 'dir', path: 'src/content/blog/pest-control' },
        { type: 'file', name: 'readme.txt', path: 'src/content/blog/readme.txt' },
      ])
      .mockResolvedValueOnce([
        { type: 'file', name: 'rats.md', path: 'src/content/blog/pest-control/rats.md' },
      ]);
    GitHubClient.getFile.mockResolvedValueOnce({
      path: 'src/content/blog/pest-control/rats.md',
      content: '---\ntitle: Roof Rats\nslug: pest-control/rats\n---\nRat info.\n',
    });

    const corpus = await loader.loadAstroCorpusFromGitHub({ collections: ['blog'] });
    expect(corpus).toEqual([
      {
        file: 'src/content/blog/pest-control/rats.md',
        body: expect.stringContaining('Roof Rats'),
        url: '/pest-control/rats/',
      },
    ]);
  });

  test('identifies off-hub domains, off-hub canonicals, noindex, and canonical mismatches', () => {
    expect(loader.sourceRendersOffHub({ domains: ['wavespestcontrol.com'] })).toBe(false);
    expect(loader.sourceRendersOffHub({ domains: ['bradentonflpestcontrol.com'] })).toBe(true);

    expect(loader.canonicalPointsOffHub({ canonical: 'https://www.wavespestcontrol.com/blog/x/' })).toBe(false);
    expect(loader.canonicalPointsOffHub({ canonical: 'https://bradentonflpestcontrol.com/x/' })).toBe(true);

    expect(loader.robotsNoindex({ robots: 'noindex, follow' })).toBe(true);
    expect(loader.robotsNoindex({ noindex: true })).toBe(true);
    expect(loader.robotsNoindex({ robots: 'index, follow' })).toBe(false);

    expect(loader.sourceCanonicalMismatch({ canonical: 'https://www.wavespestcontrol.com/blog/a/' }, '/blog/a/')).toBe(false);
    expect(loader.sourceCanonicalMismatch({ canonical: 'https://www.wavespestcontrol.com/blog/b/' }, '/blog/a/')).toBe(true);

    expect(loader.eligibleLinkSource({ body: '---\ntitle: OK\n---\nBody' })).toBe(true);
    expect(loader.eligibleLinkSource({ body: '---\nnoindex: true\n---\nBody' })).toBe(false);
  });
});
