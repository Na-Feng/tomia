import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ContextAttachment, GitContextSource } from "../../types";
import { rpc } from "../api";
import { attachGitContext, fetchUrlContextAttachment, listGitContextSources } from "../threadActions";

export interface ComposerMentionsOptions {
  threadId?: string;
  isStandalone: boolean;
  text: string;
  attachedFiles: string[];
  contextAttachments: ContextAttachment[];
  setText: Dispatch<SetStateAction<string>>;
  setAttachedFiles: Dispatch<SetStateAction<string[]>>;
  addContextAttachment: (attachment: ContextAttachment) => void;
  persistDraft: (text: string, files: string[], attachments: ContextAttachment[]) => void;
  afterTextChange: () => void;
  setError: (message: string | null) => void;
}

export function useComposerMentions(options: ComposerMentionsOptions) {
  const { threadId, isStandalone, text, attachedFiles, contextAttachments, setText, setAttachedFiles, addContextAttachment, persistDraft, afterTextChange, setError } = options;
  const [mentionTab, setMentionTab] = useState<"file" | "git" | "url">("file");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentions, setMentions] = useState<string[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [gitSources, setGitSources] = useState<GitContextSource[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const [urlFetching, setUrlFetching] = useState(false);
  const gitLoadedRef = useRef(false);

  function ensureGitSources() {
    if (gitLoadedRef.current) return;
    gitLoadedRef.current = true;
    void listGitContextSources(threadId).then(setGitSources).catch(() => setGitSources([]));
  }

  async function updateMentions(value: string, cursor: number) {
    const before = value.slice(0, cursor);
    const match = /(^|\s)@([^\s@]*)$/.exec(before);
    if (!match) {
      setMentionQuery(null);
      setMentions([]);
      return;
    }
    const query = match[2] ?? "";
    setMentionQuery(query);
    setMentionIndex(0);
    if (/^https?:\/\//.test(query)) { setMentionTab("url"); setUrlInput(query); }
    else if (query === "git" && !isStandalone) { setMentionTab("git"); ensureGitSources(); }
    else if (query === "url" || isStandalone) setMentionTab("url");
    if (isStandalone) { setMentions([]); return; }
    try {
      const res = await rpc<{ files: string[] }>("workspace.files", { ...(threadId ? { thread_id: threadId } : {}), query });
      setMentions(res.files.slice(0, 8));
    } catch {
      setMentions([]);
    }
  }

  async function attachGitSource(source: GitContextSource) {
    setError(null);
    try {
      const attachment = await attachGitContext({ ...(threadId ? { thread_id: threadId } : {}), kind: source.kind, ...(source.ref ? { ref: source.ref } : {}) });
      addContextAttachment(attachment);
      setMentionQuery(null);
      setMentions([]);
      setText((value) => value.replace(/(^|\s)@([^\s@]*)$/, "$1"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function grabUrl() {
    const target = urlInput.trim();
    if (!target) return;
    setUrlFetching(true);
    setError(null);
    try {
      const attachment = await fetchUrlContextAttachment(target);
      addContextAttachment(attachment);
      setMentionQuery(null);
      setMentions([]);
      setUrlInput("");
      setText((value) => value.replace(/(^|\s)@([^\s@]*)$/, "$1"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUrlFetching(false);
    }
  }

  function insertMention(file: string) {
    const replaced = text.replace(/(^|\s)@([^\s@]*)$/, "$1");
    const nextFiles = attachedFiles.includes(file) ? attachedFiles : [...attachedFiles, file];
    setText(replaced);
    setMentionQuery(null);
    setMentions([]);
    setAttachedFiles(nextFiles);
    persistDraft(replaced, nextFiles, contextAttachments);
    afterTextChange();
  }

  function startMention() {
    const next = text ? `${text} @` : "@";
    setText(next);
    void updateMentions(next, next.length);
    afterTextChange();
  }

  function closeMentions() {
    setMentionQuery(null);
    setMentions([]);
  }

  function resetMentions() {
    setMentionQuery(null);
    setMentions([]);
    gitLoadedRef.current = false;
  }

  return {
    mentionTab, mentionIndex, mentions, mentionQuery, gitSources, urlInput, urlFetching,
    setMentionTab, setMentionIndex, setUrlInput,
    updateMentions, ensureGitSources, attachGitSource, grabUrl, insertMention, startMention, closeMentions, resetMentions,
  };
}
