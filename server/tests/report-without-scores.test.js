// Customer reports, the portal and texts carry no score, rating or score trend (owner 2026-12-22).
const { withoutScoreSentences, withoutScoreText, dropLawnScores } = require('../services/service-report/report-without-scores');

describe('sentences that quote a score', () => {
  test.each([
    'The tech-confirmed stress/damage score is healthy at 85%.',
    'Weed suppression is the lowest score at 58%.',
    'Overall turf health is strong, with 80% density and good color.',
    'Color is strong at 82% and density is good at 78%; slow growth is normal for St. Augustine.',
    'Light dethatching in the 60% thatch zones.',
    'Your lawn is 72/100 today.',
    'It rated 72 out of 100.',
    'Lawn health is up 17 points since your first assessment.',
    'That is up 5 points from last visit.',
    'Density improved by 6 pts.',
    'Overall +4 points.',
    'The front is 3 points better.',
    'Your lawn rating is good.',
    'That’s a 10-point improvement since last visit.',
    'Your lawn earned 85 points.',
    'Your lawn climbed 8 points on our scale.',
    'A 10\u2011point improvement.',
    'Condition is at 85%.',
    'Color health is 8/10.',
    'Lawn health is 85 percent.',
    'Your lawn health improved from 65 to 80.',
    'Density went 61, then 74.',
    'Lawn health is 80, up 5 from last visit.',
    'Overall: 72.',
    'Color is still at 74 and holding.',
  ])('goes: %s', (text) => {
    expect(withoutScoreSentences(text)).toBe('');
    expect(withoutScoreSentences(`Mow at 4 inches. ${text} Water before sunrise.`)).toBe('Mow at 4 inches. Water before sunrise.');
  });

  test.each([
    'St. Augustine in 50% shade grows thinner.',
    'Your St. Augustine lawn is in good shape heading into the cooler season.',
    'Apply 24-0-11 at the full label rate.',
    'We underscored the edge with flags.',
    'Put down 4 pounds of 24-0-11 at 2-3 points along the drive.',
    'We sealed 5 points of entry.',
    'Density is 10 plants a square foot.',
    'Expect better color in 7 to 10 days.',
    'Heat stress shows above 95 degrees, so water 3/4 inch before 10 AM.',
    'We put down 24-0-11 on Dec 9 for color.',
    'Thatch is 0.5-inch thick by the walk.',
    'The condition cleared up in 14 days.',
    'Overall the back gets 50% shade.',
    'Overall, 20 minutes of water is enough.',
    'Water moved up 1 inch, 2 times a week.',
    '',
  ])('stays: %s', (text) => expect(withoutScoreSentences(text)).toBe(text));

  test('saved JSON keeps its shape: strings are cleaned, emptied list entries go, other values are left alone', () => {
    expect(withoutScoreText({ customerTip: 'Mow at 4 inches. Density is 60%.', steps: ['Color health is 40%.', 'Water early.'], days: 14, none: null }))
      .toEqual({ customerTip: 'Mow at 4 inches.', steps: ['Water early.'], days: 14, none: null });
    expect(withoutScoreText(null)).toBeNull();
  });

  test('what is left passes the customer copy screen, or none of it shows', () => {
    const tip = 'The area is safe once dry. Your technician confirmed timing and reviewed the score.';
    expect(withoutScoreSentences(tip)).toBe('');
  });

  test('dropLawnScores with no assessment does nothing', () => expect(dropLawnScores(null)).toBeUndefined());
});
