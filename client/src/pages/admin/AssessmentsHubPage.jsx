// admin-ui-standard: v1
/**
 * <AssessmentsHubPage> — consolidated assessments surface at
 * /admin/lawn-assessments. Two tabs rendered under one command header:
 *   - "Lead Magnets"     — PhotoAssessmentsPage (lawn + pest lead-magnet
 *                          funnels, admin-created assessments) (default for
 *                          admins)
 *   - "Field Assessment" — LawnAssessmentPanel (tech photo-scoring flow,
 *                          turf profiles, assessment history); the only tab
 *                          a signed-in non-admin gets
 *
 * Per-tab URL state via ?tab=<key>, same pattern as AdminDispatchPage.
 * The legacy /admin/lawn-assessment route still works (App.jsx redirect to
 * ?tab=field) so existing bookmarks and internal links aren't broken.
 *
 * Why a tab wrapper (not two nav entries): the Marketing "Assessments" page
 * and the Field & Equipment "Lawn Assessment" page were two top-level areas
 * for the same subject — one canonical section removes the split.
 */
import React, { Suspense, useState } from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useSearchParams } from "react-router-dom";
import { Camera } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PhotoAssessmentsPage from "./PhotoAssessmentsPage";
import PhotoAssessmentDetailSheet from "./PhotoAssessmentDetailSheet";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { UiSurface } from "../../components/ui";
import { getAdminUser } from "../../lib/adminAuth";

const LawnAssessmentPanel = lazyPanel(() => import("./LawnAssessmentPanel"));

const TAB_KEY = "tab";
const TABS = { FUNNEL: "funnel", FIELD: "field" };
const TAB_LIST = [
  { key: TABS.FUNNEL, label: "Leads" },
  { key: TABS.FIELD, label: "Field" },
];
const VALID_TABS = TAB_LIST.map((t) => t.key);

// Lead Magnets reads requireAdmin endpoints (/admin/photo-assessments and the
// funnel stats), so a signed-in non-admin (technician, CSR) gets the Field tab
// only: the bare menu link and a ?tab=funnel deep link both open Field instead
// of a tab whose list the server refuses. ?open=<type>:<id> still opens the one
// assessment they made from a customer's photos, to read. An unknown role keeps the
// admin layout; the server still guards the data.
function isFieldOnlyRole() {
  const role = getAdminUser()?.role;
  return Boolean(role) && role !== "admin";
}

function resolveTab(requested, fieldOnly) {
  if (fieldOnly) return TABS.FIELD;
  return VALID_TABS.includes(requested) ? requested : TABS.FUNNEL;
}

function OpenedAssessment({ searchParams, setSearchParams }) {
  const [type, id] = (searchParams.get("open") || "").split(":");
  const close = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("open");
    setSearchParams(next, { replace: true });
  };
  return <PhotoAssessmentDetailSheet key={`${type}:${id}`} open={Boolean(id)} type={type} id={id} onClose={close} readOnly />;
}

export default function AssessmentsHubPage() {
  // The URL is the source of truth for the active tab — no mirrored local
  // state. Query-only navigation while the hub is mounted (sidebar click
  // clearing ?tab, a ?tab=field deep link from lawn-protocol) re-renders
  // with the right tab instead of going stale.
  const [searchParams, setSearchParams] = useSearchParams();
  const fieldOnly = isFieldOnlyRole();
  const tab = resolveTab(searchParams.get(TAB_KEY), fieldOnly);

  const setTab = (key) => {
    // Re-clicking the active section renders nothing new — skip the URL
    // churn (and the usage beacon it would re-fire), matching Settings.
    if (key === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set(TAB_KEY, key);
    setSearchParams(next, { replace: true });
  };

  // Usage beacon for the tab that actually RENDERS: an invalid deep link
  // (?tab=typo) falls back to Lead Magnets without rewriting the URL, so
  // the layout's raw-query beacon would record a tab that never rendered
  // (Codex #2961 r14).
  useRenderedTabBeacon("/admin/lawn-assessments", tab, [searchParams]);

  // Header action registered by the embedded tab page (Lead Magnets hands up
  // "Add Assessment", Field hands up "New Assessment", the way Schedule's
  // header owns Add Appointment).
  const [secondary, setSecondary] = useState(null);

  return (
    <UiSurface
      density="comfortable"
      className="mx-auto max-w-[1200px] text-ui-body"
    >
      <AdminCommandHeader
        title="Assessments"
        icon={Camera}
        sections={fieldOnly ? [] : TAB_LIST}
        activeKey={tab}
        onSectionChange={setTab}
        ariaLabel="Assessments section"
        navGridClassName="grid-cols-2"
        actions={secondary?.actions}
      />
      {tab === TABS.FIELD ? (
        <Suspense
          fallback={
            <div className="text-14 text-ink-tertiary p-10 text-center">
              Loading field assessment…
            </div>
          }
        >
          <LawnAssessmentPanel onSecondaryNav={setSecondary} />
        </Suspense>
      ) : (
        <PhotoAssessmentsPage embedded onSecondaryNav={setSecondary} />
      )}
      {fieldOnly && <OpenedAssessment searchParams={searchParams} setSearchParams={setSearchParams} />}
    </UiSurface>
  );
}
