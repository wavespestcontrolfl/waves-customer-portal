import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Mail,
  MessageSquare,
  Pencil,
  Send,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import { ActionFeedback, Badge, Button, Card, CardBody, Field, Input, cn } from "../../components/ui";
import ContractThirdPartySection from "./ContractThirdPartySection";
import {
  EMPTY_THIRD_PARTY,
  buildSendValuesPayload,
  channelsForChoice,
  customerHasEmail,
  customerHasPhone,
  getSendFieldsForTemplate,
  isValidThirdParty,
  isWarrantyTemplate,
  missingRequiredFieldLabels,
  resolveInitialDeliveryChoice,
  sendButtonLabel,
  summarizeDeliveryResult,
  todayEtIsoDate,
} from "./contractSendFields";

function customerDisplayName(customer) {
  const full = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim();
  return full || customer?.companyName || customer?.email || customer?.phone || "Customer";
}

function customerSummaryLine(customer) {
  return [customer?.address, customer?.phone, customer?.email].filter(Boolean).join(" · ");
}

function isInactiveCustomer(customer) {
  return customer?.active === false;
}

function canUseChannel(choice, customer, recipientType = "customer") {
  if (recipientType === "third_party") return choice === "email";
  if (!customer) return true;
  if (choice === "email") return customerHasEmail(customer);
  if (choice === "sms") return customerHasPhone(customer);
  return customerHasEmail(customer) && customerHasPhone(customer);
}

function isSendReady({
  sending, detailLoading, templateKey, isWarranty, isInactiveTemplate,
  selectedCustomer, deliveryChoice, missingLabels, recipientType, thirdPartyUnavailable, thirdParty, requiresSignature,
}) {
  if (sending || detailLoading || !templateKey || isWarranty || isInactiveTemplate || thirdPartyUnavailable) return false;
  if (!selectedCustomer?.id || isInactiveCustomer(selectedCustomer)) return false;
  if (recipientType === "third_party") {
    return deliveryChoice === "email" && isValidThirdParty(thirdParty, requiresSignature) && missingLabels.length === 0;
  }
  if (!canUseChannel(deliveryChoice, selectedCustomer, recipientType)) return false;
  return missingLabels.length === 0;
}

function SafeLink({ to, className, children }) {
  const inRouter = useInRouterContext();
  if (inRouter) return <Link to={to} className={className}>{children}</Link>;
  return <a href={to} className={className}>{children}</a>;
}

function sendContextKey({ templateKey, customerId, propertyAddress, fieldValues, recipientType, thirdParty }) {
  return JSON.stringify([
    templateKey || "",
    customerId || "",
    (propertyAddress || "").trim(),
    fieldValues || {},
    recipientType || "customer",
    recipientType === "third_party" ? thirdParty : null,
  ]);
}

