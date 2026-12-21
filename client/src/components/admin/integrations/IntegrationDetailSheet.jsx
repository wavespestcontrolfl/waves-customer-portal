// admin-ui-standard: v1
import React from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Sheet,
  SheetBody,
  SheetHeader,
} from "../../ui";
import { IntegrationLogoTile } from "./IntegrationCard";
import { formatRelativeCheck } from "./integrationsHubCatalog";

function ConnectionRow({ part, signin, busyGbpId, busyLinkedin, onConnectGbp, onConnectLinkedin }) {
  const isGbp = signin === "gbp" && part.canConnect;
  const isLinkedin = signin === "linkedin" && part.canConnect;
  const loading = isGbp ? busyGbpId === part.id : isLinkedin ? busyLinkedin : false;
  const buttonLabel = loading ? "Opening..." : part.connected ? "Reconnect" : "Connect";

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline border-zinc-200 py-3 first:border-t-0">
      <div className="min-w-0 flex-1">
        <div className="font-medium text-ink-primary">{part.label}</div>
        <div className="mt-0.5 text-ui-caption text-ink-secondary">
          {part.detail || part.statusLabel}
        </div>
      </div>
      {isGbp && (
        <Button variant="primary" loading={loading} onClick={() => onConnectGbp(part.id)}>
          {buttonLabel}
        </Button>
      )}
      {isLinkedin && (
        <Button variant="primary" loading={loading} onClick={onConnectLinkedin}>
          {buttonLabel}
        </Button>
      )}
      {!isGbp && !isLinkedin && (
        <Badge tone={part.tone} dot className="shrink-0">
          {part.statusLabel}
        </Badge>
      )}
    </div>
  );
}

function ConnectionSection({ item, busyGbpId, busyLinkedin, onConnectGbp, onConnectLinkedin }) {
  const parts = item.parts || [];
  const hasSignin = item.signin === "gbp" || item.signin === "linkedin";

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
              busyGbpId={busyGbpId}
              busyLinkedin={busyLinkedin}
              onConnectGbp={onConnectGbp}
              onConnectLinkedin={onConnectLinkedin}
            />
          ))}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 py-2">
          <span className="font-medium text-ink-primary">{item.name}</span>
          <Badge tone={item.badgeTone} dot>{item.badgeLabel}</Badge>
        </div>
      )}
      {!hasSignin && (
        <p className="mt-1 text-ui-caption text-ink-tertiary">
          This service uses a key stored on the server. There is no sign-in to redo.
        </p>
      )}
    </section>
  );
}

function UsedByAndFeatures({ item }) {
  const hasFeatures = item.tags.length > 0 || item.gates.length > 0;
  const featureText = item.gates.length > 0
    ? item.gates.map((g) => `${g.label}: ${g.enabled ? "On" : "Off"}`).join(" · ")
    : item.tags.join(" · ");

  return (
    <>
      {item.usedBy.length > 0 && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">Used by</h3>
          <p className="text-ui-body text-[var(--waves-ocean)]">{item.usedBy.join(" · ")}</p>
        </section>
      )}
      {hasFeatures && (
        <section>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">What is on</h3>
          <p className="text-ui-body text-ink-secondary">{featureText}</p>
          <p className="mt-1 text-ui-caption text-ink-tertiary">
            Change switches under Advanced &gt; Features.
          </p>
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
            {item.lastCheckedAt ? formatRelativeCheck(item.lastCheckedAt) : "No check yet"}
          </div>
          <p className="text-ui-caption text-ink-tertiary">
            Checks also run on their own during the day.
          </p>
        </div>
        <Button variant="primary" loading={checking} onClick={onCheckAll}>
          {checking ? "Checking..." : "Check now"}
        </Button>
      </div>
    </section>
  );
}

export default function IntegrationDetailSheet({
  item, onClose, checking, checkError, healthLoadError, onRetryHealth, onCheckAll,
  busyGbpId, busyLinkedin, connectError, onConnectGbp, onConnectLinkedin, onRetryGbp, onRetryLinkedin,
}) {
  const retryHandler = item?.signin === "gbp" ? onRetryGbp : item?.signin === "linkedin" ? onRetryLinkedin : null;

  return (
    <Sheet open={Boolean(item)} onClose={onClose} width="sm" ariaLabel={item ? `${item.name} details` : "Integration details"}>
      {item && (
        <>
          <SheetHeader className="gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <IntegrationLogoTile logo={item.logo} name={item.name} />
              <div className="min-w-0">
                <h2 className="truncate text-16 font-medium text-ink-primary">{item.name}</h2>
                <p className="truncate text-ui-caption text-ink-tertiary">{item.categoryLabel}</p>
              </div>
            </div>
            <Button variant="ghost" onClick={onClose}>Close</Button>
          </SheetHeader>

          <SheetBody className="space-y-5">
            <div className="space-y-2">
              <Badge tone={item.badgeTone} dot>{item.badgeLabel}</Badge>
              {item.description && <p className="text-ui-body text-ink-secondary">{item.description}</p>}
              {item.problemMessage && <ActionFeedback error>{item.problemMessage}</ActionFeedback>}
              {connectError && <ActionFeedback error>{connectError}</ActionFeedback>}
              {item.loadError && <ActionFeedback error onRetry={retryHandler}>{item.loadError}</ActionFeedback>}
            </div>

            <ConnectionSection
              item={item}
              busyGbpId={busyGbpId}
              busyLinkedin={busyLinkedin}
              onConnectGbp={onConnectGbp}
              onConnectLinkedin={onConnectLinkedin}
            />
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
