const fs = require('fs');
const path = require('path');

describe('portal robots.txt crawler hygiene', () => {
  const robotsPath = path.resolve(__dirname, '../../client/public/robots.txt');
  const lines = fs.readFileSync(robotsPath, 'utf8').split(/\r?\n/).map((l) => l.trim());

  test('disallows admin, tech, and API endpoints from search crawlers', () => {
    expect(lines).toContain('User-agent: *');
    expect(lines).toContain('Disallow: /admin/');
    expect(lines).toContain('Disallow: /tech/');
    expect(lines).toContain('Disallow: /api/');
  });

  test('does not block / or /book yet so X-Robots-Tag noindex can flush indexed entry URLs', () => {
    expect(lines).not.toContain('Disallow: /');
    expect(lines).not.toContain('Disallow: /book');
    expect(lines).not.toContain('Disallow: /book/');
  });
});