function useCustomerSearch(api, customerQuery, selectedCustomer, attempt) {
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const term = customerQuery.trim();
    setError("");
    if ((selectedCustomer && term === customerDisplayName(selectedCustomer)) || term.length < 2) {
      setResults([]);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const data = await api(`/admin/customers?search=${encodeURIComponent(term)}&limit=8&sort=name&suggest=1`);
        if (!cancelled) setResults(data.customers || []);
      } catch {
        if (!cancelled) {
          setResults([]);
          setError("Customer search failed.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, customerQuery, selectedCustomer, attempt]);

  return { results, setResults, loading, error };
}

function SendPanelHeader({ template, isInactiveTemplate, bulkEnabled, onBack, onEditTemplate, onOpenBulkSend }) {
  return (
    <div className="flex items-start justify-between gap-2 border-b-hairline border-zinc-200 pb-3">
      <div className="min-w-0 flex-1">
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="mb-1 -ml-2 min-h-[44px] px-2 text-ui-body xl:hidden"
          >
            <ArrowLeft size={16} className="mr-1" />
            Templates
          </Button>
        )}
        <h2 className="m-0 break-words text-18 font-semibold text-zinc-900">{template.name}</h2>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-ui-body text-ink-secondary">
          <span>
            {template.requiresSignature === false
              ? "View-only document — no signature required."
              : "Customer signs electronically."}
          </span>
          {isInactiveTemplate && <Badge tone="neutral">{template.status}</Badge>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {bulkEnabled && onOpenBulkSend && (
          <Button type="button" size="sm" variant="secondary" onClick={onOpenBulkSend} className="min-h-[44px]">
            <Users size={15} className="mr-1.5" />
            Bulk send
          </Button>
        )}
        <Button type="button" size="sm" variant="secondary" onClick={onEditTemplate} className="min-h-[44px]">
          <Pencil size={15} className="mr-1.5" />
          Edit
        </Button>
      </div>
    </div>
  );
}

function CustomerSearchResults({ results, loading, onSelect }) {
  return (
    <div className="divide-y divide-zinc-100 rounded-sm border-hairline border-zinc-200 bg-white">
      {renderWithDidYouMean(results, (customer) => (
        <Button
          key={customer.id}
          type="button"
          variant="ghost"
          onClick={() => onSelect(customer)}
          className="h-auto min-h-[48px] w-full items-start justify-start whitespace-normal px-3 py-2.5 text-left"
        >
          <UserRound size={15} className="mt-1 shrink-0 text-zinc-600" />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-ui-body font-medium text-zinc-900">
              <span className="break-words">{customerDisplayName(customer)}</span>
              {isInactiveCustomer(customer) && <Badge tone="alert">Inactive</Badge>}
            </span>
            {customerSummaryLine(customer) && (
              <span className="mt-0.5 block break-words text-ui-body text-ink-secondary">
                {customerSummaryLine(customer)}
              </span>
            )}
          </span>
        </Button>
      ))}
      {loading && <div className="px-3 py-2.5 text-ui-body text-ink-secondary">Searching customers…</div>}
    </div>
  );
}

function CustomerPickerSection({
  query,
  onQueryChange,
  selectedCustomer,
  onSelect,
  onClear,
  results,
  loading,
  error,
  onRetry,
}) {
  const inactive = isInactiveCustomer(selectedCustomer);
  const showResults = !selectedCustomer && (results.length > 0 || loading);
  const showEmpty = !selectedCustomer && query.trim().length >= 2 && !loading && !error && results.length === 0;
  return (
    <div className="space-y-2">
      <Field label="Customer">
        <Input value={query} onChange={onQueryChange} placeholder="Search name, phone, email, or address" />
      </Field>

      {selectedCustomer && (
        <div className="flex items-start justify-between gap-2 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-ui-body font-medium text-zinc-900">
              <UserRound size={15} className="shrink-0" />
              <span className="break-words">{customerDisplayName(selectedCustomer)}</span>
              {inactive && <Badge tone="alert">Inactive</Badge>}
            </div>
            {customerSummaryLine(selectedCustomer) && (
              <div className="mt-1 break-words text-ui-body text-ink-secondary">{customerSummaryLine(selectedCustomer)}</div>
            )}
          </div>
          <Button type="button" variant="ghost" title="Clear selected customer" aria-label="Clear selected customer" onClick={onClear} className="min-h-[44px] min-w-[44px] shrink-0">
            <X size={16} />
          </Button>
        </div>
      )}

      {inactive && (
        <div className="rounded-sm border-hairline border-red-200 bg-red-50/70 p-3 text-ui-body text-alert-fg">
          <div className="font-medium">This customer is inactive. Activate their profile before sending a contract.</div>
          <SafeLink to={`/admin/customers?customerId=${encodeURIComponent(selectedCustomer.id)}`} className="mt-2 inline-flex min-h-[44px] items-center gap-1.5 font-medium underline underline-offset-2">
            View customer
            <ExternalLink size={14} />
          </SafeLink>
        </div>
      )}

      {showResults && <CustomerSearchResults results={results} loading={loading} onSelect={onSelect} />}
      {error && <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>}
      {showEmpty && <div className="text-ui-body text-ink-secondary">No matching customers found.</div>}
    </div>
  );
}

function TypedFieldsSection({ fields, fieldValues, onChange }) {
  if (!fields.length) return null;
  return (
    <div className="space-y-3">
      {fields.map((field) => {
        const isDate = field.type === "date" || field.type === "us_date";
        return (
          <div key={field.key} className="flex items-end gap-2">
            <Field label={field.label} className="min-w-0 flex-1">
              <Input
                type={isDate ? "date" : "text"}
                value={fieldValues[field.key] || ""}
                onChange={(event) => onChange(field.key, event.target.value)}
                placeholder={field.placeholder || ""}
              />
            </Field>
            {field.showTodayChip && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => onChange(field.key, todayEtIsoDate())}
                className="min-h-[44px] shrink-0 px-3"
              >
                Today
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function CustomerDeliveryTargets({ choice, selectedCustomer, hasEmail, hasPhone, inactiveCustomer }) {
  if (!selectedCustomer || inactiveCustomer) return null;
  return (
    <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-ui-body text-ink-secondary">
      {(choice === "email" || choice === "both") && (
        <div className="break-words">
          <span className="font-medium text-zinc-900">Email:</span>{" "}
          {hasEmail ? selectedCustomer.email : "No email on file"}
        </div>
      )}
      {(choice === "sms" || choice === "both") && (
        <div className="break-words">
          <span className="font-medium text-zinc-900">SMS:</span>{" "}
          {hasPhone ? selectedCustomer.phone : "No phone on file"}
        </div>
      )}
      {!hasEmail && !hasPhone && (
        <div className="text-alert-fg">
          Add an email or phone number on the customer&apos;s profile before sending.
        </div>
      )}
    </div>
  );
}

function DeliveryChannelSection({
  choice, onChoice, selectedCustomer, hasEmail, hasPhone, inactiveCustomer, channelAvailable, recipientType, thirdParty,
}) {
  const isThirdParty = recipientType === "third_party";
  const options = [
    { key: "email", label: "Email", Icon: Mail },
    { key: "sms", label: "SMS", Icon: MessageSquare },
    { key: "both", label: "Both", Icon: Send },
  ];
  const thirdPartyEmail = String(thirdParty?.email || "").trim();
  return (
    <div className="space-y-2">
      <div className="ui-label text-ink-secondary">Send via</div>
      <div role="group" aria-label="Delivery method" className="grid grid-cols-3 gap-2">
        {options.map(({ key, label, Icon }) => {
          const selected = choice === key;
          const disabled = isThirdParty ? key !== "email" : Boolean(selectedCustomer && !channelAvailable(key));
          return (
            <button
              key={key}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onChoice(key)}
              className={cn(
                "inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-sm border-hairline px-3 text-ui-body font-medium u-focus-ring",
                selected
                  ? "border-[var(--waves-ice-border,#b8e3fa)] bg-[var(--waves-ice,#e3f5fd)] font-semibold text-[var(--waves-ocean,#065a8c)]"
                  : "border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50",
                disabled && "cursor-not-allowed opacity-45",
              )}
            >
              <Icon size={15} aria-hidden />
              {label}
            </button>
          );
        })}
      </div>

      {isThirdParty ? (
        <div className="text-ui-body text-ink-secondary">
          Third-party sending is email-only for now.{thirdPartyEmail ? ` Sending to ${thirdPartyEmail}.` : ""}
        </div>
      ) : (
        <CustomerDeliveryTargets
          choice={choice}
          selectedCustomer={selectedCustomer}
          hasEmail={hasEmail}
          hasPhone={hasPhone}
          inactiveCustomer={inactiveCustomer}
        />
      )}
    </div>
  );
}

function SendActionFooter({ feedbackRef, sendError, sendFeedback, canSubmit, sending, deliveryChoice, onSend }) {
  const isPartial = sendFeedback?.kind === "partial";
  return (
    <div ref={feedbackRef} className="space-y-3">
      {sendError && <ActionFeedback error>{sendError}</ActionFeedback>}

      {sendFeedback?.kind === "sent" && (
        <div role="status" className="flex items-start gap-2 rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3 text-ui-body text-zinc-900">
          <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-zinc-900" />
          <div>
            <div className="font-medium">{sendFeedback.text}</div>
            <div className="text-ink-secondary">
              Sent to {sendFeedback.customerName}. Track status anytime in Requests.
            </div>
          </div>
        </div>
      )}

      {isPartial && (
        <div role="alert" className="space-y-2 rounded-sm border-hairline border-amber-300 bg-amber-50/70 p-3 text-ui-body text-zinc-900">
          <div className="font-medium">{sendFeedback.text}</div>
          <div className="text-ink-secondary">
            Sending a new link replaces the earlier link so both channels share one working link.
          </div>
          <Button type="button" size="sm" variant="secondary" disabled={sending} onClick={() => onSend("both")} className="min-h-[44px]">
            {sendButtonLabel("both", { sending, isReplacement: true })}
          </Button>
        </div>
      )}

      {sendFeedback?.kind === "failed" && <ActionFeedback error>{sendFeedback.text}</ActionFeedback>}

      {!isPartial && (
        <Button type="button" variant="primary" disabled={!canSubmit} onClick={() => onSend()} className="min-h-[48px] w-full justify-center text-ui-body">
          <Send size={16} className="mr-2" />
          {sendButtonLabel(deliveryChoice, { sending })}
        </Button>
      )}
    </div>
  );
}

function BlockedTemplateNotice({ isWarranty, status }) {
  if (isWarranty) {
    return (
      <div className="space-y-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-4 text-ui-body">
        <div className="font-medium text-zinc-900">
          New Construction Termite Warranties are issued from Projects.
        </div>
        <div className="text-ink-secondary">
          Open the job&apos;s pre-treatment certificate in Projects so the Florida certificate details are filled automatically.
        </div>
        <SafeLink
          to="/admin/projects"
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm border-hairline border-zinc-300 bg-white px-3.5 text-ui-body font-medium text-zinc-900 hover:bg-zinc-50"
        >
          Open Projects
          <ExternalLink size={15} />
        </SafeLink>
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-4 text-ui-body">
      <div className="font-medium text-zinc-900">
        This template is marked {status} and cannot be sent yet.
      </div>
      <div className="text-ink-secondary">
        Open Edit to review it and change its status to Active before sending.
      </div>
    </div>
  );
}

function ServiceAddressSection({ open, onToggle, value, onChange }) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="inline-flex min-h-[44px] items-center gap-1.5 text-ui-body font-medium text-ink-secondary hover:text-zinc-900"
      >
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        Different service address?
      </button>
      {open && (
        <div className="mt-1">
          <Field label="Service address (optional)">
            <Input
              value={value}
              onChange={onChange}
              placeholder="Overrides the customer's primary address on this document"
            />
          </Field>
        </div>
      )}
    </div>
  );
}

function buildDraftRequestBody({ customerId, fields, fieldValues, propertyAddress, recipientType, thirdParty }) {
  const values = buildSendValuesPayload(fields, fieldValues);
  const trimmedAddress = propertyAddress.trim();
  const body = {
    customerId,
    values,
    draftOnly: true,
    ...(trimmedAddress ? { propertyAddress: trimmedAddress } : {}),
  };
  if (recipientType === "third_party") {
    body.recipientType = "third_party";
    body.recipientName = String(thirdParty.name || "").trim();
    body.recipientEmail = String(thirdParty.email || "").trim();
    body.recipientRole = thirdParty.role;
    body.authorityConfirmed = Boolean(thirdParty.authorityConfirmed);
  }
  return body;
}

async function createContractDraft({ draftContract, keyAtStart, api, templateKey, customerId, fields, fieldValues, propertyAddress, recipientType, thirdParty }) {
  if (draftContract && draftContract.key === keyAtStart) return draftContract.id;
  const body = buildDraftRequestBody({ customerId, fields, fieldValues, propertyAddress, recipientType, thirdParty });
  const created = await api(`/admin/document-templates/${encodeURIComponent(templateKey)}/contracts`, {
    method: "POST",
    body,
  });
  const id = created.contract?.id;
  if (!id) throw new Error("Could not create document request.");
  return id;
}

function resolveRecipientLabel(recipientType, thirdParty, selectedCustomer) {
  if (recipientType === "third_party") return String(thirdParty?.name || "").trim() || "recipient";
  return customerDisplayName(selectedCustomer);
}

function useContractSendFlow(opts) {
  const {
    api, templateKey, defaultChannel, selectedCustomer, fields, fieldValues,
    propertyAddress, recipientType, thirdParty, currentKey, deliveryChoice, canSubmit, channelAvailable, feedbackRef, onReset,
  } = opts;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sendFeedback, setSendFeedback] = useState(null);
  const [draftContract, setDraftContract] = useState(null);
  const requestIdRef = useRef(0);
  const latestKeyRef = useRef("");
  latestKeyRef.current = currentKey;
  const customerId = selectedCustomer ? selectedCustomer.id : "";

  const clearSendState = () => { setSendError(""); setSendFeedback(null); setDraftContract(null); };
  useEffect(() => { onReset.template(); clearSendState(); }, [templateKey]);
  useEffect(() => { onReset.customer(selectedCustomer, defaultChannel); clearSendState(); }, [customerId, defaultChannel]);

  const scrollFeedback = () => requestAnimationFrame(() => feedbackRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" }));

  const applyDeliveryOutcome = (result, keyAtStart, recipientLabel) => {
    if (latestKeyRef.current !== keyAtStart) {
      setSendError("The customer or document changed while sending. Review details before sending again.");
      return;
    }
    const summary = summarizeDeliveryResult(result.deliveries || []);
    setSendFeedback({ ...summary, key: keyAtStart, customerName: recipientLabel, contractId: result.contract?.id || null });
    if (summary.kind === "sent") setDraftContract(null);
  };

  const handleSend = async (overrideChoice) => {
    const activeChoice = overrideChoice || deliveryChoice;
    if (sending || !canSubmit || !channelAvailable(activeChoice)) return;
    const reqId = ++requestIdRef.current;
    const keyAtStart = currentKey;
    const recipientLabelAtStart = resolveRecipientLabel(recipientType, thirdParty, selectedCustomer);
    setSending(true);
    setSendError("");
    try {
      const contractId = await createContractDraft({
        draftContract, keyAtStart, api, templateKey, customerId: selectedCustomer.id, fields, fieldValues, propertyAddress, recipientType, thirdParty,
      });
      if (reqId !== requestIdRef.current || latestKeyRef.current !== keyAtStart) return;
      setDraftContract({ id: contractId, key: keyAtStart });
      const result = await api(`/admin/contracts/${encodeURIComponent(contractId)}/send`, {
        method: "POST",
        body: { channels: channelsForChoice(activeChoice) },
      });
      if (reqId !== requestIdRef.current) return;
      applyDeliveryOutcome({ ...result, contract: { id: contractId } }, keyAtStart, recipientLabelAtStart);
      scrollFeedback();
    } catch (err) {
      if (reqId === requestIdRef.current) {
        setSendError(err.message || "Could not send document.");
        scrollFeedback();
      }
    } finally {
      if (reqId === requestIdRef.current) setSending(false);
    }
  };

  return {
    sending,
    sendError,
    activeFeedback: sendFeedback && sendFeedback.key === currentKey ? sendFeedback : null,
    handleSend,
  };
}

function nextDeliveryChoiceForRecipient(nextType, defaultChannel, selectedCustomer) {
  if (nextType === "third_party") return "email";
  return selectedCustomer ? resolveInitialDeliveryChoice(defaultChannel, selectedCustomer) : "email";
}

function ContractSendFormBody({
  template, thirdPartyEnabled, customerQuery, selectedCustomer, search, propertyAddress, showAddressOverride,
  activeRecipientType, thirdParty, fields, fieldValues, deliveryChoice, channelAvailable, feedbackRef, sendFlow, canSubmit,
  onQueryChange, onSelectCustomer, onClearCustomer, onRetrySearch, onRecipientTypeChange, onThirdPartyChange,
  onFieldChange, onToggleAddress, onAddressChange, onChoiceChange,
}) {
  return (
    <div className="space-y-4">
      <CustomerPickerSection
        query={customerQuery} onQueryChange={onQueryChange} selectedCustomer={selectedCustomer}
        onSelect={onSelectCustomer} onClear={onClearCustomer} results={search.results}
        loading={search.loading} error={search.error} onRetry={onRetrySearch}
      />
      <ContractThirdPartySection
        enabled={Boolean(thirdPartyEnabled)}
        template={template}
        customerName={selectedCustomer ? customerDisplayName(selectedCustomer) : ""}
        propertyLabel={propertyAddress.trim() || selectedCustomer?.address || ""}
        recipientType={activeRecipientType}
        onRecipientTypeChange={onRecipientTypeChange}
        thirdParty={thirdParty}
        onThirdPartyChange={onThirdPartyChange}
      />
      <TypedFieldsSection fields={fields} fieldValues={fieldValues} onChange={onFieldChange} />
      <ServiceAddressSection open={showAddressOverride} onToggle={onToggleAddress} value={propertyAddress} onChange={onAddressChange} />
      <DeliveryChannelSection
        choice={deliveryChoice} onChoice={onChoiceChange} selectedCustomer={selectedCustomer}
        hasEmail={customerHasEmail(selectedCustomer)} hasPhone={customerHasPhone(selectedCustomer)}
        inactiveCustomer={isInactiveCustomer(selectedCustomer)} channelAvailable={channelAvailable}
        recipientType={activeRecipientType} thirdParty={thirdParty}
      />
      <SendActionFooter
        feedbackRef={feedbackRef} sendError={sendFlow.sendError} sendFeedback={sendFlow.activeFeedback}
        canSubmit={canSubmit} sending={sendFlow.sending} deliveryChoice={deliveryChoice} onSend={sendFlow.handleSend}
      />
    </div>
  );
}

function nextThirdPartyState(prev, key, value) {
  return {
    ...prev,
    [key]: value,
    ...(key !== "authorityConfirmed" ? { authorityConfirmed: false } : {}),
  };
}

export default function ContractSendPanel({
  template, activeVersion, detailLoading, detailError, onRetryDetail, onBack, onEditTemplate, onOpenBulkSend, bulkEnabled, thirdPartyEnabled, api,
}) {
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerSearchAttempt, setCustomerSearchAttempt] = useState(0);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [fieldValues, setFieldValues] = useState({});
  const [showAddressOverride, setShowAddressOverride] = useState(false);
  const [propertyAddress, setPropertyAddress] = useState("");
  const [recipientType, setRecipientType] = useState("customer");
  const [thirdParty, setThirdParty] = useState(EMPTY_THIRD_PARTY);
  const [deliveryChoice, setDeliveryChoice] = useState("email");
  const feedbackRef = useRef(null);

  const search = useCustomerSearch(api, customerQuery, selectedCustomer, customerSearchAttempt);
  const safeTemplate = template || {};
  const templateKey = safeTemplate.templateKey || "";
  const isWarranty = isWarrantyTemplate(templateKey);
  const isInactiveTemplate = Boolean(safeTemplate.status && safeTemplate.status !== "active");
  const thirdPartyUnavailable = recipientType === "third_party" && (!thirdPartyEnabled || !safeTemplate.thirdPartyAllowed);
  const fields = useMemo(() => getSendFieldsForTemplate(templateKey, activeVersion), [templateKey, activeVersion]);
  const missingLabels = useMemo(() => missingRequiredFieldLabels(fields, fieldValues), [fields, fieldValues]);
  const currentKey = sendContextKey({ templateKey, customerId: selectedCustomer?.id || "", propertyAddress, fieldValues, recipientType, thirdParty });
  const channelAvailable = (choice) => canUseChannel(choice, selectedCustomer, recipientType);
  const sendReadyWithoutBusy = isSendReady({
    sending: false, detailLoading, templateKey, isWarranty, isInactiveTemplate, selectedCustomer, deliveryChoice, missingLabels,
    recipientType, thirdPartyUnavailable, thirdParty, requiresSignature: safeTemplate.requiresSignature !== false,
  });
  const resetThirdParty = () => { setRecipientType("customer"); setThirdParty(EMPTY_THIRD_PARTY); };
  const sendFlow = useContractSendFlow({
    api, templateKey, defaultChannel: safeTemplate.defaultDeliveryChannel, selectedCustomer, fields, fieldValues, propertyAddress,
    recipientType, thirdParty, currentKey, deliveryChoice, canSubmit: sendReadyWithoutBusy, channelAvailable, feedbackRef,
    onReset: {
      template: () => { setFieldValues({}); setPropertyAddress(""); setShowAddressOverride(false); resetThirdParty(); },
      customer: (customer, defaultChannel) => {
        setPropertyAddress(""); setShowAddressOverride(false); resetThirdParty();
        if (customer) setDeliveryChoice(resolveInitialDeliveryChoice(defaultChannel, customer));
      },
    },
  });

  if (!templateKey) {
    return <Card><CardBody className="p-6 text-center text-ui-body text-ink-secondary">Select a contract from the list to send it.</CardBody></Card>;
  }

  return (
    <Card className="min-w-0">
      <CardBody className="space-y-4 p-4">
        <SendPanelHeader template={template} isInactiveTemplate={isInactiveTemplate} bulkEnabled={bulkEnabled} onBack={onBack} onEditTemplate={onEditTemplate} onOpenBulkSend={onOpenBulkSend} />
        {detailError && <ActionFeedback error onRetry={onRetryDetail}>{detailError}</ActionFeedback>}
        {isWarranty || isInactiveTemplate ? (
          <BlockedTemplateNotice isWarranty={isWarranty} status={template.status} />
        ) : (
          <ContractSendFormBody
            template={template} thirdPartyEnabled={thirdPartyEnabled} customerQuery={customerQuery} selectedCustomer={selectedCustomer}
            search={search} propertyAddress={propertyAddress} showAddressOverride={showAddressOverride} activeRecipientType={recipientType}
            thirdParty={thirdParty} fields={fields} fieldValues={fieldValues} deliveryChoice={deliveryChoice} channelAvailable={channelAvailable}
            feedbackRef={feedbackRef} sendFlow={sendFlow} canSubmit={sendReadyWithoutBusy && !sendFlow.sending}
            onQueryChange={(event) => { setCustomerQuery(event.target.value); setSelectedCustomer(null); }}
            onSelectCustomer={(customer) => { setSelectedCustomer(customer); setCustomerQuery(customerDisplayName(customer)); search.setResults([]); }}
            onClearCustomer={() => { setSelectedCustomer(null); setCustomerQuery(""); }}
            onRetrySearch={() => setCustomerSearchAttempt((n) => n + 1)}
            onRecipientTypeChange={(next) => { if (next === "customer") resetThirdParty(); else setRecipientType(next); setDeliveryChoice(nextDeliveryChoiceForRecipient(next, safeTemplate.defaultDeliveryChannel, selectedCustomer)); }}
            onThirdPartyChange={(key, value) => setThirdParty((prev) => nextThirdPartyState(prev, key, value))}
            onFieldChange={(key, value) => setFieldValues((prev) => ({ ...prev, [key]: value }))}
            onToggleAddress={() => setShowAddressOverride((open) => !open)}
            onAddressChange={(event) => setPropertyAddress(event.target.value)}
            onChoiceChange={setDeliveryChoice}
          />
        )}
      </CardBody>
    </Card>
  );
}
