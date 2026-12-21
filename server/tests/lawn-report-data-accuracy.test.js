'use strict';

const { buildLawnReportV2 } = require('../services/service-report/lawn-report-v2');
const { reconcileLawnReport } = require('../services/service-report/report-consistency');
const { findBannedCustomerCopy } = require('../services/service-report/activity-indicators');

describe('Lawn report data-accuracy fixes (2026-12-04)', () => {
  describe('fungicide applied with strong/healthy visual photo score', () => {
    const cleanAssessment = {
      scores: {
        turfDensity: 80,
        weedSuppression: 91,
        colorHealth: 90,
        fungusControl: 95,
        stressDamage: 87,
        overallScore: 87,
      },
      turfProfile: { grassType: 'st_augustine' },
      assessmentDate: '2026-11-24',
    };

    test('replaces contradictory "No stress patterns" line while preserving honest score/status', () => {
      const report = buildLawnReportV2({
        lawnAssessment: cleanAssessment,
        applications: [
          { product_name: 'LESCO 10-0-22', product_category: 'fertilizer', targets: [] },
          { product_name: 'Armada 50 WDG', product_category: 'fungicide', targets: ['Large patch'] },
        ],
      });

      const damage = report.diagnosis.find((c) => c.key === 'damage_disease_signals');
      expect(damage).toBeDefined();
      expect(damage.score).toBe(87);
      expect(damage.status).toBe('strong');
      expect(damage.explanation).toBe(
        'No widespread visible damage today — disease protection was applied and we will keep monitoring.',
      );
      expect(damage.customerExplanation).toBe(damage.explanation);
      expect(findBannedCustomerCopy(damage.explanation)).toEqual([]);
    });

    test('leaves strong damage explanation untouched when no fungicide was applied', () => {
      const report = buildLawnReportV2({
        lawnAssessment: cleanAssessment,
        applications: [
          { product_name: 'LESCO 10-0-22', product_category: 'fertilizer', targets: [] },
        ],
      });

      const damage = report.diagnosis.find((c) => c.key === 'damage_disease_signals');
      expect(damage.status).toBe('strong');
      expect(damage.explanation).toBe('No stress patterns to monitor right now.');
    });

    test('preserves watch/needs_attention damage explanation when fungicide was applied for visible stress', () => {
      const report = buildLawnReportV2({
        lawnAssessment: {
          ...cleanAssessment,
          scores: { ...cleanAssessment.scores, stressDamage: 60 },
        },
        applications: [
          { product_name: 'Armada 50 WDG', product_category: 'fungicide', targets: ['Large patch'] },
        ],
      });

      const damage = report.diagnosis.find((c) => c.key === 'damage_disease_signals');
      expect(damage.status).toBe('watch');
      expect(damage.explanation).toBe('A few stress patterns worth keeping an eye on.');
    });
  });

  describe('reconcileLawnReport todaysResult and overclaim warning', () => {
    const issueAssessment = {
      scores: {
        turfDensity: 68,
        weedSuppression: 60,
        colorHealth: 68,
        fungusControl: 95,
        stressDamage: 52,
        overallScore: 63,
      },
      recommendations: { nextVisitFocus: 'Recheck treated weed areas next visit.' },
    };

    test('uses vetted v6 copyV6.whatWeDid instead of falling back to "Routine service completed." and suppresses false warning', () => {
      const reportV2 = buildLawnReportV2({ lawnAssessment: issueAssessment });
      const whatWeDid = 'Today we applied a feeding and weed control, with a surfactant added so the treatment coats the foliage evenly.';
      Object.defineProperty(reportV2, 'copyV6', {
        value: { headline: 'Stable — watching weed pressure', whatWeDid },
        enumerable: false,
      });

      const fix = reconcileLawnReport({ data: { lawnAssessment: issueAssessment, summary: '' }, reportV2 });
      expect(fix.todaysResult).toBe(whatWeDid);
      expect(fix.warnings.map((w) => w.code)).not.toContain('todays_result_overclaims_clear');
    });

    test('still emits todays_result_overclaims_clear on legacy issue report without v6 copy', () => {
      const reportV2 = buildLawnReportV2({ lawnAssessment: issueAssessment });
      const fix = reconcileLawnReport({ data: { lawnAssessment: issueAssessment, summary: '' }, reportV2 });
      expect(fix.todaysResult).toBe('Routine service completed.');
      expect(fix.warnings.map((w) => w.code)).toContain('todays_result_overclaims_clear');
    });

    test('does not emit todays_result_overclaims_clear on a clean Looking Great report with only nextVisitFocus', () => {
      const healthyAssessment = {
        scores: {
          turfDensity: 88,
          weedSuppression: 91,
          colorHealth: 90,
          fungusControl: 95,
          stressDamage: 87,
          overallScore: 89,
        },
        recommendations: { nextVisitFocus: 'Keep current schedule.' },
      };
      const reportV2 = buildLawnReportV2({ lawnAssessment: healthyAssessment });
      const fix = reconcileLawnReport({ data: { lawnAssessment: healthyAssessment, summary: '' }, reportV2 });
      expect(fix.warnings.map((w) => w.code)).not.toContain('todays_result_overclaims_clear');
    });

    test('strips generic seasonal filler from todaysResult on both clean and issue visits and personalizes with known grass type', () => {
      const stAugClean = {
        scores: { turfDensity: 81, weedSuppression: 93, colorHealth: 85, fungusControl: 95, stressDamage: 83, overallScore: 85 },
        turfProfile: { grassType: 'st_augustine' },
      };
      const cleanReport = buildLawnReportV2({ lawnAssessment: stAugClean });
      const cleanFix = reconcileLawnReport({
        data: { lawnAssessment: stAugClean, summary: 'Today we applied a feeding, which fits the winter season.' },
        reportV2: cleanReport,
      });
      expect(cleanFix.todaysResult).toBe('Today we applied a feeding to your St. Augustine lawn.');

      const unknownGrassFix = reconcileLawnReport({
        data: { lawnAssessment: { scores: stAugClean.scores }, summary: 'Today we applied a feeding and weed control, which fits the winter season.' },
        reportV2: buildLawnReportV2({ lawnAssessment: { scores: stAugClean.scores } }),
      });
      expect(unknownGrassFix.todaysResult).toBe('Today we applied a feeding and weed control.');

      const issueWithFiller = reconcileLawnReport({
        data: { lawnAssessment: { ...issueAssessment, turfProfile: { grassType: 'zoysia' } }, summary: 'Today we applied weed control, which fits the fall season.' },
        reportV2: buildLawnReportV2({ lawnAssessment: issueAssessment }),
      });
      expect(issueWithFiller.todaysResult).toBe('Today we applied weed control to your Zoysia lawn.');
    });
  });
});
