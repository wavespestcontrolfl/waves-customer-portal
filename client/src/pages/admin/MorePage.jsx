import { useId, useState, useSyncExternalStore } from "react";
import { clearStaffDeviceData, getAdminAuthToken, notifyServerLogout, releaseWebPushOnSignOut } from "../../lib/adminAuth";
import { fieldViewReadiness, subscribeFieldViewReadiness, warmFieldViewLanding } from "../../lib/fieldView";
import { Link, Navigate, useNavigate, useOutletContext } from "react-router-dom";
import {
  LogOut,
  Menu,
  Pin,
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
import { clearEmailDrafts } from "../../lib/emailDrafts";
import { clearLastAdminRoutes } from "../../lib/lastAdminRoute";
import { clearScheduleSaveNotices } from "../../components/schedule/ScheduleSaveNotice";
import { Switch, UiSurface } from "../../components/ui";
import { PinnedWorkspaceLinks, WorkspaceGroup, WorkspaceLink } from "../../components/admin/AdminWorkspaceNavigation";
import useAdminNavigation from "../../hooks/useAdminNavigation";

function FieldViewRow({ navigation }) {
  const fieldView = navigation.fieldView === true;
  const [notSaved, setNotSaved] = useState(false);
  const readiness = useSyncExternalStore(subscribeFieldViewReadiness, fieldViewReadiness, fieldViewReadiness);
  const change = (on) => {
    const saved = navigation.setFieldView(on);
    setNotSaved(saved === false);
    if (saved === true && on) void warmFieldViewLanding({ again: true });
  };
  return (
    <section className="mt-3">
      <ul className="admin-waves-panel overflow-hidden list-none pl-0 my-0 divide-y divide-zinc-200/70">
        <li className="flex items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div id="field-view-label" className="text-14 text-zinc-900">Field view</div>
            <div id="field-view-hint" className="text-14 text-zinc-500">Opens on Today. Today replaces Quotes on the bottom bar.</div>
            {notSaved && <div role="alert" className="text-14 text-alert-fg">Not saved on this phone: its storage is full or blocked. Field view stays {fieldView ? "on" : "off"}.</div>}
            {fieldView && readiness === false && <div role="status" className="text-14 text-zinc-700">Today is not ready for no signal yet. Open Today once with signal.</div>}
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

function MenuItemRow({ item, active }) {
  const Icon = item.icon;
  return (
    <WorkspaceLink item={item} source="more" active={active}>
      {Icon && <Icon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden />}
      <span className="min-w-0 flex-1">{item.label}</span>
    </WorkspaceLink>
  );
}

const OFFICE_HINTS = {
  money: "Banking, taxes, payers",
  fieldOps: "Reports, services, inventory",
  salesExtras: "Bids, contracts, gate codes",
  growth: "Reviews, ads, referrals",
  team: "Staff, recruiting",
};

function OfficeShortcuts({ pinnedItems, quickAccess }) {
  const pinnedIds = new Set(pinnedItems.map((item) => item.id));
  const shortcuts = [...pinnedItems, ...quickAccess.filter((item) => !pinnedIds.has(item.id))];
  return (
    <section aria-label="Quick access" className="mb-3">
      <h2 className="m-0 mb-2 text-16 font-semibold">Quick access</h2>
      <div className="office-menu-shortcuts grid grid-cols-2 gap-2">
        {shortcuts.map((item) => (
          <WorkspaceLink key={item.id} item={item} source="more">
            {pinnedIds.has(item.id) && <Pin size={16} className="shrink-0" aria-hidden />}
            <span className="min-w-0">{item.label}{pinnedIds.has(item.id) && <span className="sr-only"> (pinned)</span>}</span>
          </WorkspaceLink>
        ))}
      </div>
    </section>
  );
}

function MenuDirectory({ menu, navigation, office }) {
  const activeId = office ? null : navigation.selection.itemId;
  return (
    <div className={office ? "office-menu" : undefined}>
      {office && <OfficeShortcuts pinnedItems={navigation.pinnedItems} quickAccess={menu.quickAccess} />}
      <UiSurface className={office ? "admin-waves-panel p-1.5" : "admin-waves-panel space-y-1 p-2.5"} density="comfortable">
        {!office && <PinnedWorkspaceLinks source="more" />}
        {!office && menu.quickAccess.length > 0 && (
          <section aria-label="Quick access" className="mb-2">
            <h2 className="admin-nav-section-label m-0 px-3 pb-1 pt-1 text-14 font-medium">Quick access</h2>
            {menu.quickAccess.map((item) => <MenuItemRow key={item.id} item={item} active={activeId === item.id} />)}
          </section>
        )}
        {menu.businessGroups.length > 0 && (
          <section aria-label="Workspaces">
            {menu.businessGroups.map((group) => (
              <WorkspaceGroup key={group.id} group={group} hint={office ? OFFICE_HINTS[group.id] : undefined} source="more" />
            ))}
          </section>
        )}
      </UiSurface>

      {menu.systemLinks.length > 0 && (
        <UiSurface className={office ? "mt-3" : "admin-waves-panel mt-3 space-y-1 p-2.5"} density="comfortable">
          <section aria-label="System" className={office ? "office-menu-system grid grid-cols-2 gap-2" : undefined}>
            {menu.systemLinks.map((item) => <MenuItemRow key={item.id} item={item} active={activeId === item.id} />)}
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

  const handleLogout = () => {
    const token = getAdminAuthToken();
    void notifyServerLogout(token);
    void releaseWebPushOnSignOut(token);
    clearStaffDeviceData();
    clearEmailDrafts();
    clearLastAdminRoutes();
    clearScheduleSaveNotices();
    localStorage.removeItem("waves_admin_token");
    localStorage.removeItem("waves_admin_user");
    Promise.resolve(refetchFlags()).catch(() => {});
    navigate("/admin/login", { replace: true });
  };

  const fieldView = navigation?.fieldView === true;
  const office = currentRole === "admin" && !fieldView;
  const menu = navigation ? getAdminMobileMenu(currentRole, { fieldView }) : null;

  return (
    <div className="md:hidden pb-4">
      <AdminCommandHeader title="Menu" icon={Menu} sticky={false} variant="workspace" className={office ? "!mb-0" : undefined} />

      {navigation && menu && (
        <MenuDirectory menu={menu} navigation={navigation} office={office} />
      )}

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

      {navigation && currentRole === "admin" && <FieldViewRow navigation={navigation} />}
      {navigation && <DarkModeRow navigation={navigation} />}

      <section className="mt-4">
        <ul className="admin-waves-panel overflow-hidden list-none pl-0 my-0 divide-y divide-zinc-200/70">
          {outletContext?.user?.name && (
            <li className="flex items-center gap-3 px-4 h-14 text-14 text-zinc-600">
              <User size={20} strokeWidth={1.75} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                Signed in as <span className="font-medium text-zinc-900">{outletContext.user.name}</span>
              </span>
              <span>{currentRole === "admin" ? "Admin" : "Technician"}</span>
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
