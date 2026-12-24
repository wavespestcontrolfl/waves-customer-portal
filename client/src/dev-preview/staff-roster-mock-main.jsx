import React, { useState } from "react";
import ReactDOM from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ChevronRight, Users } from "lucide-react";
import "../index.css";
import "../styles/brand-tokens.css";
import "../styles/admin-dark.css";
import "../styles/admin-waves.css";
import "../pages/admin/TimeTrackingPage.css";
import "../pages/admin/inventoryCompact.css";
import AdminCommandHeader from "../components/admin/AdminCommandHeader";
import { AdminMobileAction, AdminMobileActionSlot } from "../components/admin/AdminMobileActionSlot";
import ActionSlider from "../components/admin/ActionSlider";
import { GmailMark, MapsMark, PhoneMark } from "../components/admin/brandMarks";
import { Button, SearchInput, Table, TBody, TD, TH, THead, TR, UiSurface } from "../components/ui";
import { CountTab, DetailSection } from "../pages/admin/inventoryCompactHelpers";
import { TeamRoster } from "../pages/admin/staff/TeamRoster";

const root = document.documentElement;
root.classList.add("admin-app");
const media = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => {
  const dark = (root.dataset.theme || (media.matches ? "dark" : "light")) === "dark";
  if (dark) root.dataset.adminTheme = "dark"; else delete root.dataset.adminTheme;
};
applyTheme();
media.addEventListener("change", applyTheme);
new MutationObserver(applyTheme).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

