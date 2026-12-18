import { useId, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, LogOut, Moon, Pin, Search, Sparkles, Sun } from 'lucide-react';
import { Button, Switch, UiSurface } from '../ui';
import { cn } from '../ui/cn';
import useAdminNavigation from '../../hooks/useAdminNavigation';
import { markUsageSource } from '../../lib/adminUsage';
import NotificationBell from '../NotificationBell';

const rowClass = 'admin-nav-item ui-control ui-action ui-control-compact flex w-full min-w-0 items-center gap-2.5 rounded-[10px] text-left text-14 font-medium no-underline';

function UnreadPill({ count }) {
  if (!(count > 0)) return null;
  return <>
    <span className="sr-only">, {count} {count === 1 ? 'conversation' : 'conversations'} needing a reply</span>
    <span aria-hidden className="rounded-full bg-alert-fg px-1.5 text-14 text-white">{count > 99 ? '99+' : count}</span>
  </>;
}

export function WorkspaceLink({ item, children, active, onNavigate, source = 'sidebar', className }) {
  const location = useLocation();
  return <Link to={item.path} aria-current={active ? 'page' : undefined}
    className={cn(rowClass, className)}
    onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      if (`${location.pathname}${location.search}${location.hash}` !== item.path) markUsageSource(source);
      onNavigate?.();
    }}>{children || item.label}</Link>;
}

