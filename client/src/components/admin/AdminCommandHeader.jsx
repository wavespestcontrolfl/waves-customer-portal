// admin-ui-standard: v1
import React, { useContext, useEffect, useRef, useState } from "react";
import AdminSectionNav, { revealRowButton } from "./AdminSectionNav";
import { AdminMobileTitleContext } from "./AdminMobileTitleContext";
import { keysOf, TabSwipe } from "./PageSwipe";
import { ChevronDown } from "lucide-react";
import { Button, cn, useUiDensity } from "../ui";

const PRESENTATIONS = {
  framed: {
    frame: "overflow-hidden rounded-md border-hairline border-zinc-200 bg-white",
    heading: "gap-2 px-3 py-2 md:gap-3 md:px-4 md:py-3",
    titleSize: "text-18 md:text-22",
    divider: "border-b border-hairline border-zinc-200",
    nav: "u-scroll-strip flex p-1 md:grid md:gap-1 md:overflow-visible md:p-2",
    item: "inline-flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap px-3 border-0 border-b-2 border-solid bg-transparent text-12 font-medium uppercase leading-tight tracking-label u-focus-ring transition-colors md:h-9 md:min-w-0 md:shrink md:justify-center md:gap-2 md:whitespace-normal md:text-center md:rounded-sm md:border-hairline",
    selected: "border-zinc-900 text-zinc-900 md:bg-zinc-900 md:text-white",
    idle: "border-transparent text-ink-secondary hover:text-zinc-900 md:border-zinc-200 md:bg-white md:text-zinc-700 md:hover:bg-zinc-50",
  },
  workspace: {
    frame: "ui-workspace-command",
    heading: "ui-workspace-command-heading",
    titleSize: "text-22",
    nav: "ui-workspace-nav",
    item: "ui-workspace-nav-action u-focus-ring",
  },
};

function useDismissMenu(open, setOpen, triggerRef, menuRef) {
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      const target = event.target;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus?.();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, setOpen, triggerRef, menuRef]);
}

function OverflowSectionsTrigger({ triggerRef, items, activeKey, open, onToggle, label, presentation }) {
  if (!items.length) return null;
  const activeItem = items.find((item) => item.key === activeKey) || null;
  return (
    <button
      ref={triggerRef}
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-current={activeItem ? "page" : undefined}
      onClick={onToggle}
      className={cn(
        presentation.item,
        activeItem ? presentation.selected : presentation.idle,
      )}
    >
      {activeItem ? `${label} (${activeItem.label})` : label}
      <ChevronDown size={15} strokeWidth={1.8} aria-hidden />
    </button>
  );
}

function OverflowSectionsPanel({ open, menuRef, items, activeKey, onChange, onClose, label }) {
  if (!open || !items.length) return null;
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      className="absolute right-0 top-full z-30 mt-1 min-w-[200px] max-w-[calc(100vw-24px)] rounded-md border border-zinc-200 bg-white py-1 shadow-lg"
    >
      {items.map(({ key, label: itemLabel }) => {
        const selected = key === activeKey;
        return (
          <button
            key={key}
            type="button"
            role="menuitem"
            aria-current={selected ? "page" : undefined}
            onClick={() => {
              onClose();
              onChange?.(key);
            }}
            className={cn(
              "flex min-h-11 w-full items-center justify-between px-3 py-2 text-left text-14 hover:bg-zinc-100",
              selected ? "font-bold text-zinc-900 bg-zinc-50" : "font-normal text-zinc-700",
            )}
          >
            {itemLabel}
          </button>
        );
      })}
    </div>
  );
}

const HEADER_DEFAULTS = {
  sections: [],
  overflowSections: [],
  overflowLabel: "More",
  navGridClassName: "grid-cols-2 lg:grid-cols-4",
  secondarySections: [],
  secondaryNavGridClassName: "grid-cols-2 lg:grid-cols-4",
  headingLevel: 1,
  sticky: true,
  variant: "workspace",
};

