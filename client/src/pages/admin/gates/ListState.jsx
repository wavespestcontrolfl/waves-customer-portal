// admin-ui-standard: v1
import { ActionFeedback } from '../../../components/ui';

function failedWords(failed, any) {
  if (failed.every((list) => list.data)) return 'This may be out of date.';
  return any ? 'Not everything loaded.' : 'This did not load.';
}

/** What there is to say about lists besides their rows (`any`: whether they have some): still loading, not loaded, or `none`.
 *  Without `none` empty lists say nothing. */
export default function ListState({ lists, any, none }) {
  const failed = lists.filter((list) => list.failed);
  if (failed.length) return <ActionFeedback error onRetry={() => failed.forEach((list) => list.read())} className="mb-4">{failedWords(failed, any)}</ActionFeedback>;
  if (lists.some((list) => !list.data)) return <ActionFeedback>Loading</ActionFeedback>;
  return any || !none ? null : <ActionFeedback>{none}</ActionFeedback>;
}
