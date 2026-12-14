export type ComposerCommand =
  | { type: "focus" }
  | { type: "quote"; quote: string; file?: string; line?: number }
  | { type: "insert"; text: string; files?: string[]; replace?: boolean };

type Listener = (command: ComposerCommand) => void;

const listeners = new Set<Listener>();

export function subscribeComposerCommand(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dispatchComposerCommand(command: ComposerCommand): void {
  for (const listener of listeners) listener(command);
}

export function formatQuoteSnippet(quote: string, file?: string, line?: number): string {
  const cleaned = quote.replace(/\r\n?/g, "\n").trim();
  const clamped = cleaned.length > 600 ? `${cleaned.slice(0, 599)}…` : cleaned;
  const location = file ? (line ? `\`${file}:${line}\`` : `\`${file}\``) : "";
  if (!clamped) return location ? `关于 ${location}：\n` : "";
  const quoted = clamped.split("\n").map((row) => `> ${row}`).join("\n");
  return location ? `关于 ${location}：\n${quoted}\n\n` : `${quoted}\n\n`;
}

export function mergeComposerText(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing.trim()) return incoming;
  const sep = existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${sep}${incoming}`;
}
