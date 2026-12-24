// The two lawn how-to guides (owner 2026-12-22): what the text must keep, and the numbers it shares with the app.
const { _ARTICLES } = require('../models/migrations/20261224120000_lawn_howto_guide_articles');
const { technicianKnowledgeRow } = require('../services/knowledge/technician-categories');
const spreader = require('../config/spreader-settings.json');
const v13 = require('../config/lawn-protocol-v13.json');

const [spread, spray] = _ARTICLES;
const everything = _ARTICLES.map((article) => [article.title, article.summary, article.content].join('\n')).join('\n');

describe('lawn how-to guides', () => {
  test('two articles at the paths the guide reader looks for', () => {
    expect(_ARTICLES.map((article) => article.path)).toEqual(['guides/using-the-spreader', 'guides/spraying-a-lawn-evenly']);
  });

  test('no prices, no names, no draft lines, and no word the price strip would change', () => {
    expect(everything).not.toMatch(/\$|\b(?:Adam|Matt|Virginia)\b(?! buttonweed)|needs your eye|my pick|draft|—/i);
    for (const article of _ARTICLES) {
      const shown = technicianKnowledgeRow({ ...article, visible_to_techs: true, active: true, status: 'active' });
      expect(shown.content).toBe(article.content);
    }
  });

  test('the dial and gallon numbers stay in the live list above the steps, never in the text', () => {
    expect(spread.content).not.toMatch(/dial #?\d/i);
    expect(spray.content).not.toMatch(/\*\*(?:Tank \d|Backpacks?):\*\*/);
    const { swathFt } = spreader.rows.find((row) => row.basis === 'tested');
    expect(spread.content).toContain(`**Space passes ${swathFt} feet apart,**`);
    expect(spread.content).toContain('Cross two ways only after a half-rate dial has been weighed.');
  });

  test('the lawn notice goes up when the spraying starts', () => {
    expect(spray.content.indexOf('post the lawn notice')).toBeGreaterThan(-1);
    expect(spray.content.indexOf('post the lawn notice')).toBeLessThan(spray.content.indexOf('**Mix for'));
  });

  test('Celsius is the plan rate, the higher rate waits for the owner, and SpeedZone is out on St. Augustine', () => {
    expect(JSON.stringify(v13.st_augustine)).toContain('0.085 oz');
    expect(spray.content).toContain('**Celsius:** 0.085 oz per 1,000 sq ft.');
    expect(spray.content).toMatch(/0\.113 oz\. Send the owner a photo first, and wait for a yes\./);
    expect(spray.content).toContain('**SpeedZone:** never on any St. Augustine lawn.');
  });
});
