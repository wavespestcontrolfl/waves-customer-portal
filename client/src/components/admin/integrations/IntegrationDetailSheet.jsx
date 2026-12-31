// admin-ui-standard: v1
import React from "react";
import {
  ActionFeedback,
  Badge,
  Button, CloseButton,
  buttonStyles,
  Sheet,
  SheetBody,
  SheetHeader,
} from "../../ui";
import { BrandLogo } from "../BrandLogo";
import { formatRelativeCheck } from "./integrationsHubCatalog";

function resolveConnectAction(signin, part, oauth) {
  if (!part.canConnect) return null;
  if (signin === "gbp") {
    return { loading: oauth.busyGbpId === part.id, onClick: () => oauth.onConnectGbp(part.id) };
  }
  if (signin === "linkedin") {
    return { loading: oauth.busyLinkedin, onClick: oauth.onConnectLinkedin };
  }
  if (signin === "gmail") {
    return { loading: oauth.busyGmail, onClick: oauth.onConnectGmail };
  }
  if (signin === "bouncie") {
    return { loading: oauth.busyBouncie, onClick: oauth.onConnectBouncie };
  }
  return null;
}

function ConnectionRow({ part, signin, oauth }) {
  const action = resolveConnectAction(signin, part, oauth);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline border-zinc-200 py-3 first:border-t-0">
      <div className="min-w-0 flex-1">
        <div className="font-medium text-ink-primary">{part.label}</div>
        <div className="mt-0.5 text-ui-caption text-ink-secondary">
          {part.detail || part.statusLabel}
        </div>
      </div>
      {action ? (
        <Button variant="primary" loading={action.loading} onClick={action.onClick}>
          {part.connected ? "Reconnect" : "Connect"}
        </Button>
      ) : (
        <Badge tone={part.tone} dot className="shrink-0">
          {part.statusLabel}
        </Badge>
      )}
    </div>
  );
}

function ConnectionSection({ item, oauth }) {
  const parts = item.parts || [];
  const externalRoute = item.externalRoute || null;

  return (
    <section>
      <h3 className="mb-1 text-14 font-medium text-ink-primary">
        {parts.length > 1 ? "Connections" : "Connection"}
      </h3>
      {item.notConfiguredMessage ? (
        <p className="text-ui-body text-ink-secondary">{item.notConfiguredMessage}</p>
      ) : parts.length > 0 ? (
        <div>
          {parts.map((part) => (
            <ConnectionRow
              key={part.id}
              part={part}
              signin={item.signin}
              oauth={oauth}
            />
          ))}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 py-2">
          <span className="font-medium text-ink-primary">{item.name}</span>
          <Badge tone={item.badgeTone} dot>{item.badgeLabel}</Badge>
        </div>
      )}
      {externalRoute && (
        <div className="mt-3 flex justify-end border-t border-hairline border-zinc-200 pt-3">
          <a
            href={externalRoute.to}
            className={buttonStyles({ variant: "primary", density: "comfortable" })}
          >
            {externalRoute.label}
          </a>
        </div>
      )}
    </section>
  );
}

function UsedByAndFeatures({ item }) {
  // Only a gate has an on/off state. Tags say what the service is for.
  const gateText = item.gates.map((g) => `${g.label}: ${g.enabled ? "On" : "Off"}`).join(" · ");

  return (
    <>
      {item.activityText && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">Activity</h3>
          <p className="text-ui-body text-ink-secondary u-nums">{item.activityText}</p>
        </section>
      )}
      {item.usedBy.length > 0 && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">Used by</h3>
          <p className="text-ui-body text-ink-secondary">{item.usedBy.join(" · ")}</p>
        </section>
      )}
      {!gateText && item.tags.length > 0 && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">Used for</h3>
          <p className="text-ui-body text-ink-secondary">{item.tags.join(" · ")}</p>
        </section>
      )}
      {gateText && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">What is on</h3>
          <p className="text-ui-body text-ink-secondary">{gateText}</p>
        </section>
      )}
    </>
  );
}

