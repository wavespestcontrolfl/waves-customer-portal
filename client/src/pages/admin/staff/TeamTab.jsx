// admin-ui-standard: v1
import { useState, useMemo, useRef } from "react";
import ServiceLinesCard from "../ServiceLinesCard";
import TerritoryReadoutCard from "../TerritoryReadoutCard";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import { Button, UiSurface } from "../../../components/ui";
import { HoldUntilFresh } from "../../../hooks/usePhoneListReturn";
import useKeptRead from "../../../hooks/useKeptRead";
import { ANY_WIDTH, API_BASE, KeptReadFailed, adminFetch, errMessage, readStaffProfile } from "./staffShared";
import { CapabilitiesDialog, DeactivateStaffDialog, EarningsDialog, HireStaffDialog } from "./TeamDialogs";
import { TechnicianFormDialog, visitWarningText } from "./TeamForm";
import { TeamRoster } from "./TeamRoster";
import { requestReason } from "../../../lib/requestReason";

// ═══════════════════════════════════════════════════════════════════
// TEAM TAB — Manage technicians
// ═══════════════════════════════════════════════════════════════════
const NO_ROSTER = {};
const NO_TECHS = [];
const readTeam = () => adminFetch("/admin/timetracking/technicians");

function useRoster() {
  const read = useKeptRead("staff:team", readTeam, ANY_WIDTH);
  const { value: roster = NO_ROSTER, known, reread } = read;
  const techs = roster.technicians || NO_TECHS;
  // A failed roster read is not an empty team: the empty-state invitation to
  // add a first technician shows only after a read that succeeded.
  const loadFailed = Boolean(read.error);
  // The server marks the roster response when each of these is on; off, its rows, summary and card never render and
  // nothing is sent: GATE_TECH_WORK_DAYS, GATE_TECH_SHIFT_HOURS, GATE_SERVICE_LINE_MAP=shadow.
  const workDaysEnabled = roster.workDaysEnabled === true;
  const shiftHoursEnabled = roster.shiftHoursEnabled === true;
  const serviceLinesEnabled = roster.serviceLinesEnabled === true;
  const googleSigninEnabled = roster.googleSigninEnabled === true;
  return { read, techs, known, load: reread, loadFailed, workDaysEnabled, shiftHoursEnabled, serviceLinesEnabled, googleSigninEnabled };
}

