// Waves Admin V2 theme & dark-mode drift guard (owner ruling 2026-12-19,
// DECISIONS.md "Waves Admin V2 design system across all new and refreshed
// admin screens"). Protects migrated surfaces from regressing back to
// hardcoded light hexes, dark-invisible SVG fills/strokes, dead Tailwind
// `dark:` utilities, or sub-14px typography.
//
// Phase 1 (before Jan 25): enforces zero violations on every migrated file
// listed below so in-flight PRs on untouched legacy files stay green.
// Phase 2 (after Jan 25): expand coverage to default-on for new admin files.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(HERE, '..');

const MIGRATED_ADMIN_FILES = [
  'components/ConsultationOutcomeSheet.jsx',
  'components/admin/KnowledgeGapPrompt.jsx',
  'components/admin/PestProductionDiagnosticsPanel.jsx',
  'components/admin/PriceMatchDraft.jsx',
  'components/admin/PriceMatchHistory.jsx',
  'components/admin/PriceMatchSearch.jsx',
  'components/admin/PriceMatchWeek.jsx',
  'components/schedule/ArrivalAlertHeader.jsx',
  'components/schedule/AvailabilityStrip.jsx',
  'components/schedule/BigJobDurationWarning.jsx',
  'components/schedule/CallBookingConflictNotice.jsx',
  'components/schedule/CancelCallNotice.jsx',
  'components/schedule/InlineTechPicker.jsx',
  'components/schedule/SeriesMoveNotice.jsx',
  'components/schedule/SlotConflictNotice.jsx',
  'components/tech/TechEmergencySosDrawer.jsx',
  'components/tech/EmergencyContactsView.jsx',
  'components/tech/ClockLine.jsx',
  'components/tech/TechMyHoursCard.jsx',
  'components/tech/TimecardSignoffCard.jsx',
  'components/tech/PestPhotos.jsx',
  'pages/admin/BidsPage.jsx',
  'pages/admin/BidDeskPage.jsx',
  'pages/admin/BidDetailParts.jsx',
  'pages/admin/BidChecklistPanel.jsx',
  'pages/admin/BidReadinessCard.jsx',
  'pages/admin/BidWorkflowBanners.jsx',
  'pages/admin/BidKitPage.jsx',
  'pages/admin/BuilderProspectsPage.jsx',
  'pages/admin/RestaurantProspectsPage.jsx',
  'pages/admin/EmailTemplateList.jsx',
  'pages/admin/EmailTemplateEditor.jsx',
  'pages/admin/SmsTemplateEditor.jsx',
  'pages/admin/SmsTemplateList.jsx',
  'pages/admin/SmsTemplateVariants.jsx',
  'pages/admin/SmsTemplatesScreen.jsx',
  'pages/admin/accounting/ReportsTab.jsx',
  'pages/admin/accounting/StatementView.jsx',
  'pages/admin/accounting/ClosePacket.jsx',
  'pages/admin/EquipmentCalibrationPanel.jsx',
  'pages/admin/EquipmentListFilters.jsx',
  'pages/admin/EquipmentMaintenancePage.jsx',
  'pages/admin/EquipmentPage.jsx',
  'components/EquipmentPicture.jsx',
  'pages/admin/truck/TruckCheck.jsx',
  'pages/admin/FollowUpsPage.jsx',
  'pages/admin/DispatchBoardPage.jsx',
  'pages/admin/FieldNotices.jsx',
  'pages/admin/toDo/ToDoRows.jsx',
  'pages/admin/board/BoardRoster.jsx',
  'pages/admin/board/OutToday.jsx',
  'pages/admin/board/TechnicianSheet.jsx',
  'pages/admin/followUps/FollowUpLists.jsx',
  'pages/admin/gates/EntranceForms.jsx',
  'pages/admin/gates/EntranceRow.jsx',
  'pages/admin/gates/Entrances.jsx',
  'pages/admin/gates/HomesToPlace.jsx',
  'pages/admin/gates/HoodList.jsx',
  'pages/admin/gates/HoodSearch.jsx',
  'pages/admin/gates/ListState.jsx',
  'pages/admin/gates/MergeParts.jsx',
  'pages/admin/gates/MessageCodes.jsx',
  'pages/admin/gates/NeighborhoodSheet.jsx',
  'pages/admin/gates/NewEntrance.jsx',
  'pages/admin/gates/PickSearch.jsx',
  'pages/admin/gates/PinMap.jsx',
  'pages/admin/gates/PinSheet.jsx',
  'pages/admin/gates/Review.jsx',
  'components/admin/AccessCodePanels.jsx',
  'components/protocols/DiagnoseSheet.jsx',
  'components/protocols/DiagnosisReport.jsx',
  'components/protocols/FieldSheets.jsx',
  'components/protocols/GuideSheet.jsx',
  'components/protocols/IdentifySheet.jsx',
  'components/protocols/MixGuides.jsx',
  'components/protocols/MixSheet.jsx',
  'components/protocols/MixWith.jsx',
  'components/protocols/PestIdSheet.jsx',
  'components/protocols/PestPhotoForm.jsx',
  'components/protocols/PestPhotoLibrary.jsx',
  'components/protocols/PestPhotos.jsx',
  'components/protocols/PhotoDiagnosis.jsx',
  'components/protocols/ProductSheet.jsx',
  'components/protocols/ServiceSopSheet.jsx',
  'components/protocols/SheetRows.jsx',
  'components/protocols/SopLibrary.jsx',
  'components/protocols/SopStepReports.jsx',
  'components/protocols/VisitSop.jsx',
  'components/staffDocuments/DocumentEditor.jsx',
  'components/staffDocuments/DocumentReader.jsx',
  'components/staffDocuments/DocumentRecord.jsx',
  'components/staffDocuments/DraftSheets.jsx',
  'components/staffDocuments/FormParts.jsx',
  'components/staffDocuments/Library.jsx',
  'components/staffDocuments/OnboardingStatus.jsx',
  'components/staffDocuments/PolicyValuesEditor.jsx',
  'components/staffDocuments/useStaffRead.js',
  'components/admin/ActionSlider.jsx',
  'components/admin/AdminBellActions.jsx',
  'components/admin/AdminBellPanel.jsx',
  'components/admin/AdminCustomerFinder.jsx',
  'components/admin/AdminFollowThroughCards.jsx',
  'components/admin/AdminMobileActionSlot.jsx',
  'components/admin/AdminPageFinder.jsx',
  'components/admin/AdminSectionNav.jsx',
  'components/admin/AdminWorkspaceNavigation.jsx',
  'components/admin/AdsFunnelAttributionCard.jsx',
  'components/admin/AdsHealthCard.jsx',
  'components/admin/AdsLsaSimulationPanel.jsx',
  'components/admin/AdsNegativeKeywordsCard.jsx',
  'components/admin/AdsRouteFillTab.jsx',
  'components/admin/BrandLogo.jsx',
  'components/admin/FieldAiScoreboardTab.jsx',
  'pages/admin/CredentialsPage.jsx',
  'components/admin/FocusedBoxMic.jsx',
  'components/admin/integrations/IntegrationCard.jsx',
  'components/admin/integrations/IntegrationDetailSheet.jsx',
  'components/admin/integrations/IntegrationsHubTab.jsx',
  'components/admin/integrations/integrationsHubCatalog.js',
  'pages/admin/accounting/ReconcileTab.jsx',
  'pages/admin/AccountingPage.jsx',
  'pages/admin/accounting/ReportsTab.jsx',
  'pages/admin/accounting/VendorsAndPeriodsTab.jsx',
  'pages/admin/accounting/AccountRegisterSheet.jsx',
  'pages/admin/accounting/ChartOfAccountsTab.jsx',
  'pages/admin/accounting/LedgerRows.jsx',
  'components/admin/recruiting/OfferDialog.jsx',
  'components/admin/recruiting/OfferFirstDays.jsx',
  'components/admin/recruiting/OfferSection.jsx',
  'components/admin/recruiting/OfferTimeline.jsx',
  'components/admin/recruiting/PrehireVettingSection.jsx',
  'components/admin/SmsDictationAssist.jsx',
  'components/admin/SmsInboxTriageControls.jsx',
  'components/schedule/CalendarViewsV2.jsx',
  'components/schedule/CartParts.jsx',
  'components/schedule/CountButtons.jsx',
  'components/schedule/OrderCart.jsx',
  'components/schedule/StockOrderRow.jsx',
  'components/schedule/TechApprovals.jsx',
  'components/schedule/TechCart.jsx',
  'components/schedule/MobileDayStrip.jsx',
  'components/schedule/OpenTimesBox.jsx',
  'components/schedule/QuickActionMenu.jsx',
  'components/schedule/ServiceSearchResults.jsx',
  'components/schedule/SlideParts.jsx',
  'components/schedule/TimePromiseChoice.jsx',
  'components/tech/DictationButton.jsx',
  'components/tech/DictationTalkBar.jsx',
  'components/tech/FastCompleteVoiceFill.jsx',
  'components/tech/NoteDictationAssist.jsx',
  'components/payroll/PayrollForms.jsx',
  'components/payroll/PayrollSettings.jsx',
  'components/payroll/PayRuns.jsx',
  'components/payroll/PayLinesPanel.jsx',
  'components/payroll/TimeOffPanel.jsx',
  'components/payroll/PrintSlotsPanel.jsx',
  'components/payroll/ProductionSharePanel.jsx',
  'components/payroll/RateSteps.jsx',
  'components/payroll/SimpleIra.jsx',
  'components/techRewards/LadderStart.jsx',
  'components/techRewards/SalesCheck.jsx',
  'components/techRewards/ScoreboardGame.jsx',
  'components/techRewards/YearStatement.jsx',
  'components/techRewards/Scoreboard.jsx',
  'components/techRewards/TechLeanScoreboardCards.jsx',
  'pages/admin/ScoreboardPage.jsx',
  'pages/admin/scoreboard/Earnings.jsx',
  'pages/admin/scoreboard/Overview.jsx',
  'pages/admin/scoreboard/Reviews.jsx',
  'pages/admin/scoreboard/Sales.jsx',
  'pages/admin/scoreboard/WeeklyChallenge.jsx',
  'components/ui/SearchInput.jsx',
  'components/ui/TableControls.jsx',
  'pages/admin/tax/SharedBillsPanel.jsx',
  'pages/admin/TaxPage.jsx',
  'components/admin/AdminBellText.jsx',
  'pages/admin/AdsPage.jsx',
  'pages/admin/ReviewDraftsPanel.jsx',
  'pages/admin/ReviewVelocityEngine.jsx',
  'pages/admin/ReviewsPage.jsx',
  'pages/admin/AgentActivityTab.jsx',
  'pages/admin/AutonomousContentReviewPage.jsx',
  'pages/admin/autonomous-content/ActivityTab.jsx',
  'pages/admin/autonomous-content/ImpactTab.jsx',
  'pages/admin/autonomous-content/shared.jsx',
  'pages/admin/BlogPage.jsx',
  'pages/admin/blog/PostByline.jsx',
  'pages/admin/blog/PostDetails.jsx',
  'pages/admin/blog/PostList.jsx',
  'pages/admin/blog/PostPending.jsx',
  'pages/admin/blog/PostPublish.jsx',
  'pages/admin/blog/PostSuggestions.jsx',
  'pages/admin/SocialMediaPage.jsx',
  'pages/admin/social/PickSites.jsx',
  'pages/admin/social/PostDialogs.jsx',
  'pages/admin/social/SocialAnalytics.jsx',
  'pages/admin/social/SocialPosts.jsx',
  'pages/admin/social/SocialStatus.jsx',
  'pages/admin/AgentModelsTab.jsx',
  'pages/admin/AgentShadowDraftsPage.jsx',
  'pages/admin/AgentsHubPage.jsx',
  'pages/admin/AutoDispatchPage.jsx',
  'pages/admin/PendingDraftsTab.jsx',
  'pages/admin/ReferralsPageV2.jsx',
  'pages/admin/agents/AgentControlCenterTab.jsx',
  'pages/admin/accounting/JournalEntriesTab.jsx',
  'pages/admin/agents/AgentFigures.jsx',
  'pages/admin/agents/LaneDetailSheet.jsx',
  'pages/admin/agents/Metric.jsx',
  'pages/admin/agents/MigrationSetDialog.jsx',
  'pages/admin/agents/PickModelDialog.jsx',
  'pages/admin/agents/StatusStrip.jsx',
  'pages/admin/agents/charts.jsx',
  'pages/admin/AssessmentsHubPage.jsx',
  'pages/admin/BankingPage.jsx',
  'components/admin/CashForecastTab.jsx',
  'pages/admin/LawnAssessmentPanel.jsx',
  'pages/admin/KnowledgeHubPage.jsx',
  'pages/admin/knowledge-base/BrowseTab.jsx',
  'pages/admin/knowledge-base/CreateTab.jsx',
  'pages/admin/knowledge-base/company-facts/CompanyFactsTab.jsx',
  'pages/admin/knowledge-base/company-facts/FactActions.jsx',
  'pages/admin/knowledge-base/company-facts/FactCard.jsx',
  'pages/admin/knowledge-base/company-facts/FactChecks.jsx',
  'pages/admin/knowledge-base/company-facts/FactForm.jsx',
  'pages/admin/knowledge-base/company-facts/FactHistory.jsx',
  'pages/admin/knowledge-base/company-facts/HowItWillRead.jsx',
  'pages/admin/knowledge/KnowledgeQuestionDialog.jsx',
  'pages/admin/knowledge/KnowledgeReader.jsx',
  'components/lawn/LawnVisitReview.jsx',
  'pages/admin/DiscountsTabs.jsx',
  'pages/admin/MixSafetySection.jsx',
  'pages/admin/NeighborhoodGateCodesPage.jsx',
  'pages/admin/PPCDashboardPage.jsx',
  'pages/admin/PhotoAssessmentDetailSheet.jsx',
  'pages/admin/PhotoAssessmentsPage.jsx',
  'pages/admin/PriceMatchPage.jsx',
  'pages/admin/tax/Form1099Tab.jsx',
  'pages/admin/tax/LedgerInboxTab.jsx',
  'pages/admin/tax/ReturnTab.jsx',
  'pages/admin/tax/SalesTaxTab.jsx',
  'pages/admin/RecruitingPage.jsx',
  'pages/admin/ReportArchivePanel.jsx',
  'pages/admin/service-library/CatalogList.jsx',
  'pages/admin/service-library/CatalogTab.jsx',
  'pages/admin/service-library/DiscountList.jsx',
  'pages/admin/service-library/SaveActions.jsx',
  'pages/admin/compliance/CertificateRecords.jsx',
  'pages/admin/compliance/ComplianceLists.jsx',
  'pages/admin/CompliancePage.jsx',
  'pages/admin/compliance/complianceShared.jsx',
  'pages/admin/compliance/SoloClearanceTab.jsx',
];

