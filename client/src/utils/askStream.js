/**
 * Reads an ask bar reply that comes as it is written (server: intelligence-bar/answer-stream.js). Resolves to the final
 * reply, the only thing that is kept; `onWords` gets the words so far, or "" when they led to another step.
 * A connection that drops before the last line throws with no status, so the same question asked again gets the saved
 * answer (ibSession.js) and never runs twice.
 */
export const STREAM_TYPE = "application/x-ndjson";
export const isStreamed = (response) => String(response.headers?.get?.("Content-Type") || "").includes(STREAM_TYPE);

export async function readAskStream(response, onWords) {
  let words = "";
  let last = null;
  const take = (line) => {
    if (!line.trim()) return;
    const part = JSON.parse(line);
    if ("body" in part) { last = part; return; }
    words = part.reset ? "" : words + part.text;
    onWords(words);
  };
  let rest = "";
  const feed = (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop();
    lines.forEach(take);
  };
  const reader = response.body?.getReader?.();
  if (reader) {
    const decoder = new TextDecoder();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) feed(decoder.decode(chunk.value, { stream: true }));
  } else feed(await response.text());
  if (!last) throw new Error("The connection dropped. Ask again to see the answer.");
  return last;
}
