import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import ServiceLinesCard from "../ServiceLinesCard";
import TerritoryReadoutCard from "../TerritoryReadoutCard";
import { AdminMobileAction } from "../../../components/admin/AdminMobileActionSlot";
import {
  API_BASE, D,
  adminFetch, sBtn, errMessage,
  readStaffProfile, LoadFailedNotice,
} from "./staffShared";
import { CapabilitiesDialog, DeactivateStaffDialog, EarningsDialog, HireStaffDialog } from "./TeamDialogs";
import { TechnicianFormDialog, visitWarningText } from "./TeamForm";
import { TeamRoster } from "./TeamRoster";

// ═══════════════════════════════════════════════════════════════════
// TEAM TAB — Manage technicians
// ═══════════════════════════════════════════════════════════════════
export function TeamTab({ showToast, staffProfile, payrollAvailable = false, onOpenPayroll = null, mobileActionTarget }) {
  const [techs, setTechs] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed roster read is not an empty team: the empty-state invitation to
  // add a first technician shows only after a read that succeeded.
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRequestRef = useRef(0);
  // The Add/Edit dialog: null = closed, { tech: null } = Add, { tech } = Edit.
  const [formFor, setFormFor] = useState(null);
  // GATE_TECH_WORK_DAYS: the server marks the roster response when the gate is
  // on; off, the Work days row and summary never render and nothing is sent.
  const [workDaysEnabled, setWorkDaysEnabled] = useState(false);
  // GATE_TECH_SHIFT_HOURS: the server marks the roster response when the gate is
  // on; off, the Shift hours row and summary never render and nothing is sent.
  const [shiftHoursEnabled, setShiftHoursEnabled] = useState(false);
  // GATE_SERVICE_LINE_MAP=shadow: the server marks the roster response; off, the
  // Service lines card never renders and nothing is fetched.
  const [serviceLinesEnabled, setServiceLinesEnabled] = useState(false);
  const [googleSigninEnabled, setGoogleSigninEnabled] = useState(false);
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
        let detail = `HTTP ${res.status}`;
        try {
          const body = await res.json();
          if (body?.error) detail = body.error;
        } catch { /* non-JSON error */ }
        throw new Error(detail);
      }
      showToast("Photo uploaded");
      load();
    } catch (err) {
      showToast("Photo upload failed: " + errMessage(err));
    }
    setUploadingId(null);
    setPhotoTargetId(null);
  };

  const load = useCallback(async () => {
    // Saves, hires and Retry each reload the roster; only the latest read
    // may set it or the failure notice.
    const request = ++loadRequestRef.current;
    try {
      const res = await adminFetch("/admin/timetracking/technicians");
      if (request !== loadRequestRef.current) return;
      setTechs(res.technicians || []);
      setWorkDaysEnabled(res.workDaysEnabled === true);
      setShiftHoursEnabled(res.shiftHoursEnabled === true);
      setServiceLinesEnabled(res.serviceLinesEnabled === true);
      setGoogleSigninEnabled(res.googleSigninEnabled === true);
      setLoadFailed(false);
    } catch {
      if (request !== loadRequestRef.current) return;
      // A roster already on screen stays; the notice says it may be stale.
      setLoadFailed(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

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

  if (loading)
    return (
      <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
        Loading team...
      </div>
    );

  const openAdd = () => setFormFor({ tech: null });

  return (
    <div>
      {" "}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 16,
        }}
      >
        {" "}
        <div style={{ fontSize: 16, fontWeight: 700, color: D.heading }}>
          Technicians
        </div>{" "}
        {isAdmin && (
          <AdminMobileAction target={mobileActionTarget} label="Add Technician" onClick={openAdd}>
            <button onClick={openAdd} style={sBtn(D.teal, D.white)}>
              + Add Technician
            </button>
          </AdminMobileAction>
        )}{" "}
      </div>
      {loadFailed && (
        <LoadFailedNotice onRetry={load}>
          {techs.length === 0
            ? "Could not load the team."
            : "Could not refresh the team. This list may be out of date."}
        </LoadFailedNotice>
      )}
      {/* Hidden file input shared across all photo-upload buttons.
          Triggered via fileInputRef + photoTargetId state. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        style={{ display: "none" }}
        onChange={handlePhotoSelected}
      />
      <TeamRoster
        techs={techs}
        loading={loading}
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
        <ServiceLinesCard techs={techs} showToast={showToast} />
      )}
      {isAdmin && !loading && !loadFailed && <TerritoryReadoutCard />}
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
    </div>
  );
}

