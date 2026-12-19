// admin-ui-standard: v1
import { useId, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, LogOut, Moon, Pin, Search, Sparkles, Sun } from 'lucide-react';
import { Button, Switch, UiSurface } from '../ui';
import { cn } from '../ui/cn';
import useAdminNavigation from '../../hooks/useAdminNavigation';
import { markUsageSource } from '../../lib/adminUsage';
import { preloadAdminRouteOnIntent } from '../../lib/adminRoutePreload';
import NotificationBell from '../NotificationBell';

const rowClass = 'admin-nav-item ui-control ui-action ui-control-compact flex w-full min-w-0 items-center gap-2.5 rounded-[10px] text-left text-14 font-medium no-underline';

function UnreadPill({ count }) {
  if (!(count > 0)) return null;
  return <>
    <span className="sr-only">, {count} {count === 1 ? 'conversation' : 'conversations'} needing a reply</span>
    <span aria-hidden className="rounded-full bg-alert-hover px-1.5 text-14 text-white">{count > 99 ? '99+' : count}</span>
  </>;
}

export function WorkspaceLink({ item, children, active, onNavigate, source = 'sidebar', className }) {
  const location = useLocation();
  const warmRoute = () => preloadAdminRouteOnIntent(item.path);
  return <Link to={item.path} aria-current={active ? 'page' : undefined}
    className={cn(rowClass, className)}
    onPointerEnter={warmRoute}
    onFocus={warmRoute}
    onTouchStart={warmRoute}
    onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      if (`${location.pathname}${location.search}${location.hash}` !== item.path) markUsageSource(source);
      onNavigate?.();
    }}>{children || item.label}</Link>;
}

function AlwaysOpenWorkspaceGroup({ items, activeItemId, onNavigate, unreadCount, source }) {
  return <div className="space-y-0.5">
    {items.map((item) => {
      const ItemIcon = item.icon;
      return <WorkspaceLink key={item.id} item={item} active={activeItemId === item.id} onNavigate={onNavigate} source={source}>
        {ItemIcon && <ItemIcon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden />}
        <span className="min-w-0 flex-1">{item.label}</span>
        {item.id === 'communications' && <UnreadPill count={unreadCount} />}
      </WorkspaceLink>;
    })}
  </div>;
}

function WorkspaceGroupChildren({ panelId, isExpanded, items, activeItemId, onNavigate, source }) {
  return <ul id={panelId} hidden={!isExpanded} className="admin-nav-children m-0 list-none p-0">
    {items.map((item) => {
      const ItemIcon = item.icon;
      return <li key={item.id} className="admin-nav-child-item">
        <WorkspaceLink item={item} active={activeItemId === item.id} onNavigate={onNavigate} source={source} className="admin-nav-child-link !px-2.5 !gap-2">
          {ItemIcon && <ItemIcon size={16} strokeWidth={1.65} className="admin-nav-child-icon shrink-0" aria-hidden />}
          <span className="min-w-0 flex-1">{item.label}</span>
        </WorkspaceLink>
      </li>;
    })}
  </ul>;
}

function WorkspaceGroupHeader({ group, hint, panelId, isExpanded, isActive, hasChildren, activeItemId, unreadCount, onNavigate, onToggle, source }) {
  const Icon = group.icon;
  const description = hint ? { 'aria-label': group.label, 'aria-describedby': panelId + '-hint' } : {};
  const label = <><Icon size={18} strokeWidth={1.75} className="shrink-0" aria-hidden /><span className="min-w-0 flex-1">{group.label}
      {hint && <span id={panelId + '-hint'} className="office-menu-hint">{hint}</span>}
    </span>
    {group.id === 'communications' && <UnreadPill count={unreadCount} />}</>;
  const expansion = <ChevronDown size={16} aria-hidden className={cn('shrink-0 transition-transform', isExpanded && 'rotate-180')} />;
  return <div className={cn('admin-nav-group-header flex items-stretch rounded-[10px]', isExpanded && 'admin-nav-group-open', isActive && 'admin-nav-group-active')}>
    {group.target ? <WorkspaceLink item={group.target} active={isActive && activeItemId === group.target.id} onNavigate={onNavigate} source={source}>
      {label}
    </WorkspaceLink> : <Button variant="ghost" className={rowClass} {...description} aria-expanded={isExpanded} aria-controls={panelId} onClick={onToggle}>
      {label}{expansion}
    </Button>}
    {group.target && hasChildren && <Button variant="ghost" aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${group.label}`} aria-expanded={isExpanded} aria-controls={panelId}
      onClick={onToggle} className="shrink-0 !px-2 min-w-[36px] max-lg:min-w-11 [@media(any-pointer:coarse)]:min-w-11">{expansion}</Button>}
  </div>;
}

export function WorkspaceGroup({ group, hint, onNavigate, unreadCount, source = 'sidebar' }) {
  const panelId = useId();
  const section = useRef(null);
  const { expanded, toggleGroup, selection } = useAdminNavigation();
  // Always-open groups (Daily) render their items directly as one-click rows
  // with icons so core screens never sit behind a chevron.
  if (group.alwaysOpen) {
    return <AlwaysOpenWorkspaceGroup items={group.items} activeItemId={selection.itemId} onNavigate={onNavigate} unreadCount={unreadCount} source={source} />;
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
  return <div ref={section} className="admin-workspace-group">
    <WorkspaceGroupHeader group={group} hint={hint} panelId={panelId} isExpanded={isExpanded} isActive={selection.groupId === group.id}
      hasChildren={hasChildren} activeItemId={selection.itemId} unreadCount={unreadCount} onNavigate={onNavigate} onToggle={toggle} source={source} />
    {hasChildren && <WorkspaceGroupChildren panelId={panelId} isExpanded={isExpanded} items={children} activeItemId={selection.itemId} onNavigate={onNavigate} source={source} />}
  </div>;
}

export function PinnedWorkspaceLinks({ onNavigate, source = 'sidebar' }) {
  const { pinnedItems, selection } = useAdminNavigation();
  if (!pinnedItems.length) return null;
  return <div role="group" aria-label="Pinned pages" className="mb-2">
    <h2 className="admin-nav-section-label m-0 px-3 pb-1 pt-2 text-14 font-medium">Pinned</h2>
    {pinnedItems.map((item) => <WorkspaceLink key={item.id} item={item} source={source} active={source !== 'more' && selection.itemId === item.id} onNavigate={onNavigate}>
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
    <div className="shrink-0 space-y-1.5 px-3 py-2">
      <Button variant="primary" onClick={onSearch} className="min-h-11 w-full !justify-start" aria-label="Search pages"><Search size={18} aria-hidden /><span className="flex-1 text-left">Search</span><kbd className="text-14 font-normal">⌘K</kbd></Button>
      <Button variant="primary" onClick={onAsk} className="min-h-11 w-full !justify-start"><Sparkles size={18} aria-hidden />Ask</Button>
    </div>
    <nav aria-label="Admin workspaces" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <PinnedWorkspaceLinks onNavigate={onClose} />
      {['Daily', 'Manage'].map((section) => {
        const entries = groups.filter((group) => group.section === section);
        return entries.length > 0 && <div key={section} role="group" aria-label={section} className="admin-nav-section mb-2">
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
        <Button variant="ghost" onClick={onLogout} aria-label="Sign out" className="min-h-11 min-w-11 shrink-0 !px-3"><LogOut size={18} aria-hidden /></Button>
      </div>
    </div>
  </UiSurface>;
}
