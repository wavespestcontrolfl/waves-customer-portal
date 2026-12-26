// admin-ui-standard: v1
import { reloadAdmin } from "../../lib/fieldViewRole";
import { useId, useState, useSyncExternalStore } from "react";
import { clearStaffDeviceData, notifyServerLogout, releaseWebPushOnSignOut } from "../../lib/adminAuth";
import { fieldViewReadiness, subscribeFieldViewReadiness } from "../../lib/fieldView";
import { Link, Navigate, useNavigate, useOutletContext } from "react-router-dom";
import {
  LogOut,
  Menu,
  Settings,
  ExternalLink,
  ChevronRight,
  User,
} from "lucide-react";
import { refetchFlags } from "../../hooks/useFeatureFlag";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import useIsMobile from "../../hooks/useIsMobile";
import { markUsageSource } from "../../lib/adminUsage";
import { getAdminMobileMenu } from "../../config/adminNavigation";
import { clearEmailDrafts, settleHeldEmail } from "../../lib/emailDrafts";
import { clearLastAdminRoutes } from "../../lib/lastAdminRoute";
import { clearScheduleSaveNotices } from "../../components/schedule/ScheduleSaveNotice";
import { Switch, UiSurface } from "../../components/ui";
import { PinnedWorkspaceLinks, WorkspaceGroup, WorkspaceLink } from "../../components/admin/AdminWorkspaceNavigation";
import useAdminNavigation from "../../hooks/useAdminNavigation";
import useTechScoreboardAvailability from "../../hooks/useTechScoreboardAvailability";
import useWalkupSetup from "../../hooks/useWalkupSetup";

function FieldViewRow({ navigation }) {
  const fieldView = navigation.fieldView === true;
  const [notSaved, setNotSaved] = useState(false);
  const readiness = useSyncExternalStore(subscribeFieldViewReadiness, fieldViewReadiness, fieldViewReadiness);
  const change = (on) => {
    const saved = navigation.setFieldView(on);
    setNotSaved(saved === false);
    if (!saved) return;
    // The whole app reads the switch as it loads: its requests and its screens change together. It opens on that
    // view's own first page, never on the last page of the other one.
    clearLastAdminRoutes();
    reloadAdmin();
  };
  // A technician login already has this view.
  if (!fieldView && navigation.role !== "admin") return null;
  return (
    <section className="mt-3">
      <ul className="admin-waves-panel overflow-hidden list-none pl-0 my-0 divide-y divide-zinc-200/70">
        <li className="flex items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div id="field-view-label" className="text-14 text-zinc-900">Field view</div>
            <div id="field-view-hint" className="text-14 text-zinc-500">See Waves as a technician does: their screens and menu, with your own stops.</div>
            {notSaved && <div role="alert" className="text-14 text-alert-fg">Not saved on this phone: its storage is full or blocked. Field view stays {fieldView ? "on" : "off"}.</div>}
            {fieldView && readiness === false && <div role="status" className="text-14 text-zinc-700">Not saved on this phone for no signal yet. Keep Waves open with signal.</div>}
          </div>
          <Switch checked={fieldView} onChange={change} aria-labelledby="field-view-label" aria-describedby="field-view-hint" />
        </li>
      </ul>
    </section>
  );
}

function DarkModeRow({ navigation }) {
  const labelId = useId();
  const hintId = useId();
  const darkMode = navigation.darkMode === true;
  const [notSaved, setNotSaved] = useState(false);
  const change = (on) => {
    const saved = navigation.setDarkMode(on);
    setNotSaved(saved === false);
  };
  return (
    <section className="mt-3">
      <ul className="admin-waves-panel overflow-hidden list-none pl-0 my-0 divide-y divide-zinc-200/70">
        <li className="flex items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div id={labelId} className="text-14 text-zinc-900">Dark mode</div>
            <div id={hintId} className="text-14 text-zinc-500">Dark colors across Waves Admin on this device.</div>
            {notSaved && <div role="status" className="text-14 text-zinc-700">Applied for now, but this device&apos;s storage is full or blocked.</div>}
          </div>
          <Switch checked={darkMode} onChange={change} aria-labelledby={labelId} aria-describedby={hintId} />
        </li>
      </ul>
    </section>
  );
}

function MenuItemRow({ item }) {
  const Icon = item.icon;
  return (
    <WorkspaceLink item={item} source="more">
      {Icon && <Icon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden />}
      <span className="min-w-0 flex-1">{item.label}</span>
    </WorkspaceLink>
  );
}