export function WorkspaceGroup({ group, hint, onNavigate, unreadCount, source = 'sidebar' }) {
  const panelId = useId();
  const section = useRef(null);
  const { expanded, toggleGroup, selection } = useAdminNavigation();
  // Always-open groups (Daily) render their items directly as one-click rows
  // with icons so core screens never sit behind a chevron.
  if (group.alwaysOpen) {
    return <div className="space-y-0.5">
      {group.items.map((item) => {
        const ItemIcon = item.icon;
        return <WorkspaceLink key={item.id} item={item} active={selection.itemId === item.id} onNavigate={onNavigate} source={source}>
          {ItemIcon && <ItemIcon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden />}
          <span className="min-w-0 flex-1">{item.label}</span>
          {item.id === 'communications' && <UnreadPill count={unreadCount} />}
        </WorkspaceLink>;
      })}
    </div>;
  }
  const children = group.items.filter((item) => item.id !== group.target?.id);
  const hasChildren = children.length > 0;
  const isExpanded = hasChildren && Boolean(expanded[group.id]);
  const toggle = () => {
    toggleGroup(group.id);
    // Reveal the newly opened phone links, never scroll on saved-state restoration.
    if (hint && !isExpanded) {
      requestAnimationFrame(() => section.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' }));
    }
  };
  const isActive = selection.groupId === group.id;
  const Icon = group.icon;
  const description = hint ? { 'aria-label': group.label, 'aria-describedby': panelId + '-hint' } : {};
  const label = <><Icon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden /><span className="min-w-0 flex-1">{group.label}
      {hint && <span id={panelId + '-hint'} className="office-menu-hint">{hint}</span>}
    </span>
    {group.id === 'communications' && <UnreadPill count={unreadCount} />}</>;
  const expansion = <ChevronDown size={16} aria-hidden className={cn('shrink-0 transition-transform', isExpanded && 'rotate-180')} />;
  return <div ref={section} className="admin-workspace-group">
    <div className={cn('flex items-stretch rounded-[10px]', isActive && 'admin-nav-group-active')}>
      {group.target ? <WorkspaceLink item={group.target} active={isActive && selection.itemId === group.target.id} onNavigate={onNavigate} source={source}>
        {label}
      </WorkspaceLink> : <Button variant="ghost" className={rowClass} {...description} aria-expanded={isExpanded} aria-controls={panelId} onClick={toggle}>
        {label}{expansion}
      </Button>}
      {group.target && hasChildren && <Button variant="ghost" aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${group.label}`} aria-expanded={isExpanded} aria-controls={panelId}
        onClick={toggle} className="shrink-0 !px-2 min-w-[36px] max-lg:min-w-11 [@media(any-pointer:coarse)]:min-w-11">{expansion}</Button>}
    </div>
    {hasChildren && <div id={panelId} hidden={!isExpanded} className="admin-nav-children ml-6 border-l border-zinc-200 pl-2">
      {children.map((item) => <WorkspaceLink key={item.id} item={item} active={selection.itemId === item.id} onNavigate={onNavigate} source={source} className="!px-2" />)}
    </div>}
  </div>;
}

export function PinnedWorkspaceLinks({ onNavigate, source = 'sidebar' }) {
  const { pinnedItems, selection } = useAdminNavigation();
  if (!pinnedItems.length) return null;
  return <div role="group" aria-label="Pinned pages" className="mb-2">
    <h2 className="admin-nav-section-label m-0 px-3 pb-1 pt-2 text-14 font-medium">Pinned</h2>
    {pinnedItems.map((item) => <WorkspaceLink key={item.id} item={item} source={source} active={selection.itemId === item.id} onNavigate={onNavigate}>
      <Pin size={16} className="shrink-0" aria-hidden /><span>{item.label}</span>
    </WorkspaceLink>)}
  </div>;
}

export default function AdminWorkspaceNavigation({ user, sessionReady, onClose, onAsk, onSearch, onLogout, unreadCount }) {
  const darkModeLabelId = useId();
  const navigation = useAdminNavigation();
  if (!navigation) return null;
  const { groups, darkMode, setDarkMode } = navigation;
  return <UiSurface density="compact" className="flex min-h-0 flex-1 flex-col text-zinc-900">
    <div className="admin-brand-header flex shrink-0 items-center gap-2.5 border-b border-zinc-200 px-3.5 py-3">
      <img src="/waves-logo-ui.png" alt="Waves" className="h-9 w-auto shrink-0" />
      <span className="admin-brand-wordmark text-16 font-semibold" aria-hidden>Waves</span>
      <span className="flex-1" />
      <NotificationBell type="admin" sessionReady={sessionReady} />
    </div>
    <div className="shrink-0 space-y-1 px-3 py-2">
      <Button variant="secondary" onClick={onSearch} className="w-full !justify-start" aria-label="Search pages"><Search size={18} aria-hidden /><span className="flex-1 text-left">Search</span><kbd className="text-14 font-normal">⌘K</kbd></Button>
      <Button variant="ghost" onClick={onAsk} className="w-full !justify-start"><Sparkles size={18} aria-hidden />Ask</Button>
    </div>
    <nav aria-label="Admin workspaces" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <PinnedWorkspaceLinks onNavigate={onClose} />
      {['Daily', 'Manage'].map((section) => {
        const entries = groups.filter((group) => group.section === section);
        return entries.length > 0 && <div key={section} role="group" aria-label={section} className="mb-2">
          <h2 className="admin-nav-section-label m-0 px-3 pb-1 pt-2 text-14 font-medium">{section}</h2>
          {entries.map((group) => <WorkspaceGroup key={group.id} group={group} onNavigate={onClose} unreadCount={unreadCount} />)}
        </div>;
      })}
    </nav>
    <div className="shrink-0 border-t border-zinc-200 px-2 py-2">
      <div className="flex items-center gap-2 rounded px-3 py-2">
        {darkMode ? <Sun size={18} strokeWidth={1.75} className="shrink-0 text-zinc-600" aria-hidden /> : <Moon size={18} strokeWidth={1.75} className="shrink-0 text-zinc-600" aria-hidden />}
        <span id={darkModeLabelId} className="min-w-0 flex-1 text-14 font-normal text-zinc-900">Dark mode</span>
        <Switch checked={darkMode} onChange={(on) => setDarkMode(on)} aria-labelledby={darkModeLabelId} />
      </div>
      <div className="mt-2 flex items-center gap-2 px-2">
        <div className="min-w-0 flex-1"><div className="truncate text-14 font-medium">{user?.name || 'Staff'}</div>
          <div className="text-14 text-zinc-500">{user?.role === 'admin' ? 'Admin' : 'Technician'}</div></div>
        <Button variant="ghost" onClick={onLogout} aria-label="Sign out" className="shrink-0 !px-3"><LogOut size={18} aria-hidden /></Button>
      </div>
    </div>
  </UiSurface>;
}