function withHeaderDefaults(rawProps) {
  const merged = { ...HEADER_DEFAULTS };
  for (const [key, value] of Object.entries(rawProps)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const PHONE_TITLE_ALIASES = {
  Recovery: "Billing recovery",
  Social: "Social media",
  Matching: "Price match",
};

function usePhoneHeadingClass(title, headingLevel) {
  const phoneTitle = useContext(AdminMobileTitleContext);
  if (!phoneTitle || !title || headingLevel !== 1) return "";
  return phoneTitle === title || PHONE_TITLE_ALIASES[phoneTitle] === title
    ? "waves-repeat-heading"
    : "";
}

// A partially visible action can get keyboard focus without the browser revealing its label.
function revealFocusedAction({ currentTarget, target }) {
  if (target.matches(":focus-visible")) revealRowButton(currentTarget, target);
}

function actionRowProps(variant, actions) {
  const quiet = actions.every((item) => item.variant === "ghost");
  const canScroll = variant === "workspace" && actions.length > 2;
  return {
    className: cn("ui-command-actions", quiet && "ui-command-way-out"),
    onFocus: canScroll ? revealFocusedAction : undefined,
  };
}

// Put primary actions first for phones and keyboard users. Desktop places them on the right.
function orderHeaderActions(actions, action) {
  const resolved = actions?.length ? actions : [action].filter(Boolean);
  return [
    ...resolved.filter((item) => !item.variant || item.variant === "primary"),
    ...resolved.filter((item) => item.variant && item.variant !== "primary"),
  ];
}

// workspaceKey: a stable name for page CSS (data-workspace-key), so a page can
// rename its visible title without losing its styles.
// swipe: on a phone, a sideways finger on the page opens the next section. The header must be a direct child of the page.
export default function AdminCommandHeader(rawProps) {
  const {
    title,
    icon: Icon,
    action,
    actions,
    sections,
    overflowSections,
    overflowLabel,
    activeKey,
    onSectionChange,
    ariaLabel,
    navGridClassName,
    // Optional second tab row, for hub pages whose active area has its own
    // sub-sections (Pricing → Logic & Margins, Contracts → Templates). Rendered
    // inside the same card so a page never stacks two headers.
    secondarySections,
    secondaryActiveKey,
    onSecondaryChange,
    secondaryAriaLabel,
    secondaryNavGridClassName,
    className,
    headingLevel,
    sticky,
    variant,
  } = withHeaderDefaults(rawProps);
  const density = useUiDensity();
  const presentation = PRESENTATIONS[variant];
  const orderedActions = orderHeaderActions(actions, action);
  const Heading = headingLevel === 2 ? "h2" : "h1";
  const sectionCount = sections.length + overflowSections.length;
  const hasSections = sectionCount > 0;
  const hasSecondary = secondarySections.length > 0;
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowTriggerRef = useRef(null);
  const overflowMenuRef = useRef(null);
  useDismissMenu(overflowOpen, setOverflowOpen, overflowTriggerRef, overflowMenuRef);

  const phoneHeadingClass = usePhoneHeadingClass(title, headingLevel);
  const controlCount = orderedActions.length + sectionCount + secondarySections.length;
  if (phoneHeadingClass && controlCount === 0) return <h1 className="sr-only">{title}</h1>;

  const renderSections = (list, active, onChange) =>
    list.map(({ key, label, className: sectionClassName }) => {
      const isActive = active === key;
      return (
        <button
          key={key}
          type="button"
          onClick={() => onChange?.(key)}
          aria-current={isActive ? "page" : undefined}
          className={cn(
            // Workspace sections stay on one row and scroll when the
            // available width cannot fit every section target.
            presentation.item,
            isActive ? presentation.selected : presentation.idle,
            sectionClassName,
          )}
        >
          {label}
        </button>
      );
    });

  return (
    <div
      className={cn(
        // Sticky at md+ only. Below md the header scrolls with the page:
        // a sticky header that tracked --vv-offset-top jumped to the top of
        // the visual viewport whenever iOS panned for a focused field, and
        // on hub pages with 6-8 sections it was taller than the space the
        // keyboard leaves — so it covered the field being typed in (the SMS
        // composer bug). Not being sticky removes the coupling entirely; the
        // fixed shell bar still tracks the pan on its own. At md+ there is
        // no fixed bar and top-0 pins below the 24px page padding; while a
        // ui-command-sticky header is on the page, index.css fills that
        // padding with a page-colour band so scrolled text cannot show
        // above it. z-20 stays under the shell chrome (top bar 90 / tab bar
        // 95 / backdrop 99 / sidebar 100) and Dialog overlays.
        sticky && "ui-command-sticky md:sticky md:top-0",
        "relative z-20 mb-4 md:mb-5 md:bg-surface-page md:pb-3",
        className,
      )}
    ><TabSwipe on={rawProps.swipe} sections={keysOf(sections)} active={activeKey} onSelect={onSectionChange} secondary={{ sections: keysOf(secondarySections), active: secondaryActiveKey, onSelect: onSecondaryChange }} />
      <div className={presentation.frame} data-workspace={title} data-workspace-key={rawProps.workspaceKey}>
        <div
          className={cn(
            presentation.heading,
            "ui-command-heading",
            phoneHeadingClass,
            hasSections && presentation.divider,
          )}
        >
          <div className="ui-command-title flex min-w-0 items-center gap-2 md:gap-3">
            <div className="ui-command-icon h-8 w-8 md:h-9 md:w-9 rounded-sm bg-zinc-900 text-white flex items-center justify-center flex-shrink-0">
              {Icon && <Icon size={17} strokeWidth={1.9} aria-hidden />}
            </div>
            <Heading
              className={cn(
                "m-0 min-w-0 font-medium tracking-normal text-zinc-900",
                headingLevel === 2
                  ? "text-16 md:text-18"
                  : density === "legacy"
                    ? presentation.titleSize
                    : "text-22 leading-[1.3]",
              )}
            >
              {title}
            </Heading>
          </div>
          {orderedActions.length > 0 && (
            <div {...actionRowProps(variant, orderedActions)}>
              {orderedActions.map((item) => {
                const ActionIcon = item.icon;
                return (
                  <Button
                    key={item.key || item.label}
                    density="comfortable"
                    // Every header action is a yellow button; only a quiet
                    // "ghost" way out differs (phone-first standard, rule 2).
                    variant={item.variant === "ghost" ? "ghost" : "primary"}
                    className={cn("ui-command-action", item.className)}
                    aria-label={item["aria-label"]} onClick={item.onClick}
                    disabled={item.disabled}
                    aria-disabled={item.disabled || undefined}
                  >
                    {ActionIcon && (
                      <ActionIcon size={15} strokeWidth={1.9} aria-hidden />
                    )}
                    <span>{item.label}</span>
                  </Button>
                );
              })}
            </div>
          )}
        </div>
        {rawProps.beforeSections}
        {hasSections && (
          <AdminSectionNav
            workspace={variant === "workspace"}
            label={ariaLabel || `${title} section`}
            className={cn(presentation.nav, navGridClassName)}
            active={activeKey}
            items={[...sections, ...overflowSections]}
          >
            {renderSections(sections, activeKey, onSectionChange)}
            <OverflowSectionsTrigger
              triggerRef={overflowTriggerRef}
              items={overflowSections}
              activeKey={activeKey}
              open={overflowOpen}
              onToggle={() => setOverflowOpen((value) => !value)}
              label={overflowLabel}
              presentation={presentation}
            />
          </AdminSectionNav>
        )}
        {hasSecondary && (
          <AdminSectionNav
            workspace={variant === "workspace"}
            active={secondaryActiveKey}
            items={secondarySections}
            label={secondaryAriaLabel || `${title} sub-section`}
            className={cn(
              presentation.nav,
              // The second row is plain words, so it reads as part of the selected section.
              "ui-workspace-subnav",
              secondaryNavGridClassName,
            )}
          >
            {renderSections(secondarySections, secondaryActiveKey, onSecondaryChange)}
          </AdminSectionNav>
        )}
      </div>
      <OverflowSectionsPanel
        open={overflowOpen}
        menuRef={overflowMenuRef}
        items={overflowSections}
        activeKey={activeKey}
        onChange={onSectionChange}
        onClose={() => setOverflowOpen(false)}
        label={overflowLabel}
      />
    </div>
  );
}
