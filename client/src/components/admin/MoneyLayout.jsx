import React, { useContext } from "react";
import { AdminMobileTitleContext } from "./AdminMobileTitleContext";
import AdminSectionNav from "./AdminSectionNav";
import { keysOf, TabSwipe } from "./PageSwipe";
import { cn } from "../ui";
import "./moneyLayout.css";

export function MoneyHeader({ title, icon: Icon, right }) {
  const repeated = useContext(AdminMobileTitleContext) === title;
  return (
    <header data-swipe-still className={cn("money-header", repeated && "money-repeat-title")}>
      <div className="money-title">
        {Icon && (
          <div className="money-title-icon" aria-hidden="true">
            <Icon size={18} strokeWidth={1.9} />
          </div>
        )}
        <h1 className="money-h1">{title}</h1>
      </div>
      {right && <div className="money-header-right">{right}</div>}
    </header>
  );
}

function MoneyTabs({ label, sections, activeKey, onChange, secondary }) {
  return (
    <AdminSectionNav items={sections} active={activeKey} label={label} className={secondary ? "money-subnav" : "money-nav"}>
      {sections.map(({ key, label: name }) => (
        <button
          key={key}
          type="button"
          aria-current={key === activeKey ? "page" : undefined}
          onClick={() => onChange(key)}
          className={cn(secondary ? "money-subnav-tab" : "money-nav-tab", "u-focus-ring")}
        >
          {name}
        </button>
      ))}
    </AdminSectionNav>
  );
}

export function MoneySectionNav({
  label, sections, activeKey, onChange,
  secondarySections, secondaryActiveKey, onSecondaryChange, secondaryAriaLabel, swipe,
}) {
  return (
    <div className="money-nav-shell" data-swipe-still>
      <TabSwipe on={swipe} sections={keysOf(sections)} active={activeKey} onSelect={onChange}
        secondary={{ sections: keysOf(secondarySections), active: secondaryActiveKey, onSelect: onSecondaryChange }} />
      <div className="money-nav-bar">
        <MoneyTabs sections={sections} activeKey={activeKey} label={label} onChange={onChange} />
      </div>
      {secondarySections?.length > 0 && (
        <MoneyTabs secondary sections={secondarySections} activeKey={secondaryActiveKey}
          label={secondaryAriaLabel} onChange={onSecondaryChange} />
      )}
    </div>
  );
}

// Three or more boxes are one line that swipes on a phone, the next box cut off at the edge (owner 2026-12-30).
// A red one comes first, so a swipe never hides a warning.
export function MoneySummaryGrid({ items, className }) {
  const slides = items.length > 2;
  const isRed = (item) => Boolean(item.alert || item.extra);
  const ordered = slides ? [...items.filter(isRed), ...items.filter((item) => !isRed(item))] : items;
  return (
    <div className={cn("money-stats", slides && "money-stats-slide", className)} data-own-swipe={slides || undefined}>
      {ordered.map((item) => {
        const content = (
          <>
            <div className="money-stat-label">{item.label}</div>
            <strong className={cn("money-stat-value", item.alert && "text-alert-fg", item.value?.length > 10 && "money-stat-value-long")}>
              {item.value}
            </strong>
            {item.sub != null && (
              <div className={cn("money-stat-sub", item.accentSub && "money-stat-sub-link")}>
                {item.sub}
              </div>
            )}
            {item.extra}
          </>
        );
        if (item.onClick) {
          return (
            <button
              key={item.key || item.label}
              type="button"
              onClick={item.onClick}
              className="money-stat money-stat-button u-focus-ring"
            >
              {content}
            </button>
          );
        }
        return (
          <div key={item.key || item.label} className="money-stat">
            {content}
          </div>
        );
      })}
    </div>
  );
}

export function MoneySectionCard({ title, right, className, children }) {
  return (
    <section className={cn("money-card", className)}>
      <div className="money-card-head">
        <h2 className="money-card-title">{title}</h2>
        {right != null && (
          typeof right === "string" ? <span className="money-card-meta">{right}</span> : right
        )}
      </div>
      {children}
    </section>
  );
}
