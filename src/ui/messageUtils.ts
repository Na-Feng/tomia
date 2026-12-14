export function parseUserMessageText(raw: string): { files: string[]; body: string } {
  const match = /^\[参考文件\] ([^\n]*)(?:\n|$)/.exec(raw);
  if (!match) return { files: [], body: raw };
  const tokens = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.some((token) => !/^@\S+$/.test(token))) return { files: [], body: raw };
  return { files: tokens.map((token) => token.slice(1)), body: raw.slice(match[0].length) };
}

export function formatUserMessageText(body: string, files: string[]): string {
  return files.length ? `[参考文件] ${files.map((f) => `@${f}`).join(" ")}\n${body}` : body;
}
