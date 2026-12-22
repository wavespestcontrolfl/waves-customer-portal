// admin-ui-standard: v1
import React from "react";
import { Badge, cn } from "../../ui";

export function IntegrationLogoTile({ logo, name }) {
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return (
    <span className="waves-integration-logo-tile" aria-hidden="true">
      {logo ? (
        <img src={logo} alt="" className="waves-integration-logo-img" />
      ) : (
        <span>{initial}</span>
      )}
    </span>
  );
}

export default function IntegrationCard({ item, onOpen }) {
  const hasProblem = item.state === "needs_attention" || item.state === "expiring";
  const actionCue = item.state === "not_set_up" ? "Set up" : "Manage";

  const handleClick = (event) => {
    event.currentTarget.focus({ preventScroll: true });
    onOpen(item.id);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      className={cn(
        "ui-card waves-integration-card u-focus-ring flex w-full min-w-0 flex-col gap-2.5 p-4 text-left",
        hasProblem && "border-alert-fg",
      )}
    >
      <div className="grid w-full grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-2.5">
        <IntegrationLogoTile logo={item.logo} name={item.name} />
        <div className="min-w-0">
          <div className="truncate text-14 font-medium leading-[1.4] text-ink-primary">
            {item.name}
          </div>
          <div className="truncate text-ui-caption text-ink-tertiary">
            {item.categoryLabel}
          </div>
        </div>
        <Badge tone={item.badgeTone} dot className="shrink-0">
          {item.badgeLabel}
        </Badge>
      </div>

      {hasProblem && item.problemMessage ? (
        <p className="rounded-md bg-alert-bg px-2.5 py-1.5 text-ui-body text-alert-fg">
          {item.problemMessage}
        </p>
      ) : (
        <p className="truncate text-ui-body text-ink-secondary md:whitespace-normal md:overflow-visible md:text-clip">
          {item.description}
        </p>
      )}

      {item.tags.length > 0 && (
        <p className="hidden text-ui-caption text-ink-tertiary md:block">
          {item.tags.join(" · ")}
        </p>
      )}

      {item.activityText && (
        <p className="truncate text-ui-caption font-medium text-ink-secondary u-nums">
          {item.activityText}
        </p>
      )}

      <div className="mt-auto flex w-full items-center justify-between gap-2 border-t border-hairline border-zinc-200 pt-2.5 text-ui-caption">
        <span className="truncate text-ink-tertiary u-nums">{item.footerText}</span>
        <span className="shrink-0 font-medium text-[var(--waves-ocean)]">
          {actionCue} ›
        </span>
      </div>
    </button>
  );
}