function TechnicalDetails({ item }) {
  const envRows = item.env || [];
  if (envRows.length === 0 && !item.expiryLabel) return null;

  return (
    <details className="waves-integration-tech border-t border-hairline border-zinc-200 pt-2">
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-[var(--waves-ocean)]">
        Technical details
      </summary>
      <div className="space-y-2 pb-2 pt-1 text-ui-caption text-ink-secondary">
        {item.expiryLabel && (
          <p className="u-nums">Current access token expires {item.expiryLabel}.</p>
        )}
        {envRows.length > 0 && (
          <ul className="space-y-1.5">
            {envRows.map((env) => (
              <li key={env.key} className="break-all">
                {env.present ? "Present" : "Missing"} · {env.key}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function HealthCheckSection({ item, checking, checkError, healthLoadError, onRetryHealth, onCheckAll }) {
  const isSync = item.checkMode === "sync";
  const statusLine = item.lastCheckedAt
    ? formatRelativeCheck(item.lastCheckedAt, item.checkMode)
    : isSync ? "No sync yet" : "No check yet";
  // Only a status that no check can refresh carries a line saying so.
  const staleNote = item.syncOnly && (item.id === "google_lsa"
    ? "Last sync status only. Google LSA has no live key check."
    : "Last run status only. No live ping runs on check.");

  return (
    <section className="space-y-3 border-t border-hairline border-zinc-200 pt-4">
      {checkError && <ActionFeedback error>Failed to refresh checks: {checkError}</ActionFeedback>}
      {healthLoadError && (
        <ActionFeedback error onRetry={onRetryHealth}>
          Failed to reload integrations: {healthLoadError}
        </ActionFeedback>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-ink-primary u-nums">
            {statusLine}
          </div>
          {staleNote && <p className="text-ui-caption text-ink-tertiary">{staleNote}</p>}
        </div>
        {!item.syncOnly && (
          <Button variant="primary" loading={checking} onClick={onCheckAll}>Check</Button>
        )}
      </div>
    </section>
  );
}

export default function IntegrationDetailSheet({
  item, onClose, checking, checkError, healthLoadError, onRetryHealth, onCheckAll,
  busyGbpId, busyLinkedin, busyGmail, busyBouncie, connectError,
  onConnectGbp, onConnectLinkedin, onConnectGmail, onConnectBouncie, onRetryGbp, onRetryLinkedin,
}) {
  const retryHandler = item?.signin === "gbp" ? onRetryGbp : item?.signin === "linkedin" ? onRetryLinkedin : null;
  const oauth = {
    busyGbpId, busyLinkedin, busyGmail, busyBouncie,
    onConnectGbp, onConnectLinkedin, onConnectGmail, onConnectBouncie,
  };

  return (
    <Sheet swipeToClose open={Boolean(item)} onClose={onClose} width="sm" ariaLabel={item ? `${item.name} details` : "Integration details"}>
      {item && (
        <>
          <SheetHeader className="gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <BrandLogo logo={item.logo} name={item.name} />
              <div className="min-w-0">
                <h2 className="truncate text-16 font-medium text-ink-primary">{item.name}</h2>
                <p className="truncate text-ui-caption text-ink-tertiary">{item.categoryLabel}</p>
              </div>
            </div>
            <CloseButton onClick={onClose} />
          </SheetHeader>

          <SheetBody className="space-y-5">
            <div className="space-y-2">
              <Badge tone={item.badgeTone} dot>{item.badgeLabel}</Badge>
              {item.description && <p className="text-ui-body text-ink-secondary">{item.description}</p>}
              {/* A problem that a connection row below already names is not said twice. */}
              {item.problemMessage && !(item.parts || []).some((part) => part.detail === item.problemMessage) && (
                <ActionFeedback error>{item.problemMessage}</ActionFeedback>
              )}
              {connectError && <ActionFeedback error>{connectError}</ActionFeedback>}
              {item.loadError && <ActionFeedback error onRetry={retryHandler}>{item.loadError}</ActionFeedback>}
            </div>

            <ConnectionSection item={item} oauth={oauth} />
            <UsedByAndFeatures item={item} />
            <HealthCheckSection
              item={item}
              checking={checking}
              checkError={checkError}
              healthLoadError={healthLoadError}
              onRetryHealth={onRetryHealth}
              onCheckAll={onCheckAll}
            />
            <TechnicalDetails item={item} />
          </SheetBody>
        </>
      )}
    </Sheet>
  );
}
