// admin-ui-standard: v1
// Both bars store a failed read of a saved request as this reply; it is never shown as it is.
const FAILED = /^Status unavailable: /;
// What a browser or a server fault says, which tells staff nothing. Any other reason comes from the bar and is kept.
const NO_REASON = /^(HTTP \d|Failed to fetch|Load failed|NetworkError|Network|Internal|Unavailable|Not found|Something went wrong|The server (had|turned))/i;

export const isStatusFailure = (response) => FAILED.test(response ?? "");

/** One red line when the bar could not read a request again, or nothing. */
export default function StatusFailure({ response }) {
  if (!isStatusFailure(response)) return null;
  const reason = response.replace(FAILED, "");
  return (
    <div role="alert" className="mt-2 text-[14px] text-alert-fg break-words">
      Couldn&apos;t check the latest status.{NO_REASON.test(reason) ? "" : ` ${reason}`}
    </div>
  );
}