export function TeamTab({ showToast, staffProfile, payrollAvailable = false, onOpenPayroll = null, mobileActionTarget }) {
  const { read, techs, known, load, loadFailed, workDaysEnabled, shiftHoursEnabled, serviceLinesEnabled, googleSigninEnabled } = useRoster();
  // The Add/Edit dialog: null = closed, { tech: null } = Add, { tech } = Edit.
  const [formFor, setFormFor] = useState(null);
  const [earningsTech, setEarningsTech] = useState(null);
  const [capabilitiesTech, setCapabilitiesTech] = useState(null);
  const [deactivateTech, setDeactivateTech] = useState(null);
  const [deactivateError, setDeactivateError] = useState("");
  const [deactivating, setDeactivating] = useState(false);
  const deactivateInFlightRef = useRef(false);
  // The server sets t.hire_action ("hire") on a prospective row only for an
  // admin whose linked Google address can sign in; no hire_action = no Hired UI.
  const [hireTech, setHireTech] = useState(null);
  const [hireError, setHireError] = useState("");
  const [hiring, setHiring] = useState(false);
  const hireInFlightRef = useRef(false);
  // The add, edit, earnings, capabilities and activate routes are admin-only;
  // the roster itself is readable by technicians, so those actions are hidden
  // for them rather than 403ing. A technician changes only its own photo.
  const viewer = useMemo(() => staffProfile || readStaffProfile(), [staffProfile]);
  const isAdmin = viewer.role === "admin";
  const ownStaffId = viewer.id || null;
  // Photo upload state. fileInputRef is shared across rows because
  // mounting one <input type=file>per tech is needless DOM. Uploads
  // are serialized: while uploadingId is non-null, every row's Photo
  // button is disabled so photoTargetId can't be clobbered mid-flight.
  const fileInputRef = useRef(null);
  const [photoTargetId, setPhotoTargetId] = useState(null);
  const [uploadingId, setUploadingId] = useState(null);

  const handlePhotoClick = (techId) => {
    if (uploadingId !== null) return;
    setPhotoTargetId(techId);
    if (fileInputRef.current) {
      fileInputRef.current.value = ""; // re-pick same file would be silent otherwise
      fileInputRef.current.click();
    }
  };

  const handlePhotoSelected = async (e) => {
    const file = e.target.files?.[0];
    const techId = photoTargetId;
    if (!file || !techId || uploadingId !== null) return;
    setUploadingId(techId);
    try {
      // adminFetch (file-local) hardcodes JSON content-type, so use
      // a direct fetch with the same Authorization header for the
      // multipart upload. Same shape as the curl example.
      const fd = new FormData();
      fd.append("photo", file);
      const res = await fetch(
        `${API_BASE}/admin/timetracking/technicians/${techId}/photo`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
          body: fd,
        },
      );
      if (!res.ok) {
        let detail = "";
        try {
          const body = await res.json();
          if (body?.error) detail = body.error;
        } catch { /* non-JSON error */ }
        throw new Error(requestReason(detail, res.status, "POST"));
      }
      showToast("Photo uploaded");
      load();
    } catch (err) {
      showToast("Photo upload failed: " + errMessage(err));
    }
    setUploadingId(null);
    setPhotoTargetId(null);
  };

  const handleActivate = async (tech) => {
    try {
      await adminFetch(`/admin/timetracking/technicians/${tech.id}`, {
        method: "PUT",
        body: JSON.stringify({ active: true }),
      });
      showToast(`${tech.name} activated`);
      load();
    } catch (e) {
      showToast("Failed: " + errMessage(e));
    }
  };

  const handleDeactivate = async (tech) => {
    if (deactivateInFlightRef.current) return;
    deactivateInFlightRef.current = true;
    setDeactivating(true);
    setDeactivateError("");
    try {
      const res = await adminFetch(`/admin/timetracking/technicians/${tech.id}`, {
        method: "DELETE",
      });
      // Future work is left on the schedule for manual reassignment — the
      // server never cancels or rewrites visits on deactivation.
      const warning = visitWarningText(
        res?.futureAssignedVisits,
        "still assigned; reassign on the Schedule",
      );
      showToast(warning ? `${tech.name} deactivated — ${warning}` : `${tech.name} deactivated`);
      setDeactivateTech(null);
      load();
    } catch (e) {
      const message = "Failed to deactivate: " + errMessage(e, "Unknown error");
      setDeactivateError(message);
      showToast(message);
    } finally {
      deactivateInFlightRef.current = false;
      setDeactivating(false);
    }
  };

  const handleHire = async (tech, fields) => {
    if (hireInFlightRef.current) return;
    hireInFlightRef.current = true;
    setHiring(true);
    setHireError("");
    try {
      await adminFetch(`/admin/timetracking/technicians/${tech.id}/hire/google`, {
        method: "POST",
        body: JSON.stringify(fields),
      });
      showToast(`Hired. ${fields.name} signs in with Google. No email was sent.`);
      setHireTech(null);
      load();
    } catch (e) {
      setHireError(
        (e && e.data && e.data.error) || "Could not hire: " + String((e && e.message) || "Unknown error"),
      );
    } finally {
      hireInFlightRef.current = false;
      setHiring(false);
    }
  };

  const openAdd = () => setFormFor({ tech: null });

  return (
    <UiSurface density="comfortable" className="grid gap-4">
      {isAdmin && (
        <AdminMobileAction target={mobileActionTarget} label="Technician" aria-label="Add technician" onClick={openAdd}>
          <div className="flex justify-end">
            <Button aria-label="Add technician" onClick={openAdd}>+ Technician</Button>
          </div>
        </AdminMobileAction>
      )}
      {/* A roster already on screen stays; the notice says it may be stale. */}
      <KeptReadFailed read={read}>
        {techs.length === 0 ? "Could not load the team." : "Could not refresh the team. This list may be out of date."}
      </KeptReadFailed>
      {/* Hidden file input shared across all photo-upload buttons.
          Triggered via fileInputRef + photoTargetId state. */}
      <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoSelected} />
      <TeamRoster
        techs={techs}
        loading={!read.answered}
        held={!known}
        loadFailed={loadFailed}
        view={{ isAdmin, ownStaffId, uploadingId, workDaysEnabled, shiftHoursEnabled, payrollAvailable, onOpenPayroll }}
        actions={{
          onEdit: (row) => setFormFor({ tech: row }),
          onEarnings: setEarningsTech,
          onCapabilities: setCapabilitiesTech,
          onPhoto: handlePhotoClick,
          onHire: (row, event) => {
            event.currentTarget.focus({ preventScroll: true });
            setHireError("");
            setHireTech(row);
          },
          onDeactivate: (row, event) => {
            event.currentTarget.focus({ preventScroll: true });
            setDeactivateError("");
            setDeactivateTech(row);
          },
          onActivate: handleActivate,
        }}
      />
      {isAdmin && serviceLinesEnabled && (
        <HoldUntilFresh held={!known} noted><ServiceLinesCard techs={techs} showToast={showToast} /></HoldUntilFresh>
      )}
      {isAdmin && known && !loadFailed && <TerritoryReadoutCard />}
      {formFor && (
        <TechnicianFormDialog
          key={formFor.tech?.id || "new"}
          tech={formFor.tech}
          techs={techs}
          gates={{ workDaysEnabled, shiftHoursEnabled, googleSigninEnabled }}
          isAdmin={isAdmin}
          onClose={() => setFormFor(null)}
          onSaved={load}
          showToast={showToast}
        />
      )}
      {earningsTech && <EarningsDialog tech={earningsTech} onClose={() => setEarningsTech(null)} showToast={showToast} />}
      {capabilitiesTech && <CapabilitiesDialog tech={capabilitiesTech} onClose={() => setCapabilitiesTech(null)} onSaved={load} showToast={showToast} />}
      {hireTech && (
        <HireStaffDialog
          tech={hireTech}
          error={hireError}
          submitting={hiring}
          onCancel={() => {
            if (!hiring) setHireTech(null);
          }}
          onConfirm={(fields) => handleHire(hireTech, fields)}
        />
      )}
      {deactivateTech && (
        <DeactivateStaffDialog
          tech={deactivateTech}
          error={deactivateError}
          submitting={deactivating}
          onCancel={() => {
            if (!deactivating) setDeactivateTech(null);
          }}
          onConfirm={() => handleDeactivate(deactivateTech)}
        />
      )}
    </UiSurface>
  );
}

