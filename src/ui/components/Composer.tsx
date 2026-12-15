import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { AssistantAvatar } from "./AssistantAvatar";
import { AssistantStatusStrip } from "./AssistantStatusStrip";
import { IconAdd, IconChevronDown, IconCheck, IconCollab, IconFile, IconFusion, IconImage, IconMention, IconModeCode, IconModePlan, IconDesktop, IconQueue, IconSend, IconSteer, IconStop, IconThinking, iconForBrand } from "../icons";
import { engineBrandSlug, modelBrandSlug } from "../../brands";
import type { ImageAttachment, ThreadInteractionMode } from "../../types";
import { uploadFileAttachment, uploadImage } from "../api";
import { effortTone, effortTooltip, resolveSelectionEffortOptions } from "../effortUtils";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { composeUserMessageWithPastes, createPastedSnippet, MAX_PASTED_SNIPPETS, parsePastedContentBlocks, shouldCollapsePaste, type PastedSnippet } from "../pasteUtils";
import { formatQuoteSnippet, mergeComposerText, subscribeComposerCommand, type ComposerCommand } from "../composerBridge";
import { clearThreadDraft, draftKey, loadPromptHistory, loadThreadDraft, recordPromptHistory, saveThreadDraft, stepPromptHistory } from "../composerDrafts";
import { EffortSlider } from "./EffortSlider";
import { ComposerAttachmentsStrip, MentionPopover, PastedSnippetDialog, PromptSuggestionOverlay, type ComposerDraftImage } from "./MentionPopover";
import { useComposerMentions } from "./useComposerMentions";
import { resolveComposerPlaceholder } from "../composerStatusUtils";
import { ModelSelector, type ModelSelection } from "./ModelSelector";
import type { ContextAttachment, DiscoveredSkill } from "../../types";
import { buildSlashEntries, type SlashEntry } from "../slashUtils";
import { compactThread, exportThreadDownload, forkThread, handoffThread, listSkills, openArtifactInInspector } from "../threadActions";
import { MOD_KEY, Menu, Popover, Tooltip, hasOpenLayer } from "./Overlay";
import { ComposerWorkspaceControls, ContextUsage, PermissionModeButton, QueuedBar, formatEffortLabel, isTurnActive } from "./ComposerStatus";
const CollabTeamButton = lazy(() => import("./CollabTeamPopover").then((m) => ({ default: m.CollabTeamButton })));
const FusionPairButton = lazy(() => import("./FusionPairPopover").then((m) => ({ default: m.FusionPairButton })));
const SlashMenu = lazy(() => import("./SlashMenu").then((m) => ({ default: m.SlashMenu })));

export interface ComposerExternalDraft {
  text: string;
  files?: string[];
  nonce: number;
}

function resizeTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
}