function MenuDirectory({ role }) {
  const office = role === "admin";
  const scoreboard = useTechScoreboardAvailability(role === "technician").status === "ready";
  const estimates = useWalkupSetup(role === "technician")?.enabled === true;
  const menu = getAdminMobileMenu(role, { scoreboard, estimates });
  return (
    <div className={office ? "office-menu" : undefined}>
      <UiSurface className={office ? "admin-waves-panel p-1.5" : "admin-waves-panel space-y-1 p-2.5"} density="comfortable">
        <PinnedWorkspaceLinks source="more" />
        {menu.businessGroups.length > 0 && (
          <section aria-label="Workspaces">
            {menu.businessGroups.map((group) => (
              <WorkspaceGroup key={group.id} group={group} scrollOnExpand={office} source="more" />
            ))}
          </section>
        )}
      </UiSurface>

      {menu.systemLinks.length > 0 && (
        <UiSurface className={office ? "mt-3" : "admin-waves-panel mt-3 space-y-1 p-2.5"} density="comfortable">
          <section aria-label="System" className={office ? "office-menu-system grid grid-cols-2 gap-2" : undefined}>
            {menu.systemLinks.map((item) => <MenuItemRow key={item.id} item={item} />)}
          </section>
        </UiSurface>
      )}
    </div>
  );
}

export default function MorePage() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  // Role comes from the shell's Outlet context — the SERVER-verified
  // /admin/auth/me profile — never the spoofable localStorage copy.
  const outletContext = useOutletContext();
  const currentRole = outletContext?.user?.role || null;
  const navigation = useAdminNavigation();

  if (!isMobile) return <Navigate to="/admin" replace />;

  const handleLogout = async () => {
    const emailSent = settleHeldEmail();
    if (emailSent && !(await emailSent)) { navigate("/admin/email"); return; }
    void notifyServerLogout();
    void releaseWebPushOnSignOut();
    clearStaffDeviceData();
    clearEmailDrafts();
    clearLastAdminRoutes();
    clearScheduleSaveNotices();
    ["waves_admin_token", "waves_admin_user"].forEach((key) => localStorage.removeItem(key));
    Promise.resolve(refetchFlags()).catch(() => {});
    navigate("/admin/login", { replace: true });
  };

  const fieldView = navigation?.fieldView === true;
  const office = currentRole === "admin";

  return (
    <div className="md:hidden pb-4">
      <AdminCommandHeader title="Menu" icon={Menu} sticky={false} variant="workspace" className={office ? "!mb-0" : undefined} />

      {navigation && <MenuDirectory role={currentRole} />}

      {!navigation && (
        <section className="mt-2">
          <ul className="list-none pl-0 my-0 bg-white border-y border-hairline border-zinc-200 divide-y divide-zinc-200/70">
            <li>
              <Link
                to="/admin/settings"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  markUsageSource("more");
                }}
                className="flex items-center gap-3 px-4 h-14 active:bg-zinc-50 text-zinc-900 no-underline"
              >
                <Settings size={20} strokeWidth={1.75} className="text-zinc-600 shrink-0" />
                <span className="flex-1 text-14">Settings</span>
                <ChevronRight size={16} className="text-zinc-400" />
              </Link>
            </li>
          </ul>
        </section>
      )}

      {navigation && <FieldViewRow navigation={navigation} />}
      {navigation && <DarkModeRow navigation={navigation} />}

      <section className="mt-4">
        <ul className="admin-waves-panel overflow-hidden list-none pl-0 my-0 divide-y divide-zinc-200/70">
          {outletContext?.user?.name && (
            <li className="flex items-center gap-3 px-4 h-14 text-14 text-zinc-600">
              <User size={20} strokeWidth={1.75} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                Signed in as <span className="font-medium text-zinc-900">{outletContext.user.name}</span>
              </span>
              <span>{fieldView ? "Admin, in Field view" : office ? "Admin" : "Technician"}</span>
            </li>
          )}
          <li>
            <Link
              to="/"
              className="flex items-center gap-3 px-4 h-14 active:bg-zinc-50 text-zinc-600 no-underline"
            >
              <ExternalLink size={20} strokeWidth={1.75} className="shrink-0" />
              <span className="flex-1 text-14">Customer Portal</span>
              <ChevronRight size={16} className="text-zinc-400" />
            </Link>
          </li>
          <li>
            <button
              type="button"
              onClick={handleLogout}
              className="w-full flex items-center gap-3 px-4 h-14 active:bg-zinc-100 text-zinc-600"
            >
              <LogOut size={20} strokeWidth={1.75} className="shrink-0" />
              <span className="flex-1 text-14 text-left">Sign Out</span>
            </button>
          </li>
        </ul>
      </section>
    </div>
  );
}