const PEOPLE = [
  { id: "1", name: "Marcus Hale", role: "technician", job_title: "Technician", employment_status: "active", active: true, phone: "(941) 555-0112", email: "marcus@example.com", pay_rate: 24, employment_type: "w2", work_days: [1, 2, 3, 4, 5], shift_start: "08:00", shift_end: "17:00", fl_applicator_license: "JE100200", license_expiry: "2027-01-18", hire_google_only: "ready", field_dispatchable: true, capability_summary: { qualified: 6 }, hire_date: "2025-03-10",
    start_address: "100 Example Way, Bradenton, FL", start_lat: 1, start_lng: 1, alert: ["Renew license", "Jan 18"], license: "JE100200, expires Jan 18, 2027" },
  { id: "2", name: "Dana Whitfield", role: "technician", job_title: "Technician", employment_status: "active", active: true, phone: "(941) 555-0148", email: "dana@example.com", pay_rate: 22, employment_type: "w2", work_days: [1, 2, 3, 4], shift_start: "07:30", shift_end: "17:30", fl_applicator_license: "JE100344", license_expiry: "2027-11-02", hire_google_only: "ready", field_dispatchable: true, capability_summary: { qualified: 5, off: 1 }, hire_date: "2025-08-04", license: "JE100344, expires Nov 2, 2027" },
  { id: "3", name: "Priya Nolan", role: "admin", job_title: "Office manager", employment_status: "active", active: true, phone: "(941) 555-0163", email: "priya@example.com", pay_rate: 26, employment_type: "w2", work_days: [1, 2, 3, 4, 5], shift_start: "08:30", shift_end: "17:00", hire_google_only: "ready", hire_date: "2024-01-15" },
  { id: "4", name: "Theo Barrett", role: "technician", job_title: "Technician", employment_status: "active", active: true, phone: "(941) 555-0187", email: "theo@example.com", pay_rate: 20, employment_type: "w2", work_days: [1, 2, 3, 4, 5], shift_start: "08:00", shift_end: "17:00", hire_google_only: "ready", field_dispatchable: true, capability_summary: { review_required: 2, qualified: 1 }, hire_date: "2026-06-01", alert: ["Review skills", ""] },
  { id: "5", name: "Lena Ortiz", role: "technician", job_title: "Technician", employment_status: "prospective", active: false, phone: "(941) 555-0131", email: "lena@example.com", pay_rate: 20, employment_type: "w2", hire_action: "hire", hire_google_only: "unlinked", hire_date: "2027-01-04", alert: ["Starts Jan 4", ""] },
  { id: "6", name: "Cole Ramsey", role: "technician", job_title: "Technician", employment_status: "inactive", active: false, phone: "(941) 555-0175", email: "cole@example.com", hire_date: "2024-05-01", alert: ["Inactive", ""] },
];
const hiring = (p) => p.employment_status === "prospective";
const inactive = (p) => p.employment_status === "inactive";
const attention = (p) => Boolean(p.alert) && !hiring(p) && !inactive(p);
const FILTERS = [["all", "All", () => true], ["attention", "Attention", attention], ["hiring", "Hiring", hiring], ["inactive", "Inactive", inactive]];
const DAYS_TEXT = { 5: "Monday to Friday", 4: "Monday to Thursday" };
const time = (t) => { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
const initials = (n) => n.split(" ").map((w) => w[0]).join("");

function Line({ label, children }) {
  return <div className="inv-line"><span className="text-ink-secondary">{label}</span><span className="text-right font-medium">{children}</span></div>;
}

function Opened({ p, say }) {
  const act = (what) => () => say(what);
  const skills = p.capability_summary;
  return (
    <div className="px-3 pb-3 xl:px-4">
      <div className="py-3">
        <ActionSlider label={`Actions for ${p.name}`} actions={[
          hiring(p) && { key: "hire", label: "Hired", onClick: act("Hired") },
          inactive(p) && { key: "activate", label: "Activate", onClick: act("Activate") },
          { key: "edit", label: "Edit", onClick: act("Edit") },
          { key: "earnings", label: "Earnings", onClick: act("Earnings") },
          { key: "skills", label: "Skills", onClick: act("Skills") },
          { key: "photo", label: "Photo", onClick: act("Photo") },
          p.active && { key: "deactivate", label: "Deactivate", quiet: true, onClick: act("Deactivate") },
        ]} />
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 xl:grid-cols-3">
        <DetailSection title="Contact">
          <div className="grid gap-3 text-ui-body">
            <span className="flex items-center gap-2"><PhoneMark size={20} />{p.phone}</span>
            <span className="flex items-center gap-2"><GmailMark size={20} />{p.email}</span>
            {p.start_address && <span className="flex items-center gap-2"><MapsMark size={20} />Starts at 100 Example Way, Bradenton</span>}
          </div>
        </DetailSection>
        {p.pay_rate && (
          <DetailSection title="Work">
            <div>
              <Line label="Pay">${p.pay_rate}/hour, W-2</Line>
              {p.work_days && <Line label="Days">{DAYS_TEXT[p.work_days.length]}</Line>}
              {p.shift_start && <Line label="Shift">{time(p.shift_start)} to {time(p.shift_end)}</Line>}
            </div>
          </DetailSection>
        )}
        {hiring(p) && (
          <DetailSection title="Left to do">
            <div><Line label="Google login">Link an address</Line><Line label="Skills">Choose</Line></div>
          </DetailSection>
        )}
        {(p.license || skills) && (
          <DetailSection title="Qualifications">
            <div>
              {p.license && <Line label="License"><span className={p.id === "1" ? "text-warn-fg" : ""}>{p.license}</span></Line>}
              {skills && <Line label="Skills">{[skills.qualified && `${skills.qualified} qualified`, skills.review_required && `${skills.review_required} to review`, skills.off && `${skills.off} off`].filter(Boolean).join(", ")}</Line>}
            </div>
          </DetailSection>
        )}
      </div>
    </div>
  );
}

function NewRoster({ say }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState(null);
  const test = FILTERS.find(([key]) => key === filter)[2];
  const q = search.trim().toLowerCase();
  const rows = PEOPLE.filter(test).filter((p) => !q || [p.name, p.job_title, p.phone, p.email].join(" ").toLowerCase().includes(q));
  return (
    <div className="inv-compact">
      <div className="inv-search-sticky">
        <SearchInput value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="inv-tabs-row u-scroll-strip">
          {FILTERS.map(([key, label, match]) => (
            <CountTab key={key} label={label} value={PEOPLE.filter(match).length} showCount alert={key === "attention"} active={filter === key} onClick={() => setFilter(key)} />
          ))}
        </div>
      </div>
      <div className="inv-products-table-wrap">
        <Table overflow="visible" className="w-full inv-products-table">
          <THead><TR>{["Name", "Role", "Phone", "Email", "Status"].map((h) => <TH key={h}>{h}</TH>)}</TR></THead>
          <TBody>
            {rows.map((p) => {
              const isOpen = open === p.id;
              return [
                <TR key={p.id} data-expanded={isOpen} onClick={() => setOpen(isOpen ? null : p.id)} className="inv-product-row cursor-pointer">
                  <TD className="inv-cell-name">
                    <div className="flex items-center gap-[10px]">
                      <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-zinc-100 text-14 font-medium text-ink-secondary">{initials(p.name)}</span>
                      <button type="button" aria-label={p.name} aria-expanded={isOpen} className="inv-row-toggle u-focus-ring">
                        <span className="inv-row-name">{p.name}</span>
                        <span className="inv-row-meta">{p.job_title}</span>
                      </button>
                    </div>
                  </TD>
                  <TD className="inv-cell-category">{p.job_title}</TD>
                  <TD className="inv-cell-category u-nums">{p.phone}</TD>
                  <TD className="inv-cell-category">{p.email}</TD>
                  <TD className="inv-cell-stock">
                    <span className="inv-stock-cell-inner">
                      {p.alert && (
                        <span className="inv-stock-values">
                          <span className={attention(p) ? "inv-stock-low text-warn-fg" : "text-14 text-ink-secondary"}>{p.alert[0]}</span>
                          {p.alert[1] && <span className="text-14 text-ink-secondary">{p.alert[1]}</span>}
                        </span>
                      )}
                      <ChevronRight size={16} aria-hidden="true" className="inv-row-chevron" />
                    </span>
                  </TD>
                </TR>,
                isOpen && <TR key={`${p.id}-open`} className="inv-expanded-row"><TD colSpan={5}><Opened p={p} say={say} /></TD></TR>,
              ];
            })}
          </TBody>
        </Table>
      </div>
      {!rows.length && <p className="py-8 text-center text-14 text-ink-secondary" role="status">No one found</p>}
    </div>
  );
}

const noop = () => {};
function Mock() {
  const [view, setView] = useState(location.hash === "#now" ? "now" : "new");
  const [slot, setSlot] = useState(null);
  const [note, setNote] = useState("");
  const say = (what) => { setNote(`${what} works as it does today. This sample doesn't change anything.`); clearTimeout(say.t); };
  React.useEffect(() => { if (!note) return undefined; const t = setTimeout(() => setNote(""), 3000); return () => clearTimeout(t); }, [note]);
  const all = { onEdit: () => say("Edit"), onEarnings: () => say("Earnings"), onCapabilities: () => say("Capabilities"), onPhoto: () => say("Photo"), onHire: () => say("Hired"), onDeactivate: () => say("Deactivate"), onActivate: () => say("Activate") };
  return (
    <div className="admin-shell-v2" style={{ height: "100dvh", background: "var(--surface-page)", color: "var(--text-primary)", display: "flex", flexDirection: "column" }}>
      <div className="flex shrink-0 items-center justify-between gap-3 px-4" style={{ borderBottom: "1px solid var(--border-default)", background: "var(--surface-primary)" }}>
        <span className="text-14 text-ink-secondary">Mockup, made-up people</span>
        <div className="inv-compact flex gap-4">
          <CountTab label="New" active={view === "new"} onClick={() => setView("new")} />
          <CountTab label="Now" active={view === "now"} onClick={() => setView("now")} />
        </div>
      </div>
      <main id="admin-main" className="admin-main" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 16 }}>
        <div className="staff-foundation mx-auto max-w-[1500px]">
          <AdminMobileActionSlot slotRef={setSlot} />
          <AdminCommandHeader title="Staff" icon={Users} activeKey="roster" onSectionChange={noop}
            sections={[["dashboard", "Dashboard"], ["time", "Time"], ["roster", "Team"], ["pay", "Pay"], ["recruiting", "Recruiting"]].map(([key, label]) => ({ key, label }))}
            secondarySections={[{ key: "team", label: "Roster" }, { key: "documents", label: "Documents" }]} secondaryActiveKey="team" onSecondaryChange={noop} />
          <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-4">
            <AdminMobileAction target={slot} label="Add technician" onClick={() => say("Add technician")}>
              <div className="flex justify-end"><Button onClick={() => say("Add technician")}>Add technician</Button></div>
            </AdminMobileAction>
            {view === "new" ? <NewRoster say={say} /> : (
              <TeamRoster techs={PEOPLE} loading={false} loadFailed={false} actions={all}
                view={{ isAdmin: true, ownStaffId: "3", uploadingId: null, workDaysEnabled: true, shiftHoursEnabled: true, payrollAvailable: true, onOpenPayroll: () => say("Payroll setup") }} />
            )}
          </UiSurface>
        </div>
      </main>
      {note && <div role="status" className="fixed bottom-4 left-4 right-4 z-50 mx-auto max-w-md rounded-md p-3 text-14" style={{ background: "var(--surface-primary)", border: "1px solid var(--border-default)" }}>{note}</div>}
    </div>
  );
}
ReactDOM.createRoot(document.getElementById("root")).render(<MemoryRouter><Mock /></MemoryRouter>);
