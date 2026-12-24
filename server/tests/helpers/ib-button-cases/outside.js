'use strict';

const { asked, ENV } = require('../ib-button-outside');

/** A button that changes an outside service: `writes` is exactly what it must ask of it. */
const onService = (words, input, writes, rest) => ({
  env: ENV, page: () => ({ route: '/admin/dashboard' }), context: 'dashboard',
  seed: async () => ({}), ask: () => words, input: () => input, read: async () => ({ asked: [...asked] }), expect: () => ({ asked: writes }), ...rest,
});
const REPO = '/repos/wavespestcontrolfl/waves-customer-portal';
const ISSUE = '/organizations/4511171673849856/issues/77/';

module.exports = {
  resolve_sentry_issue: onService('Resolve WAVES-PORTAL-1A', { issue_short_id: 'WAVES-PORTAL-1A' }, [`PUT ${ISSUE} {"status":"resolved"}`]),
  ignore_sentry_issue: onService('Ignore WAVES-PORTAL-1A', { issue_short_id: 'WAVES-PORTAL-1A' }, [`PUT ${ISSUE} {"status":"ignored"}`]),
  assign_sentry_issue: onService('Assign WAVES-PORTAL-1A to fixture', { issue_short_id: 'WAVES-PORTAL-1A', assignee: 'fixture' }, [`PUT ${ISSUE} {"assignedTo":"user:5"}`]),
  purge_cloudflare_cache: onService('Purge the Cloudflare cache for wavespestcontrol.com', { zone_name: 'wavespestcontrol.com' }, ['POST /zones/zone-1/purge_cache {"purge_everything":true}']),
  retry_cloudflare_pages_build: onService('Retry the fixture-site build', { project_name: 'fixture-site' }, ['POST /accounts/acct-1/pages/projects/fixture-site/deployments/dep-1/retry']),
  rerun_failed_github_checks: onService('Rerun the failed checks on PR 42', { pr_number: 42 }, [`POST ${REPO}/actions/runs/501/rerun-failed-jobs`]),
  add_github_pr_label: onService('Label PR 42 needs-review', { pr_number: 42, label: 'needs-review' }, [`POST ${REPO}/issues/42/labels {"labels":["needs-review"]}`]),
  request_codex_review: onService('Ask for a Codex review on PR 42', { pr_number: 42 }, [`POST ${REPO}/issues/42/comments {"body":"@codex review"}`]),
  redeploy_railway_service: onService('Redeploy the portal service', { service_name: 'waves-customer-portal' }, ['serviceInstanceRedeploy {"serviceId":"svc-1","environmentId":"env-1"}']),
  restart_railway_service: onService('Restart the portal service', { service_name: 'waves-customer-portal' }, ['deploymentRestart {"id":"dep-9"}']),
  set_railway_gate: onService('Turn GATE_TECH_BILLING on', { gate_name: 'GATE_TECH_BILLING', value: 'true' }, ['variableUpsert {"input":{"projectId":"project-1","environmentId":"env-1","serviceId":"svc-1","name":"GATE_TECH_BILLING","value":"true"}}'], {
    // The button refuses inside the production restart windows, whatever hour the test runs at.
    seed: async (cast) => {
      const gateList = require('../../../services/gate-list');
      const real = gateList.activeRestartBlackoutWindow;
      gateList.activeRestartBlackoutWindow = () => null;
      cast.onRetire(() => { gateList.activeRestartBlackoutWindow = real; });
      return {};
    },
  }),
  set_growthbook_feature_environment: onService('Enable fixture-flag in production', { feature_id: 'fixture-flag', enabled: true }, ['POST /api/v2/features/fixture-flag/toggle {"environments":{"production":true}}']),
  submit_gsc_sitemap: onService('Resubmit the sitemap for wavespestcontrol.com', { domain: 'wavespestcontrol.com' }, ['sitemap sc-domain:wavespestcontrol.com https://wavespestcontrol.com/sitemap-index.xml']),
};
