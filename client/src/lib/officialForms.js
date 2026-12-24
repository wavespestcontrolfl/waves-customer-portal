// The two official termite forms are finished on their own form: filled in, signed and sent on one page
// (owner 2026-12-24).
export const WDO_PROJECT_TYPE = 'wdo_inspection';
export const PRE_TREATMENT_CERTIFICATE_TYPE = 'pre_treatment_termite_certificate';
export const OFFICIAL_FORMS = [WDO_PROJECT_TYPE, PRE_TREATMENT_CERTIFICATE_TYPE];

/** The visit's saved official form, still a draft: it opens on that form again. */
export function resumableReportId(service) {
  const { id, status } = service?.linkedProject || {};
  return status === 'draft' && OFFICIAL_FORMS.includes(service.completionProfile?.projectType) ? id : null;
}

/** The visit's report that opens in the report editor: any other type, or one that was already sent. */
export function editorReportId(service) {
  return resumableReportId(service) ? null : service?.linkedProject?.id || null;
}
