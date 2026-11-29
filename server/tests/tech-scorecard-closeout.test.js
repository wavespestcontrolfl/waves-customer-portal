jest.mock('../services/completion-record-invariants', () => ({
  CLOSEOUT_SLACK_MS: 5 * 60 * 1000,
  deliveryEvidenceForRecords: jest.fn(),
}));

const { deliveryEvidenceForRecords } = require('../services/completion-record-invariants');
const {
  TechCloseoutScoreError,
  scoreCloseoutRate,
  readCloseoutInTwoHours,
} = require('../services/tech-scorecard-closeout');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

describe('tech-scorecard-closeout', () => {
  beforeEach(() => {
    deliveryEvidenceForRecords.mockReset();
  });

  describe('scoreCloseoutRate', () => {
    test('gives 100 at >= 97% and scales proportionally below 97%', () => {
      expect(scoreCloseoutRate(0, 0)).toBeNull();
      expect(scoreCloseoutRate(97, 100)).toBe(100);
      expect(scoreCloseoutRate(100, 100)).toBe(100);
      // 90 / 100 -> 90 / 97 * 100 = 92.7835 -> 92.78
      expect(scoreCloseoutRate(90, 100)).toBe(92.78);
      expect(scoreCloseoutRate(0, 10)).toBe(0);
    });

    test('rejects invalid counts', () => {
      expect(() => scoreCloseoutRate(-1, 10)).toThrow(TechCloseoutScoreError);
      expect(() => scoreCloseoutRate(11, 10)).toThrow(TechCloseoutScoreError);
    });
  });

  describe('readCloseoutInTwoHours', () => {
    test('scores sends within 2 hours as on time and sends after 2 hours as late', async () => {
      const completed = new Date('2027-03-10T15:00:00.000Z');
      const withinTwoHours = new Date('2027-03-10T16:45:00.000Z');
      const afterTwoHours = new Date('2027-03-10T17:15:00.000Z');

      const mockConn = {
        raw: jest.fn().mockResolvedValueOnce({
          rows: [
            { id: 'rec-1', created_at: completed },
            { id: 'rec-2', created_at: completed },
            { id: 'rec-exempt', created_at: completed },
          ],
        }),
      };

      deliveryEvidenceForRecords.mockResolvedValueOnce(new Map([
        ['rec-1', { exempt: false, completedAt: completed, sendTimes: [withinTwoHours], deliveredIntervals: [], confirmedWithoutTime: false }],
        ['rec-2', { exempt: false, completedAt: completed, sendTimes: [afterTwoHours], deliveredIntervals: [], confirmedWithoutTime: false }],
        ['rec-exempt', { exempt: true, completedAt: completed, sendTimes: [], deliveredIntervals: [], confirmedWithoutTime: false }],
      ]));

      const res = await readCloseoutInTwoHours(TECH_ID, { from: '2027-03-01', to: '2027-03-31' }, mockConn);
      expect(res.status).toBe('scored');
      expect(res.owed).toBe(2);
      expect(res.onTime).toBe(1);
      // 1/2 = 50% -> 50 / 97 * 100 = 51.55
      expect(res.score).toBe(51.55);
      // Verify SQL deduplicates sibling records per scheduled visit before filtering technician/date
      const sql = mockConn.raw.mock.calls[0][0];
      expect(sql).toContain('WITH canonical_records AS');
      expect(sql).toContain('DISTINCT ON (COALESCE(sr.scheduled_service_id::text, sr.id::text))');
    });

    test('returns owner_missing on ambiguous delivery timing instead of marking late', async () => {
      const completed = new Date('2027-03-10T15:00:00.000Z');
      const mockConn = {
        raw: jest.fn().mockResolvedValueOnce({
          rows: [{ id: 'rec-1', created_at: completed }],
        }),
      };
      deliveryEvidenceForRecords.mockResolvedValueOnce(new Map([
        ['rec-1', { exempt: false, completedAt: completed, sendTimes: [], deliveredIntervals: [], confirmedWithoutTime: true }],
      ]));

      const res = await readCloseoutInTwoHours(TECH_ID, { from: '2027-03-01', to: '2027-03-31' }, mockConn);
      expect(res.status).toBe('owner_missing');
      expect(res.score).toBeNull();
    });

    test('returns low_volume when no records exist and rejects bad input', async () => {
      const mockConn = { raw: jest.fn().mockResolvedValueOnce({ rows: [] }) };
      const res = await readCloseoutInTwoHours(TECH_ID, { from: '2027-03-01', to: '2027-03-31' }, mockConn);
      expect(res.status).toBe('low_volume');
      expect(res.score).toBeNull();

      await expect(readCloseoutInTwoHours('bad', { from: '2027-03-01', to: '2027-03-31' }))
        .rejects.toThrow(TechCloseoutScoreError);
    });
  });
});
