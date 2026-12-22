// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { ActionFeedback, Card, UiSurface } from '../components/ui';
import { adminFetch } from '../lib/adminFetch';
import { getAdminReadCacheContext, readCachedProjectTypes, writeCachedProjectTypes } from '../lib/projectsReadCache';

// An answer is usable when it names at least one report type: the rule the Dispatch page applies.
const namesReportTypes = (types) => Boolean(types) && typeof types === 'object' && !Array.isArray(types) && Object.keys(types).length > 0;

// The fields each report type asks for (`GET /admin/projects/types`), for every screen that opens a
// report. The saved copy shows at once; `failed` says the last load brought no fields (no connection,
// a refusal, or an answer without them). Without `wanted` (no report open yet) nothing is asked.
export function useReportFields(wanted = true) {
  const [registry, setRegistry] = useState(() => readCachedProjectTypes());
  const [failed, setFailed] = useState(false);
  const reload = useCallback(async () => {
    const cacheCtx = getAdminReadCacheContext();
    setFailed(false);
    const types = await adminFetch('/admin/projects/types')
      .then((response) => (response.ok ? response.json() : null))
      .then((answer) => answer?.types)
      .catch(() => null);
    if (!namesReportTypes(types)) {
      setFailed(true);
      return;
    }
    writeCachedProjectTypes(types, cacheCtx);
    setRegistry(types);
  }, []);
  useEffect(() => {
    if (wanted) reload();
  }, [wanted, reload]);
  return { registry, failed, reload };
}

// A report opened without its fields looks empty and gives no reason. Say so, and offer the retry.
// `card`: nothing surrounds the notice (Today's report overlay), so it brings a card and a 48 px button.
export function ReportFieldsFailed({ fields, className, card = false }) {
  if (!fields.failed || fields.registry) return null;
  const notice = <ActionFeedback error onRetry={fields.reload} className={card ? 'p-4' : className}>Could not load the report fields.</ActionFeedback>;
  return card ? <UiSurface density="touch" className={className}><Card>{notice}</Card></UiSurface> : notice;
}
