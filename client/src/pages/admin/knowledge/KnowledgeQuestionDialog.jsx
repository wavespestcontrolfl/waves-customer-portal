import { useRef, useState } from "react";
import {
  ActionFeedback,
  Button,
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  UiSurface,
} from "../../../components/ui";
import SafeMarkdown from "../../../components/SafeMarkdown";
import { adminFetch } from "../../../utils/admin-fetch";
import { ADMIN_ARTICLE_THEME } from "../knowledge-base/config";

export default function KnowledgeQuestionDialog({ open, onClose }) {
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const askingRef = useRef(false);

  const handleAsk = async (event) => {
    event?.preventDefault();
    if (askingRef.current || !question.trim()) return;

    askingRef.current = true;
    setAsking(true);
    setResult(null);
    setError("");
    try {
      setResult(await adminFetch("/admin/knowledge/query", {
        method: "POST",
        body: JSON.stringify({ question }),
      }));
    } catch (requestError) {
      setError(requestError?.message || "Could not answer the question.");
    } finally {
      askingRef.current = false;
      setAsking(false);
    }
  };

  const sourceNames = (result?.articleTitles || [])
    .map((article) => article.title || article)
    .join(", ") || (result?.articlesUsed || []).join(", ");

  return (
    <UiSurface density="comfortable">
      <Dialog open={open} onClose={onClose}>
        <DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>Ask the knowledge base</DialogTitle>
            <Button
              variant="ghost"
              onClick={onClose}
              aria-label="Close question dialog"
            >
              Close
            </Button>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <form className="space-y-3" onSubmit={handleAsk}>
            <Field label="Question">
              <Input
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="What's the max annual rate for Celsius WG?"
                autoFocus
              />
            </Field>
            <Button
              type="submit"
              loading={asking}
              disabled={!question.trim()}
            >
              Ask
            </Button>
          </form>

          {error && <ActionFeedback error>{error}</ActionFeedback>}

          {result && (
            <section className="space-y-3" aria-label="Answer">
              {/* The answer is written in Markdown, so it reads like an article. */}
              <div className="rounded-md border-hairline border-zinc-200 bg-zinc-50 p-4">
                <SafeMarkdown markdown={result.answer} style={ADMIN_ARTICLE_THEME} />
              </div>
              {sourceNames && (
                <p className="text-ui-caption text-ink-secondary">
                  Sources: {sourceNames}
                </p>
              )}
            </section>
          )}
        </DialogBody>
      </Dialog>
    </UiSurface>
  );
}