const readSrc = (rel) => readFileSync(resolve(SRC_ROOT, rel), 'utf8');
const DARK_CSS = readSrc('styles/admin-dark.css');
const WAVES_CSS = readSrc('styles/admin-waves.css');
const WORKSPACE_CSS = readSrc('styles/ui-workspace.css');

function codeLines(src) {
  return src
    .split('\n')
    .map((line, idx) => ({ num: idx + 1, text: line }))
    .filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
}

function collectPatternHits(src, patterns) {
  const hits = [];
  for (const { num, text } of codeLines(src)) {
    for (const { label, re } of patterns) {
      if (re.test(text)) hits.push(`L${num} [${label}]: ${text.trim()}`);
    }
  }
  return hits;
}

const PROHIBITED_PATTERNS = [
  { label: 'arbitrary-hex-class', re: /\b(?:bg|text|border|fill|stroke|ring)-\[#[0-9a-fA-F]{3,8}\]/ },
  { label: 'inline-hex-style', re: /\b(?:color|background|backgroundColor|borderColor)\s*:\s*['"]#[0-9a-fA-F]{3,8}['"]/ },
  { label: 'svg-hex-stroke-or-fill', re: /\b(?:stroke|fill)=['"]#[0-9a-fA-F]{3,8}['"]/ },
  { label: 'dark-unsafe-svg-fill', re: /\bfill-(?:zinc|slate|gray|neutral|stone)-\d{2,3}\b/ },
  { label: 'dead-tailwind-dark-prefix', re: /\bdark:[a-z0-9-[\]/#]+/ },
  { label: 'sub-14px-text-class', re: /\b(?:text-xs|text-(?:8|9|1[0-3])|text-\[(?:[89]|1[0-3])px\]|u-label)\b/ },
  { label: 'legacy-monochrome-selected', re: /\bbg-zinc-900\b/ },
  { label: 'opacity-alert-bg-breaks-dark', re: /\bbg-alert-bg\/\d+/ },
];

// Any neutral Tailwind color utility still used in a migrated file must have
// an explicit override selector in admin-dark.css so dark mode never drifts.
const ZINC_COLOR_CLASS_RE = /\b((?:bg|text|border)-(?:zinc|slate|gray|stone)-\d{2,3}(?:\/\d{1,3})?)\b/g;

function escapeCssClass(cls) {
  return cls.replace(/\//g, '\\/');
}

describe('Waves Admin V2 theme & dark-mode guard (2026-12-19)', () => {
  for (const rel of MIGRATED_ADMIN_FILES) {
    it(`${rel} has zero hardcoded hexes, dark-unsafe SVGs, dead dark: prefixes, or sub-14px text`, () => {
      const src = readSrc(rel);
      expect(collectPatternHits(src, PROHIBITED_PATTERNS)).toEqual([]);
    });

    it(`${rel} uses only dark-mode-covered neutral Tailwind utilities`, () => {
      const src = readSrc(rel);
      const missing = [];
      for (const { num, text } of codeLines(src)) {
        for (const match of text.matchAll(ZINC_COLOR_CLASS_RE)) {
          const cls = match[1];
          if (!DARK_CSS.includes(`.${escapeCssClass(cls)}`)) {
            missing.push(`L${num}: .${cls} has no dark-mode override in admin-dark.css`);
          }
        }
      }
      expect(missing).toEqual([]);
    });
  }

  it('keeps Waves Admin V2 ring, progress, tile, and tint helpers scoped cleanly with light/dark parity and print isolation', () => {
    expect(WAVES_CSS).toContain('.admin-shell-v2 .waves-surface-tile');
    expect(WAVES_CSS).toContain('.admin-shell-v2 .waves-pill-selected');
    expect(WAVES_CSS).toContain('.admin-shell-v2 .waves-progress-fill');
    expect(WAVES_CSS).toContain('.admin-shell-v2 .waves-ring-track');
    expect(WAVES_CSS).toContain('.admin-shell-v2 .tech-field .waves-ring-ink');
    expect(WAVES_CSS).toMatch(/@media not print\s*\{[\s\S]*data-admin-theme="dark"/);
    expect(WAVES_CSS).toContain(':not(.tech-field, .tech-field *');
  });

  it('keeps the shared yellow/ice talk-to-text mic, talk bar, and body-portaled FocusedBoxMic theme contract', () => {
    expect(WORKSPACE_CSS).toMatch(/button\.ui-mic\s*\{[^}]*background-color:\s*var\(--waves-gold,[^}]*color:\s*var\(--waves-gold-ink,/);
    expect(WORKSPACE_CSS).toMatch(/button\.ui-mic\[aria-pressed="true"\]\s*\{[^}]*background-color:\s*var\(--waves-ice,[^}]*color:\s*var\(--waves-ocean,/);
    expect(WORKSPACE_CSS).toContain('.ui-talk-bar');
    expect(WORKSPACE_CSS).toContain('.ui-talk-composer');
    expect(WORKSPACE_CSS).toContain('.waves-dictation-card');
    expect(WORKSPACE_CSS).toContain('.waves-dictation-warn');
    expect(WORKSPACE_CSS).toContain('.waves-dictation-choice');
    expect(WAVES_CSS).toContain('--waves-talk-bg');
    expect(WAVES_CSS).toContain('html.admin-app:has(.admin-shell-v2) [data-focused-box-mic="true"]');
    expect(WAVES_CSS).toContain('html.admin-app[data-admin-theme="dark"]:has(.admin-shell-v2) [data-focused-box-mic="true"]');
  });
});

// Every admin card and control reads its corner from the two --corner-* values
// (owner 2026-12-19: 14px cards). A customer page inside the admin app keeps its own.
describe('admin corners', () => {
  const css = readFileSync(resolve(SRC_ROOT, 'styles/admin-waves.css'), 'utf8');

  it('rounds the shared Tailwind scale through the admin corner values', async () => {
    const { default: config } = await import('../../tailwind.config.js');
    const radius = config.theme.extend?.borderRadius || config.theme.borderRadius;
    for (const step of ['DEFAULT', 'xs', 'sm']) expect(radius[step]).toMatch(/^var\(--corner-control, /);
    for (const step of ['md', 'lg']) expect(radius[step]).toMatch(/^var\(--corner-panel, /);
  });

  it('sets the admin corners and leaves glass customer pages alone', () => {
    expect(css).toMatch(/html\.admin-app:not\(\[data-glass-theme\]\), html:has\(\.admin-shell-v2\) \{\s*--corner-control: 10px;\s*--corner-panel: 14px;/);
  });
});