export function Composer({
  variant = "docked",
  externalDraft,
  onConsumedDraft,
}: {
  variant?: "docked" | "centered";
  externalDraft?: ComposerExternalDraft | null;
  onConsumedDraft?: () => void;
}) {
  const state = useWorkbenchSelector((s) => ({
    activeKind: s.activeKind,
    activeThreadId: s.activeThreadId,
    thread: s.activeKind === "thread" && s.activeThreadId ? s.threads.find((t) => t.id === s.activeThreadId) : undefined,
    draftModel: s.draftModel,
    draftMode: s.draftMode,
    draftInteractionMode: s.draftInteractionMode,
    discovery: s.discovery,
    queuedMessages: s.activeKind === "thread" && s.activeThreadId ? s.queuedByThread[s.activeThreadId] : undefined,
    promptSuggestion: s.activeKind === "thread" && s.activeThreadId ? s.promptSuggestionByThread[s.activeThreadId] : undefined,
    sendKey: s.prefs.sendKey,
    assistants: s.assistants,
  }), shallowEqual);
  const thread = state.thread;
  const activeDraftKey = draftKey(thread?.id);
  const initialDraft = useRef(loadThreadDraft(activeDraftKey));

  const [text, setText] = useState(initialDraft.current.text);
  const [contextAttachments, setContextAttachments] = useState<ContextAttachment[]>(initialDraft.current.contextAttachments);
  const [pastedSnippets, setPastedSnippets] = useState<PastedSnippet[]>(initialDraft.current.pastedSnippets ?? []);
  const [previewSnippet, setPreviewSnippet] = useState<PastedSnippet | null>(null);
  const [fileUploading, setFileUploading] = useState(0);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashSkills, setSlashSkills] = useState<DiscoveredSkill[]>([]);
  const slashLoadedRef = useRef(false);
  const [images, setImages] = useState<ComposerDraftImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<string[]>(initialDraft.current.attachedFiles);
  const [historyCursor, setHistoryCursor] = useState(-1);
  const [historyStash, setHistoryStash] = useState("");
  const promptHistoryRef = useRef<string[]>(loadPromptHistory());
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [effortMenu, setEffortMenu] = useState(false);
  const [modeMenu, setModeMenu] = useState(false);
  const [attachMenu, setAttachMenu] = useState(false);
  const [selectedAssistants, setSelectedAssistants] = useState<string[]>([]);
  const [assistantMenu, setAssistantMenu] = useState(false);
  const [deliveryMenu, setDeliveryMenu] = useState(false);
  const [runningDelivery, setRunningDelivery] = useState<"steer" | "queue">("steer");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const effortButtonRef = useRef<HTMLButtonElement>(null);
  const modeButtonRef = useRef<HTMLButtonElement>(null);
  const attachButtonRef = useRef<HTMLButtonElement>(null);
  const assistantButtonRef = useRef<HTMLButtonElement>(null);
  const deliveryButtonRef = useRef<HTMLButtonElement>(null);

  const [consumedNonce, setConsumedNonce] = useState<number | null>(null);

  const draftRef = useRef({ key: activeDraftKey, text, attachedFiles, contextAttachments, pastedSnippets });
  draftRef.current = { key: activeDraftKey, text, attachedFiles, contextAttachments, pastedSnippets };

  const persistDraft = useCallback((nextText: string, nextFiles: string[], nextAttachments: ContextAttachment[], nextSnippets: PastedSnippet[] = draftRef.current.pastedSnippets) => {
    saveThreadDraft(draftRef.current.key, { text: nextText, attachedFiles: nextFiles, contextAttachments: nextAttachments, pastedSnippets: nextSnippets });
  }, []);

  const {
    mentionTab, mentionIndex, mentions, mentionQuery, gitSources, urlInput, urlFetching,
    setMentionTab, setMentionIndex, setUrlInput,
    updateMentions, ensureGitSources, attachGitSource, grabUrl, insertMention, startMention, closeMentions, resetMentions,
  } = useComposerMentions({
    ...(thread ? { threadId: thread.id } : {}),
    isStandalone: thread ? thread.workspace_mode === "none" : state.draftMode === "none",
    text,
    attachedFiles,
    contextAttachments,
    setText,
    setAttachedFiles,
    addContextAttachment,
    persistDraft,
    afterTextChange: () => window.setTimeout(() => { resizeTextarea(textareaRef.current); textareaRef.current?.focus(); }, 0),
    setError,
  });

  const contextKey = `${state.activeKind}:${thread?.id ?? ""}`;
  const [prevContextKey, setPrevContextKey] = useState(contextKey);
  const [prevDraftKey, setPrevDraftKey] = useState(activeDraftKey);
  if (prevContextKey !== contextKey) {
    saveThreadDraft(prevDraftKey, { text, attachedFiles, contextAttachments, pastedSnippets });
    const restored = loadThreadDraft(activeDraftKey);
    setPrevContextKey(contextKey);
    setPrevDraftKey(activeDraftKey);
    setText(restored.text);
    setAttachedFiles(restored.attachedFiles);
    setContextAttachments(restored.contextAttachments);
    setPastedSnippets(restored.pastedSnippets ?? []);
    setPreviewSnippet(null);
    setHistoryCursor(-1);
    setHistoryStash("");
    setSwitching(false);
    setEffortMenu(false);
    setModeMenu(false);
    setSelectedAssistants([]);
    resetMentions();
    setSlashQuery(null);
    slashLoadedRef.current = false;
  }

  const applyCommand = useCallback((command: ComposerCommand) => {
    if (command.type === "focus") {
      textareaRef.current?.focus();
      return;
    }
    if (command.type === "quote") {
      const snippet = formatQuoteSnippet(command.quote, command.file, command.line);
      const nextText = mergeComposerText(draftRef.current.text, snippet);
      const nextFiles = command.file && !draftRef.current.attachedFiles.includes(command.file)
        ? [...draftRef.current.attachedFiles, command.file]
        : draftRef.current.attachedFiles;
      setText(nextText);
      setAttachedFiles(nextFiles);
      setHistoryCursor(-1);
      persistDraft(nextText, nextFiles, draftRef.current.contextAttachments);
    } else if (command.type === "insert") {
      const nextText = command.replace ? command.text : mergeComposerText(draftRef.current.text, command.text);
      const incomingFiles = command.files ?? [];
      const nextFiles = command.replace
        ? incomingFiles
        : [...draftRef.current.attachedFiles, ...incomingFiles.filter((f) => !draftRef.current.attachedFiles.includes(f))];
      setText(nextText);
      setAttachedFiles(nextFiles);
      setHistoryCursor(-1);
      persistDraft(nextText, nextFiles, draftRef.current.contextAttachments);
    }
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      resizeTextarea(el);
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
  }, [persistDraft]);

  const cardContainerRef = useCallback((node: HTMLDivElement | null) => {
    cardRef.current = node;
    if (!node) return;
    return subscribeComposerCommand(applyCommand);
  }, [applyCommand]);

  if (externalDraft && externalDraft.nonce !== consumedNonce) {
    setConsumedNonce(externalDraft.nonce);
    const parsed = parsePastedContentBlocks(externalDraft.text);
    const nextSnippets = parsed.snippets.length > 0 ? parsed.snippets : [];
    const nextText = parsed.snippets.length > 0 ? parsed.text : externalDraft.text;
    setText(nextText);
    setAttachedFiles(externalDraft.files ?? []);
    setPastedSnippets(nextSnippets);
    saveThreadDraft(activeDraftKey, { text: nextText, attachedFiles: externalDraft.files ?? [], contextAttachments, pastedSnippets: nextSnippets });
    queueMicrotask(() => {
      onConsumedDraft?.();
      resizeTextarea(textareaRef.current);
      textareaRef.current?.focus();
    });
  }

  if (state.activeKind === "task") return null;

  const activeSpec: ModelSelection = thread
    ? {
        engine: thread.engine,
        provider_source: thread.provider_source ?? "native",
        ...(thread.provider_id ? { provider_id: thread.provider_id } : {}),
        ...(thread.magpie_base_url ? { magpie_base_url: thread.magpie_base_url } : {}),
        ...(thread.model ? { model: thread.model } : {}),
        ...(thread.effort ? { effort: thread.effort } : {}),
      }
    : state.draftModel;

  const isRunning = isTurnActive(thread);
  const showLiveBeam = thread?.status === "RUNNING" || sending;
  const isStandalone = thread ? thread.workspace_mode === "none" : state.draftMode === "none";
  const interactionMode: ThreadInteractionMode = thread ? (thread.interaction_mode ?? "code") : state.draftInteractionMode;
  const draftEmpty = !text.trim() && images.length === 0 && attachedFiles.length === 0 && contextAttachments.length === 0 && pastedSnippets.length === 0;
  const activeSuggestion = !isRunning && !text && pastedSnippets.length === 0 && slashQuery === null && mentionQuery === null ? state.promptSuggestion : undefined;
  const engineInfo = state.discovery?.engines.find((e) => e.engine === activeSpec.engine);
  const caps = engineInfo?.capabilities;
  const magpieModelMeta = activeSpec.provider_source === "magpie" && activeSpec.model
    ? state.discovery?.magpie.models.find((m) => m.id === activeSpec.model && (!activeSpec.provider_id || m.provider_id === activeSpec.provider_id))
    : undefined;
  const customProvider = activeSpec.provider_source === "custom"
    ? state.discovery?.custom_providers?.find((p) => p.id === activeSpec.provider_id)
    : undefined;
  const customModelMeta = activeSpec.provider_source === "custom" && activeSpec.model
    ? customProvider?.models.find((m) => m.id === activeSpec.model)
    : undefined;
  const nativeModelMeta = activeSpec.provider_source === "native" && activeSpec.model ? engineInfo?.native_models?.find((m) => m.id === activeSpec.model) : undefined;
  const activeBrandSlug = activeSpec.provider_source === "magpie"
    ? (modelBrandSlug(activeSpec.model, activeSpec.provider_id, magpieModelMeta?.provider_label, magpieModelMeta?.label) ?? "magpie")
    : activeSpec.provider_source === "custom"
      ? modelBrandSlug(activeSpec.model, customProvider?.preset ?? customProvider?.id, customProvider?.name, customModelMeta?.label)
      : engineBrandSlug(activeSpec.engine);
  const ActiveBrandIcon = activeBrandSlug ? iconForBrand(activeBrandSlug) : undefined;
  const imageUnsupported = caps?.imageInput === false || magpieModelMeta?.supports_image === false || customModelMeta?.supports_image === false || nativeModelMeta?.supports_image === false;
  const displayModelLabel = activeSpec.provider_source === "magpie"
    ? (magpieModelMeta?.label ?? activeSpec.model ?? "Magpie")
    : activeSpec.provider_source === "custom"
      ? (customModelMeta?.label ?? activeSpec.model ?? customProvider?.name ?? "自定义模型")
      : (nativeModelMeta?.label ?? activeSpec.model ?? engineInfo?.native_default_model ?? "原生默认");
  const providerLabel = activeSpec.provider_source === "magpie"
    ? (magpieModelMeta?.provider_label ?? activeSpec.provider_id ?? "Magpie")
    : activeSpec.provider_source === "custom"
      ? (customProvider?.name ?? activeSpec.provider_id ?? "自定义供应商")
      : "原生";
  const modelTooltip = `引擎 ${activeSpec.engine} · 供应商 ${providerLabel} · 模型 ${displayModelLabel}${activeSpec.effort ? ` · 推理强度 ${formatEffortLabel(activeSpec.effort)}` : ""}`;
  const effortOptions = resolveSelectionEffortOptions(activeSpec, state.discovery);
  const activeEffortTone = effortTone(activeSpec.effort);
  const imageUnsupportedText = `${displayModelLabel} 不支持图片输入`;
  const fallbackWindow = magpieModelMeta?.context_window ?? customModelMeta?.context_window ?? nativeModelMeta?.context_window;
  const queuedMessages = state.queuedMessages ?? [];
  const sendShortcut = state.sendKey === "enter" ? "Enter" : `${MOD_KEY}Enter`;
  const placeholder = resolveComposerPlaceholder({ hasSuggestion: Boolean(activeSuggestion), interactionMode, isRunning, isStandalone });

  async function addContextFiles(files: File[]) {
    if (contextAttachments.length + files.length > 5) { setError("单条消息最多附带 5 个文件附件"); return; }
    for (const file of files) {
      setFileUploading((n) => n + 1);
      try {
        const attachment = await uploadFileAttachment(file);
        setContextAttachments((prev) => [...prev, attachment]);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setFileUploading((n) => n - 1);
      }
    }
  }

  function addContextAttachment(attachment: ContextAttachment) {
    setContextAttachments((prev) => {
      if (prev.length >= 5 || prev.some((item) => item.uri === attachment.uri)) return prev;
      const next = [...prev, attachment];
      persistDraft(draftRef.current.text, draftRef.current.attachedFiles, next);
      return next;
    });
  }

  async function addFiles(fileList: FileList | File[]) {
    setError(null);
    const all = Array.from(fileList);
    const nonImages = all.filter((f) => !f.type.startsWith("image/"));
    if (nonImages.length > 0) void addContextFiles(nonImages);
    if (imageUnsupported) { if (nonImages.length === 0) setError(imageUnsupportedText); return; }
    const incoming = all.filter((f) => f.type.startsWith("image/"));
    if (incoming.length === 0) { if (nonImages.length === 0) setError("仅支持 PNG、JPEG、WEBP、GIF 图片"); return; }
    if (images.length + incoming.length > 5) { setError("单条消息最多附带 5 张图片"); return; }
    for (const file of incoming) {
      const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const previewUrl = URL.createObjectURL(file);
      setImages((prev) => [...prev, { localId, previewUrl, uploading: true }]);
      try {
        const attachment = await uploadImage(file, file.name);
        setImages((prev) => prev.map((item) => item.localId === localId ? { ...item, uploading: false, attachment } : item));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setImages((prev) => prev.filter((item) => item.localId !== localId));
        URL.revokeObjectURL(previewUrl);
        setError(msg);
      }
    }
  }

  function removeImage(localId: string) {
    setImages((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.localId !== localId);
    });
  }

  function removeAttachedFile(file: string) {
    const next = attachedFiles.filter((item) => item !== file);
    setAttachedFiles(next);
    persistDraft(text, next, contextAttachments);
  }

  function removePastedSnippet(id: string) {
    const next = pastedSnippets.filter((item) => item.id !== id);
    setPastedSnippets(next);
    persistDraft(text, attachedFiles, contextAttachments, next);
  }

  function expandSnippetToInput(snippet: PastedSnippet) {
    const nextSnippets = pastedSnippets.filter((item) => item.id !== snippet.id);
    const nextText = mergeComposerText(text, snippet.text);
    setPastedSnippets(nextSnippets);
    setText(nextText);
    persistDraft(nextText, attachedFiles, contextAttachments, nextSnippets);
    window.setTimeout(() => { resizeTextarea(textareaRef.current); textareaRef.current?.focus(); }, 0);
  }

  function acceptSuggestion() {
    if (!activeSuggestion) return;
    setText(activeSuggestion);
    if (thread) store.dismissPromptSuggestion(thread.id);
    persistDraft(activeSuggestion, attachedFiles, contextAttachments, pastedSnippets);
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      resizeTextarea(el);
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
  }

  function selectMode(next: ThreadInteractionMode) {
    if (isRunning || next === interactionMode) return;
    if (isStandalone && (next === "collab" || next === "fusion")) return;
    if (next === "collab" && thread?.workspace_mode === "worktree") return;
    if (thread) void store.setThreadInteractionMode(thread.id, next).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    else store.setDraftInteractionMode(next);
  }

  function cycleMode() {
    const order: ThreadInteractionMode[] = isStandalone ? ["code", "plan"] : thread?.workspace_mode === "worktree" ? ["code", "plan", "fusion"] : ["code", "plan", "fusion", "collab"];
    const index = order.indexOf(interactionMode);
    selectMode(order[(index + 1) % order.length] ?? "code");
  }

  async function handleModelChange(next: ModelSelection) {
    if (!thread) {
      store.setDraftModel(next);
      return;
    }
    setError(null);
    try {
      await store.configureThread(thread.id, next);
      store.setDraftModel(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function toggleAssistantSelection(id: string) {
    setSelectedAssistants((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]);
    setAssistantMenu(false);
    textareaRef.current?.focus({ preventScroll: true });
  }

  async function handleSend(delivery?: "queue" | "steer" | "interrupt") {
    if (sendingRef.current) return;
    if (!isRunning && slashQuery === null && await tryExecuteTypedSlash()) return;
    if (isRunning && interactionMode === "collab") { setError("协作流水线严格串行运行中，请先停止当前协作"); return; }
    if (images.some((img) => img.uploading)) { setError("图片上传中，请稍候"); return; }
    if (fileUploading > 0) { setError("文件上传中，请稍候"); return; }
    const readyImages = images.map((img) => img.attachment).filter((a): a is ImageAttachment => Boolean(a));
    if (!text.trim() && readyImages.length === 0 && attachedFiles.length === 0 && contextAttachments.length === 0 && pastedSnippets.length === 0 && selectedAssistants.length === 0) return;

    const snap = { key: activeDraftKey, text, attachedFiles, contextAttachments, pastedSnippets, images, assistants: selectedAssistants };
    const finalText = composeUserMessageWithPastes(snap.text, snap.attachedFiles, snap.pastedSnippets);
    sendingRef.current = true;
    setSending(true);
    setError(null);
    if (snap.text.trim()) promptHistoryRef.current = recordPromptHistory(snap.text);
    setHistoryCursor(-1); setHistoryStash(""); setText(""); setAttachedFiles([]); setContextAttachments([]); setPastedSnippets([]); setImages([]); setSelectedAssistants([]);
    closeMentions();
    clearThreadDraft(snap.key);
    window.setTimeout(() => resizeTextarea(textareaRef.current), 0);
    try {
      await store.sendFromComposer(finalText, readyImages, delivery, snap.contextAttachments, snap.assistants.length ? snap.assistants : undefined);
      for (const img of snap.images) URL.revokeObjectURL(img.previewUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      const cur = draftRef.current;
      if (cur.key === snap.key && !cur.text && !cur.attachedFiles.length && !cur.contextAttachments.length && !cur.pastedSnippets.length) {
        setText(snap.text); setAttachedFiles(snap.attachedFiles); setContextAttachments(snap.contextAttachments); setPastedSnippets(snap.pastedSnippets); setImages(snap.images); setSelectedAssistants(snap.assistants);
        saveThreadDraft(snap.key, { text: snap.text, attachedFiles: snap.attachedFiles, contextAttachments: snap.contextAttachments, pastedSnippets: snap.pastedSnippets });
        window.setTimeout(() => resizeTextarea(textareaRef.current), 0);
      } else {
        for (const img of snap.images) URL.revokeObjectURL(img.previewUrl);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function updateSlashState(value: string, cursor: number): boolean {
    const before = value.slice(0, cursor);
    if (before.startsWith("/") && !before.includes("\n")) {
      setSlashQuery(before.slice(1));
      if (!slashLoadedRef.current) {
        slashLoadedRef.current = true;
        void listSkills(thread?.id).then(setSlashSkills).catch(() => undefined);
      }
      return true;
    }
    setSlashQuery(null);
    return false;
  }

  function slashArgs(): string {
    const line = text.split("\n")[0] ?? "";
    return line.split(/\s+/).slice(1).join(" ").trim() || "";
  }

  function clearComposerText() {
    setText("");
    setHistoryCursor(-1);
    persistDraft("", attachedFiles, contextAttachments);
    window.setTimeout(() => resizeTextarea(textareaRef.current), 0);
  }

  async function executeSlashEntry(entry: SlashEntry) {
    setSlashQuery(null);
    setError(null);
    const payload = entry.payload;
    try {
      if (payload.type === "fill") {
        setText(payload.text);
        window.setTimeout(() => { resizeTextarea(textareaRef.current); textareaRef.current?.focus(); }, 0);
        return;
      }
      if (payload.type === "clear") { clearComposerText(); return; }
      if (payload.type === "new") { store.startNewThreadDraft(); clearComposerText(); return; }
      if (payload.type === "mode") { selectMode(payload.mode); clearComposerText(); return; }
      if (payload.type === "perm") {
        if (thread) await store.setThreadPermissionMode(thread.id, payload.mode);
        else store.setDraftPermissionMode(payload.mode);
        clearComposerText();
        return;
      }
      if (!thread) return;
      clearComposerText();
      if (payload.type === "compact") await compactThread(thread.id, slashArgs() || undefined);
      else if (payload.type === "handoff") await handoffThread({ thread_id: thread.id, ...(slashArgs() ? { focus: slashArgs() } : {}) });
      else if (payload.type === "fork") await forkThread({ thread_id: thread.id });
      else if (payload.type === "export") await exportThreadDownload(thread.id, "markdown");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function tryExecuteTypedSlash(): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") || trimmed.includes("\n")) return false;
    const [cmd] = trimmed.split(/\s+/);
    const entries = buildSlashEntries("", slashSkills, Boolean(thread));
    const exact = entries.find((entry) => entry.command === cmd || entry.command.split(/\s+/)[0] === cmd);
    if (!exact) return false;
    await executeSlashEntry(exact);
    return true;
  }

  function stopRunningTurn() {
    if (thread) void store.interruptThread(thread.id);
  }

  const ModeIcon = interactionMode === "collab" ? IconCollab : interactionMode === "fusion" ? IconFusion : interactionMode === "plan" ? IconModePlan : IconModeCode;
  const modeOptions = [
    { key: "code" as const, label: "编码", hint: "读写执行", icon: IconModeCode },
    { key: "plan" as const, label: "规划", hint: "只读分析", icon: IconModePlan },
    { key: "fusion" as const, label: "双擎", hint: "主控 + 副手", icon: IconFusion, disabled: isStandalone },
    { key: "collab" as const, label: "协作", hint: "四角色全自动", icon: IconCollab, disabled: isStandalone || thread?.workspace_mode === "worktree" },
  ];
  const composerModeLabel = interactionMode === "collab" ? "协作" : interactionMode === "fusion" ? "双擎" : interactionMode === "plan" ? "规划" : "编码";
  const slashEntries = slashQuery !== null ? buildSlashEntries(slashQuery, slashSkills, Boolean(thread)) : [];

  return (
    <div className={variant === "centered" ? "w-full" : "composer-dock-shell bg-[var(--bg)] px-6 md:px-12 pb-6 pt-2"}>
      <div className="mx-auto max-w-3xl">
        <AssistantStatusStrip threadId={thread?.id} />
        <QueuedBar
          messages={queuedMessages}
          idle={!isRunning}
          onResume={() => { if (thread) void store.resumeQueuedMessages(thread.id); }}
          onCancel={async (id) => {
            if (!thread) return;
            const removed = await store.cancelQueuedMessage(thread.id, id);
            if (removed && !text.trim()) {
              setText(removed.text);
              window.setTimeout(() => resizeTextarea(textareaRef.current), 0);
            }
          }}
          onPromote={(id) => { if (thread) void store.promoteQueuedMessage(thread.id, id); }}
        />
        <div
          ref={cardContainerRef}
          className={`relative rounded-xl border bg-[var(--sidebar)] surface-composer transition-colors ${dragging ? "border-[var(--border-strong)] border-dashed" : "border-[var(--border)]"}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
          }}
        >
          <Popover open={switching} onClose={() => setSwitching(false)} anchorRef={modelButtonRef} side="top" align="end" className="w-112 max-w-[calc(100vw-32px)] p-3 flex flex-col overflow-hidden">
            {switching ? (
              <ModelSelector
                value={activeSpec}
                discovery={state.discovery}
                onChange={(next) => { void handleModelChange(next); }}
                onSelectComplete={() => setSwitching(false)}
              />
            ) : null}
          </Popover>

          <Popover open={effortMenu && effortOptions.length > 0} onClose={() => setEffortMenu(false)} anchorRef={effortButtonRef} side="top" align="end" className="w-72 max-w-[calc(100vw-32px)] p-3">
            <EffortSlider
              value={activeSpec.effort}
              options={effortOptions}
              disabled={isRunning}
              onChange={(effort) => {
                const next: ModelSelection = { ...activeSpec };
                if (effort) next.effort = effort;
                else delete next.effort;
                void handleModelChange(next);
              }}
            />
          </Popover>

          <Popover side="top" className="w-56 p-2" open={modeMenu} onClose={() => setModeMenu(false)} anchorRef={modeButtonRef}>
            <div className="space-y-1">
              {modeOptions.map((option) => {
                const OptionIcon = option.icon;
                const disabledReason = option.disabled ? (isStandalone ? "自由对话（无目录）不支持该模式" : "Worktree 会话不支持协作模式") : "";
                const button = (
                  <button
                    type="button"
                    disabled={option.disabled}
                    onClick={() => { setModeMenu(false); selectMode(option.key); }}
                    className="flex h-8 w-full items-center gap-2 rounded-lg px-3 text-left text-ui text-[var(--text)] transition-colors hover:bg-[var(--hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <OptionIcon size={14} className="shrink-0 text-[var(--muted)]" />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    <span className="shrink-0 text-xs text-[var(--muted)]">{option.hint}</span>
                    {interactionMode === option.key && <IconCheck size={14} className="shrink-0" />}
                  </button>
                );
                return disabledReason
                  ? <Tooltip key={option.key} content={disabledReason}><span className="block">{button}</span></Tooltip>
                  : <span key={option.key} className="block">{button}</span>;
              })}
            </div>
          </Popover>

          <Popover open={slashQuery !== null} onClose={() => setSlashQuery(null)} anchorRef={cardRef} side="top" matchWidth autoFocus={false} className="max-h-64 overflow-y-auto p-1">
            {slashQuery !== null ? (
              <Suspense fallback={null}>
                <SlashMenu entries={slashEntries} activeIndex={slashIndex} onSelect={(entry) => void executeSlashEntry(entry)} onHoverIndex={setSlashIndex} />
              </Suspense>
            ) : null}
          </Popover>

          <MentionPopover
            open={mentionQuery !== null}
            anchorRef={cardRef}
            tab={mentionTab}
            query={mentionQuery}
            files={mentions}
            gitSources={gitSources}
            activeIndex={mentionIndex}
            urlInput={urlInput}
            urlFetching={urlFetching}
            onClose={closeMentions}
            onTabChange={(nextTab) => { setMentionTab(nextTab); setMentionIndex(0); if (nextTab === "git") ensureGitSources(); }}
            onHoverIndex={setMentionIndex}
            onSelectFile={insertMention}
            onSelectGit={(source) => void attachGitSource(source)}
            onUrlChange={setUrlInput}
            onGrabUrl={() => void grabUrl()}
          />

          <div
            data-composer-live={showLiveBeam ? "true" : undefined}
            className={`relative overflow-hidden -mx-px -mt-px rounded-xl border bg-[var(--panel)] px-4 pt-4 pb-3 surface-composer-card transition-colors ${dragging ? "border-[var(--border-strong)] border-dashed bg-[var(--hover)]" : "border-[var(--border-strong)] focus-within:border-[var(--text)]/35"}`}
          >
            {showLiveBeam && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-[var(--border)] live-beam-track" />}
            {selectedAssistants.length > 0 && (
              <div className="mb-2 flex flex-wrap items-center gap-2">
                {selectedAssistants.map((id) => {
                  const assistant = state.assistants.find((item) => item.id === id);
                  if (!assistant) return null;
                  return (
                    <span key={id} className="flex h-7 items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--panel-alt)] pl-1 pr-2 text-xs">
                      <AssistantAvatar avatar={assistant.avatar} name={assistant.name} size={18} />
                      <span className="max-w-32 truncate font-medium text-[var(--text)]">{assistant.name}</span>
                      <button type="button" aria-label={`移除${assistant.name}`} onClick={() => setSelectedAssistants((prev) => prev.filter((item) => item !== id))} className="text-[var(--muted)] transition-colors hover:text-[var(--err)] cursor-pointer">×</button>
                    </span>
                  );
                })}
              </div>
            )}
            <ComposerAttachmentsStrip
              hasThread={Boolean(thread) && !isStandalone}
              attachedFiles={attachedFiles}
              contextAttachments={contextAttachments}
              pastedSnippets={pastedSnippets}
              images={images}
              onPreviewFile={(file) => void store.openFilePreview(file)}
              onRemoveFile={removeAttachedFile}
              onPreviewAttachment={(attachment) => void openArtifactInInspector(attachment.uri, attachment.name)}
              onRemoveAttachment={(uri) => {
                const next = contextAttachments.filter((item) => item.uri !== uri);
                setContextAttachments(next);
                persistDraft(text, attachedFiles, next);
              }}
              onPreviewSnippet={setPreviewSnippet}
              onRemoveSnippet={removePastedSnippet}
              onRemoveImage={removeImage}
            />
            <PastedSnippetDialog
              snippet={previewSnippet}
              onClose={() => setPreviewSnippet(null)}
              onExpandToInput={expandSnippetToInput}
              onRemove={removePastedSnippet}
            />

            {error && <div className="mb-2 text-xs text-[var(--err)]">{error}</div>}

            <div className="relative">
              <PromptSuggestionOverlay suggestion={activeSuggestion} onAccept={acceptSuggestion} />
              <textarea
              data-composer-input=""
              ref={(node) => { textareaRef.current = node; resizeTextarea(node); }}
              rows={1}
              value={text}
              onChange={(e) => {
                const nextVal = e.target.value;
                setText(nextVal);
                setHistoryCursor(-1);
                persistDraft(nextVal, attachedFiles, contextAttachments);
                resizeTextarea(e.target);
                setSlashIndex(0);
                const slashActive = updateSlashState(nextVal, e.target.selectionStart);
                if (slashActive) closeMentions();
                else void updateMentions(nextVal, e.target.selectionStart);
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.items).map((item) => item.kind === "file" ? item.getAsFile() : null).filter((f): f is File => Boolean(f));
                if (files.length) { e.preventDefault(); void addFiles(files); return; }
                const pasted = e.clipboardData.getData("text/plain");
                if (!pasted || !shouldCollapsePaste(pasted)) return;
                e.preventDefault();
                if (pastedSnippets.length >= MAX_PASTED_SNIPPETS) { setError(`单条消息最多附带 ${MAX_PASTED_SNIPPETS} 段折叠粘贴内容`); return; }
                const nextSnippets = [...pastedSnippets, createPastedSnippet(pasted, pastedSnippets.length)];
                setPastedSnippets(nextSnippets);
                setError(null);
                persistDraft(text, attachedFiles, contextAttachments, nextSnippets);
              }}
              onKeyDown={(e) => {
                if (slashQuery !== null) {
                  if (e.key === "ArrowDown") { e.preventDefault(); setSlashIndex((index) => Math.min(slashEntries.length - 1, index + 1)); return; }
                  if (e.key === "ArrowUp") { e.preventDefault(); setSlashIndex((index) => Math.max(0, index - 1)); return; }
                  if ((e.key === "Tab" || e.key === "Enter") && !e.nativeEvent.isComposing && slashEntries[slashIndex]) { e.preventDefault(); void executeSlashEntry(slashEntries[slashIndex]!); return; }
                  if (e.key === "Escape") { e.preventDefault(); setSlashQuery(null); return; }
                }
                if (mentionQuery !== null) {
                  const count = mentionTab === "file" ? mentions.length : mentionTab === "git" ? gitSources.length : 0;
                  if (e.key === "Escape") { e.preventDefault(); closeMentions(); return; }
                  if (e.key === "ArrowDown" && count > 0) { e.preventDefault(); setMentionIndex((index) => (index + 1) % count); return; }
                  if (e.key === "ArrowUp" && count > 0) { e.preventDefault(); setMentionIndex((index) => (index - 1 + count) % count); return; }
                  if ((e.key === "Tab" || e.key === "Enter") && !e.nativeEvent.isComposing && count > 0) {
                    e.preventDefault();
                    const idx = Math.min(mentionIndex, count - 1);
                    if (mentionTab === "file" && mentions[idx]) insertMention(mentions[idx]!);
                    else if (mentionTab === "git" && gitSources[idx]) void attachGitSource(gitSources[idx]!);
                    return;
                  }
                }
                if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing && activeSuggestion) { e.preventDefault(); acceptSuggestion(); return; }
                if (e.key === "Escape" && activeSuggestion && thread && !hasOpenLayer()) { e.preventDefault(); store.dismissPromptSuggestion(thread.id); return; }
                if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.nativeEvent.isComposing) {
                  const el = e.currentTarget;
                  const dir = e.key === "ArrowUp" && el.selectionStart === 0 && el.selectionEnd === 0 && (!text || historyCursor >= 0) ? "prev" : e.key === "ArrowDown" && historyCursor >= 0 && el.selectionStart === el.value.length && el.selectionEnd === el.value.length ? "next" : null;
                  if (dir) {
                    const stepped = stepPromptHistory(promptHistoryRef.current, historyCursor, text, historyStash, dir);
                    if (stepped.changed) {
                      e.preventDefault();
                      setHistoryCursor(stepped.cursor);
                      setHistoryStash(stepped.stashed);
                      setText(stepped.text);
                      persistDraft(stepped.text, attachedFiles, contextAttachments);
                      window.setTimeout(() => resizeTextarea(textareaRef.current), 0);
                      return;
                    }
                  }
                }
                if (e.key === "Escape" && isRunning && thread && !hasOpenLayer()) { e.preventDefault(); void store.interruptThread(thread.id); return; }
                if (e.key === "Tab" && e.shiftKey) { e.preventDefault(); if (mentionQuery === null) cycleMode(); return; }
                if (e.key === "Backspace" && !text && (pastedSnippets.length > 0 || attachedFiles.length > 0)) {
                  e.preventDefault();
                  if (pastedSnippets.length > 0) removePastedSnippet(pastedSnippets[pastedSnippets.length - 1]!.id);
                  else removeAttachedFile(attachedFiles[attachedFiles.length - 1]!);
                  return;
                }
                const sendByEnter = state.sendKey === "enter" ? !e.shiftKey : (e.metaKey || e.ctrlKey);
                const newlineByEnter = state.sendKey === "mod-enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey;
                if (e.key === "Enter" && !e.nativeEvent.isComposing && sendByEnter && !newlineByEnter) { e.preventDefault(); void handleSend(isRunning ? runningDelivery : undefined); }
              }}
              placeholder={placeholder}
              className="block min-h-10 w-full resize-none bg-transparent text-sm leading-6 placeholder:text-[var(--muted)] focus:outline-none"
            />
            </div>

            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex shrink-0 items-center gap-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.txt,.md,.log,.json,.jsonl,.yaml,.yml,.toml,.csv,.tsv,.xml,.sql,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.sh,.diff,.patch"
                  multiple
                  className="hidden"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }}
                />
                <Tooltip content="添加附件或引用文件">
                  <button
                    ref={attachButtonRef}
                    type="button"
                    aria-label="添加附件或引用文件"
                    onClick={() => setAttachMenu((value) => !value)}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconAdd size={16} />
                  </button>
                </Tooltip>
                <Menu
                  open={attachMenu}
                  onClose={() => setAttachMenu(false)}
                  anchorRef={attachButtonRef}
                  side="top"
                  className="w-48"
                  items={[
                    { key: "image", label: "上传图片", hint: imageUnsupported ? "不支持" : "粘贴/拖拽", icon: <IconImage size={14} />, disabled: imageUnsupported, onSelect: () => fileInputRef.current?.click() },
                    { key: "upload", label: "上传文件（PDF/日志/文本）", hint: "≤10MB", icon: <IconFile size={14} />, onSelect: () => fileInputRef.current?.click() },
                    { key: "file", label: "引用项目文件", hint: isStandalone ? "需绑定目录" : "@", icon: <IconMention size={14} />, disabled: isStandalone, onSelect: startMention },
                  ]}
                />

                {interactionMode !== "collab" && (
                  <>
                    <Tooltip content={interactionMode === "fusion" ? "指定助手（由主引擎拆解并委派）" : "唤起助手"}>
                      <button
                        ref={assistantButtonRef}
                        type="button"
                        aria-label="唤起助手"
                        onClick={() => setAssistantMenu((value) => !value)}
                        className={`flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer ${selectedAssistants.length > 0 ? "bg-[var(--panel-alt)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                      >
                        <IconMention size={14} />
                        <span>助手{selectedAssistants.length > 0 ? ` ${selectedAssistants.length}` : ""}</span>
                      </button>
                    </Tooltip>
                    <Popover open={assistantMenu} onClose={() => setAssistantMenu(false)} anchorRef={assistantButtonRef} side="top" className="max-h-72 w-64 overflow-y-auto p-1">
                      {state.assistants.length === 0 ? (
                        <div className="px-2 py-3 text-xs text-[var(--muted)]">还没有助手，去「设置 → 自定义助手」创建。</div>
                      ) : (
                        state.assistants.filter((assistant) => assistant.enabled).map((assistant) => {
                          const picked = selectedAssistants.includes(assistant.id);
                          return (
                            <button
                              key={assistant.id}
                              type="button"
                              disabled={Boolean(assistant.invalid)}
                              title={assistant.invalid ?? assistant.description}
                              onClick={() => toggleAssistantSelection(assistant.id)}
                              className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors disabled:opacity-40 cursor-pointer ${picked ? "bg-[var(--panel-alt)]" : "hover:bg-[var(--hover)]"}`}
                            >
                              <AssistantAvatar avatar={assistant.avatar} name={assistant.name} size={22} />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-ui text-[var(--text)]">{assistant.name}</span>
                                <span className="block truncate text-xs text-[var(--muted)]">{assistant.invalid ? `不可用：${assistant.invalid}` : assistant.description || `${assistant.profile.engine}${assistant.access === "read_only" ? " · 只读" : ""}`}</span>
                              </span>
                              {picked && <IconCheck size={14} className="text-[var(--accent)]" />}
                            </button>
                          );
                        })
                      )}
                    </Popover>
                  </>
                )}
              </div>

              <div className="flex min-w-0 items-center gap-2">
                {interactionMode === "collab" ? (
                  <Suspense fallback={null}>
                    <CollabTeamButton thread={thread} disabled={isRunning} onError={setError} />
                  </Suspense>
                ) : interactionMode === "fusion" ? (
                  <Suspense fallback={null}>
                    <FusionPairButton thread={thread} disabled={isRunning} onError={setError} />
                  </Suspense>
                ) : (
                  <>
                    <Tooltip content={isRunning ? "回合进行中无法切换模型" : modelTooltip}>
                      <button
                        ref={modelButtonRef}
                        type="button"
                        aria-disabled={isRunning}
                        aria-label="选择引擎、供应商、模型与推理强度"
                        onClick={() => { if (!isRunning) setSwitching((v) => !v); }}
                        className="flex h-8 max-w-[240px] min-w-0 items-center gap-2 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] aria-disabled:opacity-45 aria-disabled:cursor-not-allowed cursor-pointer"
                      >
                        {ActiveBrandIcon ? <ActiveBrandIcon size={14} className="shrink-0 text-[var(--muted)]" /> : <IconDesktop size={14} className="shrink-0 text-[var(--muted)]" />}
                        <span className="truncate">{displayModelLabel}</span>
                        {effortOptions.length === 0 && activeSpec.effort && (
                          <span
                            style={{ color: activeEffortTone.color }}
                            className="shrink-0 text-xs font-medium"
                          >
                            {formatEffortLabel(activeSpec.effort)}
                          </span>
                        )}
                      </button>
                    </Tooltip>

                    {effortOptions.length > 0 && (
                      <Tooltip content={isRunning ? "回合进行中无法调整思考强度" : `${effortTooltip(activeSpec.effort)}（点击拖动调节）`}>
                        <button
                          ref={effortButtonRef}
                          type="button"
                          aria-disabled={isRunning}
                          aria-label="调节思考强度"
                          onClick={() => { if (!isRunning) setEffortMenu((v) => !v); }}
                          style={activeSpec.effort ? { color: activeEffortTone.color } : undefined}
                          className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] aria-disabled:opacity-45 aria-disabled:cursor-not-allowed cursor-pointer"
                        >
                          <IconThinking size={14} className="shrink-0" style={activeSpec.effort ? { color: activeEffortTone.color } : undefined} />
                          <span>{formatEffortLabel(activeSpec.effort)}</span>
                        </button>
                      </Tooltip>
                    )}
                  </>
                )}

                {!isRunning && (
                  <Tooltip content="发送" shortcut={sendShortcut}>
                    <button
                      type="button"
                      aria-label="发送"
                      disabled={sending || images.some((i) => i.uploading) || draftEmpty}
                      onClick={() => void handleSend()}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--brand)] text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-90 active:scale-[0.97] disabled:opacity-30 cursor-pointer"
                    >
                      <IconSend size={16} />
                    </button>
                  </Tooltip>
                )}

                {isRunning && !draftEmpty && interactionMode !== "collab" && (
                  <>
                    <div className="inline-flex h-8 items-center rounded-full bg-[var(--accent)] text-[var(--on-solid)]">
                      <Tooltip content={runningDelivery === "steer" ? "插话发送" : "加入排队"} shortcut={sendShortcut}>
                        <button
                          type="button"
                          aria-label={runningDelivery === "steer" ? "插话发送" : "加入排队"}
                          disabled={sending || images.some((i) => i.uploading)}
                          onClick={() => void handleSend(runningDelivery)}
                          className="flex h-8 items-center gap-1 rounded-l-full px-3 text-xs font-medium transition-[transform,opacity,background-color] duration-120 hover:opacity-90 active:scale-[0.97] disabled:opacity-30 cursor-pointer"
                        >
                          {runningDelivery === "steer" ? <IconSteer size={14} /> : <IconQueue size={14} />}
                          <span>{runningDelivery === "steer" ? "插话" : "排队"}</span>
                        </button>
                      </Tooltip>
                      <span className="h-4 w-px bg-[var(--on-solid)]/25" />
                      <button
                        ref={deliveryButtonRef}
                        type="button"
                        aria-label="切换插话或排队"
                        onClick={() => setDeliveryMenu((value) => !value)}
                        className="flex h-8 w-7 items-center justify-center rounded-r-full transition-[opacity,background-color] duration-120 hover:opacity-90 cursor-pointer"
                      >
                        <IconChevronDown size={14} />
                      </button>
                    </div>
                    <Menu
                      open={deliveryMenu}
                      onClose={() => setDeliveryMenu(false)}
                      anchorRef={deliveryButtonRef}
                      side="top"
                      align="end"
                      className="w-52"
                      items={[
                        { key: "steer", label: "插话发送", hint: "即时纠偏", icon: <IconSteer size={14} />, checked: runningDelivery === "steer", onSelect: () => setRunningDelivery("steer") },
                        { key: "queue", label: "加入排队", hint: "本轮后执行", icon: <IconQueue size={14} />, checked: runningDelivery === "queue", onSelect: () => setRunningDelivery("queue") },
                      ]}
                    />
                    <Tooltip content="停止当前回合" shortcut="Esc">
                      <button
                        type="button"
                        aria-label="停止当前回合"
                        onClick={stopRunningTurn}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--panel-alt)] text-[var(--text)] transition-[transform,background-color,border-color] duration-120 hover:border-[var(--text)]/40 hover:bg-[var(--hover)] active:scale-[0.95] cursor-pointer"
                      >
                        <IconStop size={12} weight="fill" />
                      </button>
                    </Tooltip>
                  </>
                )}

                {isRunning && (draftEmpty || interactionMode === "collab") && (
                  <Tooltip content="停止当前回合" shortcut="Esc">
                    <button
                      type="button"
                      aria-label="停止当前回合"
                      onClick={stopRunningTurn}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--brand)] text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-85 active:scale-[0.95] cursor-pointer"
                    >
                      <IconStop size={12} weight="fill" />
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <ComposerWorkspaceControls thread={thread} />
              <Tooltip content={isRunning ? "回合进行中无法切换模式" : interactionMode === "collab" ? "协作模式 · 四角色全自动" : interactionMode === "fusion" ? "双擎模式 · 主控 Lead + 副手 Sidekick" : interactionMode === "plan" ? "规划模式 · 只读分析" : "编码模式 · 读写执行"} shortcut="⇧Tab">
                <button
                  ref={modeButtonRef}
                  type="button"
                  aria-disabled={isRunning}
                  aria-label="切换编码 / 规划 / 双擎 / 协作模式"
                  onClick={() => { if (!isRunning) setModeMenu((v) => !v); }}
                  className={`flex h-7 items-center gap-2 rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer aria-disabled:opacity-45 aria-disabled:cursor-not-allowed ${interactionMode === "plan" || interactionMode === "collab" || interactionMode === "fusion" ? "bg-[var(--panel)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                >
                  <ModeIcon size={14} className="shrink-0" />
                  <span>{composerModeLabel}</span>
                  <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
                </button>
              </Tooltip>
              <PermissionModeButton thread={thread} onError={setError} />
            </div>
            <div className="flex shrink-0 items-center gap-2 pr-1">
              <ContextUsage usage={thread?.usage} fallbackWindow={fallbackWindow} fusionUsage={thread?.fusion_usage} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
