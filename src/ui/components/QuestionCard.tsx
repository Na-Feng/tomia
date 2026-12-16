import { useCallback, useRef, useState } from "react";
import { extractAnswerText, normalizeGenericQuestion, normalizeQuestionDecisionAnswer, resolveSingleFieldValues } from "../../adapters/question-shared";
import type { NormalizedQuestionAnswer, NormalizedQuestionDetail, QuestionField, QuestionFieldAnswer, ThreadItemRecord } from "../../types";
import { IconCheck, IconHide, IconSectionClosed, IconSectionOpen, IconShow, IconGlobe } from "../icons";
import { store } from "../store";
import { MOD_KEY, Tooltip, hasOpenLayer } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";

export function isFieldAnswered(field: QuestionField, answer: QuestionFieldAnswer | undefined): boolean {
  if (field.kind === "boolean") return typeof answer?.value === "boolean";
  if (field.kind === "number") {
    if (typeof answer?.value === "number") return Number.isFinite(answer.value);
    return Boolean(answer?.text?.trim()) && Number.isFinite(Number(answer?.text));
  }
  return resolveSingleFieldValues(field, answer).length > 0;
}

export function formatAnsweredValue(field: QuestionField, answer: QuestionFieldAnswer | undefined): string {
  if (field.secret) return isFieldAnswered(field, answer) ? "••••••" : "未填写";
  if (field.kind === "boolean") {
    if (typeof answer?.value === "boolean") return answer.value ? "是" : "否";
    return extractAnswerText(field, answer) || "未填写";
  }
  return extractAnswerText(field, answer) || "未填写";
}

function initialAnswers(detail: NormalizedQuestionDetail): Record<string, QuestionFieldAnswer> {
  const answers: Record<string, QuestionFieldAnswer> = {};
  for (const field of detail.questions) {
    if (field.defaultValue === undefined) continue;
    if (typeof field.defaultValue === "boolean") answers[field.id] = { value: field.defaultValue };
    else if (typeof field.defaultValue === "number") answers[field.id] = { text: String(field.defaultValue), value: field.defaultValue };
    else answers[field.id] = { text: field.defaultValue, value: field.defaultValue };
  }
  return answers;
}

export function QuestionCard({ item, queuedCount = 0, queuedAllQuestions = false }: { item: ThreadItemRecord; queuedCount?: number; queuedAllQuestions?: boolean }) {
  const approvalId = String(item.data.approval_id ?? "");
  const approvalState = String(item.data.state ?? "PENDING");
  const req = (typeof item.data.request === "object" && item.data.request !== null ? item.data.request : undefined) as Record<string, unknown> | undefined;
  const detail: NormalizedQuestionDetail = normalizeGenericQuestion(req?.detail ?? req ?? item.data);

  if (approvalState !== "PENDING") return <AnsweredCard item={item} approvalId={approvalId} approvalState={approvalState} detail={detail} />;
  return <PendingCard approvalId={approvalId} detail={detail} queuedCount={queuedCount} queuedAllQuestions={queuedAllQuestions} />;
}

function statusPill(approvalState: string) {
  if (approvalState === "APPROVED") return <span className="rounded-full bg-[var(--ok-soft)] px-2 py-1 text-xs font-medium text-[var(--ok)]">已回答</span>;
  if (approvalState === "DENIED") return <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 text-xs font-medium text-[var(--muted)]">已跳过</span>;
  return <span className="rounded-full bg-[var(--err-soft)] px-2 py-1 text-xs font-medium text-[var(--err)]">已超时</span>;
}

function AnsweredCard({ item, approvalId, approvalState, detail }: { item: ThreadItemRecord; approvalId: string; approvalState: string; detail: NormalizedQuestionDetail }) {
  const decision = (typeof item.data.decision === "object" && item.data.decision !== null ? item.data.decision : {}) as { approved?: boolean; reason?: string; value?: unknown };
  const rawValue = "value" in decision || "approved" in decision ? decision.value : item.data.decision;
  const parsed = normalizeQuestionDecisionAnswer(detail, rawValue);
  const title = detail.title || (detail.questions.length === 1 ? "已确认问题" : "已确认询问");
  return (
    <div id={`approval-${approvalId}`} className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-3 text-ui space-y-2 surface-card">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <TomiaMascot name={approvalState === "APPROVED" ? "happy" : "sleep"} size={22} />
          <span className="truncate font-medium text-[var(--text)]">{title}</span>
        </span>
        {statusPill(approvalState)}
      </div>
      {approvalState !== "APPROVED" || parsed.status === "skipped" ? (
        <div className="space-y-1">
          <div className="text-xs text-[var(--muted)]">{detail.questions[0]?.question ?? detail.description ?? ""}</div>
          <div className="text-xs text-[var(--muted)]">{decision.reason ?? "已跳过此询问"}</div>
        </div>
      ) : detail.mode === "url" ? (
        <div className="space-y-1">
          {detail.description && <div className="text-xs text-[var(--muted)]">{detail.description}</div>}
          {detail.url && <div className="truncate font-mono text-xs text-[var(--muted)]">{detail.url}</div>}
          <div className="text-xs font-medium text-[var(--ok)]">已完成外部授权</div>
        </div>
      ) : detail.questions.length === 0 ? (
        <div className="space-y-1">
          {detail.description && <div className="text-xs text-[var(--muted)]">{detail.description}</div>}
          <div className="text-xs font-medium text-[var(--ok)]">已确认</div>
        </div>
      ) : (
        <div className="space-y-2">
          {detail.questions.map((field) => (
            <div key={field.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                {field.header && <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1 text-xs text-[var(--muted)]">{field.header}</span>}
                <span className="text-xs text-[var(--muted)]">{field.question}</span>
              </div>
              <div className="text-ui font-medium text-[var(--text)]">{formatAnsweredValue(field, parsed.answers[field.id])}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PendingCard({ approvalId, detail, queuedCount = 0, queuedAllQuestions = false }: { approvalId: string; detail: NormalizedQuestionDetail; queuedCount?: number; queuedAllQuestions?: boolean }) {
  const [answers, setAnswers] = useState<Record<string, QuestionFieldAnswer>>(() => initialAnswers(detail));
  const [otherOpen, setOtherOpen] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(0);
  const [expandedPreview, setExpandedPreview] = useState<Record<string, boolean>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const multi = detail.questions.length > 1;
  const field = detail.questions[step] ?? detail.questions[0];
  const allRequiredAnswered = detail.questions.every((q) => q.required === false || isFieldAnswered(q, answers[q.id]));
  const singleText = detail.questions.length === 1 && detail.questions[0]?.kind === "text";
  const hasNext = multi && step < detail.questions.length - 1;
  const showSubmit = !hasNext || allRequiredAnswered;
  const primaryNext = hasNext && !allRequiredAnswered;

  function patchAnswer(id: string, patch: QuestionFieldAnswer) {
    setAnswers((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }

  async function decide(approved: boolean, payload: NormalizedQuestionAnswer) {
    setActionError(null);
    setSubmitting(true);
    try {
      await store.decideApproval(approvalId, approved, payload);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }

  function submit() {
    if (!allRequiredAnswered || submitting) return;
    const cleaned: Record<string, QuestionFieldAnswer> = {};
    for (const [id, answer] of Object.entries(answers)) {
      const next = { ...answer };
      if (!otherOpen[id]) delete next.otherText;
      cleaned[id] = next;
    }
    void decide(true, { answers: cleaned, status: "answered" });
  }

  function onCardKeyDown(event: React.KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  }

  const keyStateRef = useRef({ field, answers, step, multi, submitting, allRequiredAnswered, detail, submit, patchAnswer, setOtherOpen, setStep });
  keyStateRef.current = { field, answers, step, multi, submitting, allRequiredAnswered, detail, submit, patchAnswer, setOtherOpen, setStep };

  const cardShortcutRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      const cur = keyStateRef.current;
      if (cur.submitting || hasOpenLayer()) return;
      const active = document.activeElement;
      const inEditable = active instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (!inEditable && cur.allRequiredAnswered) {
          event.preventDefault();
          cur.submit();
        }
        return;
      }
      if (inEditable || event.metaKey || event.ctrlKey || event.altKey || !cur.field) return;
      if (event.key >= "1" && event.key <= "9") {
        const index = Number(event.key) - 1;
        if (cur.field.kind === "boolean" && index < 2) {
          event.preventDefault();
          cur.patchAnswer(cur.field.id, { value: index === 0 });
          return;
        }
        const options = cur.field.options ?? [];
        const opt = options[index];
        if (opt) {
          event.preventDefault();
          const selected = cur.answers[cur.field.id]?.selected ?? [];
          if (cur.field.multiSelect) {
            cur.patchAnswer(cur.field.id, { selected: selected.includes(opt.label) ? selected.filter((item) => item !== opt.label) : [...selected, opt.label] });
          } else {
            cur.patchAnswer(cur.field.id, { selected: [opt.label], otherText: undefined });
            cur.setOtherOpen((prev) => ({ ...prev, [cur.field!.id]: false }));
          }
          return;
        }
      }
      if (cur.multi && event.key === "ArrowRight" && cur.step < cur.detail.questions.length - 1) {
        event.preventDefault();
        cur.setStep(cur.step + 1);
      } else if (cur.multi && event.key === "ArrowLeft" && cur.step > 0) {
        event.preventDefault();
        cur.setStep(cur.step - 1);
      } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        if (cur.multi && cur.step < cur.detail.questions.length - 1 && isFieldAnswered(cur.field, cur.answers[cur.field.id])) {
          event.preventDefault();
          cur.setStep(cur.step + 1);
        } else if (cur.allRequiredAnswered) {
          event.preventDefault();
          cur.submit();
        }
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, []);

  const safeUrl = detail.url && /^https?:\/\//i.test(detail.url) ? detail.url : undefined;

  return (
    <div ref={cardShortcutRef} id={`approval-${approvalId}`} onKeyDown={onCardKeyDown} className="rounded-xl border border-[var(--border)] bg-[var(--panel)] surface-card overflow-hidden text-ui">
      <div className="flex items-center justify-between gap-2 bg-[var(--panel-alt)]/60 px-4 py-3 border-b border-[var(--border)]">
        <span className="flex min-w-0 items-center gap-2">
          <TomiaMascot name="waiting" size={28} />
          <span className="truncate font-medium text-[var(--text)]">{detail.title || "需要你的确认回答"}</span>
          {multi && <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{step + 1}/{detail.questions.length}</span>}
        </span>
        <span className="shrink-0 rounded-full bg-[var(--panel)] px-2 py-1 text-xs font-medium text-[var(--warn)]">
          {queuedCount > 0 ? `待回答 · 后续 ${queuedCount} ${queuedAllQuestions ? "题" : "项"}` : "待回答"}
        </span>
      </div>

      <div className="p-4 space-y-3">
      {detail.description && <p className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap">{detail.description}</p>}

      {detail.mode === "url" ? (
        <>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] p-3 flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <IconGlobe size={14} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate font-mono text-xs text-[var(--text-secondary)]">{detail.url ?? "外部授权链接"}</span>
            </span>
            {safeUrl && (
              <a href={safeUrl} target="_blank" rel="noreferrer" className="shrink-0 rounded-md border border-[var(--border-strong)] px-2 py-1 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)]">
                打开链接
              </a>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(true, { answers: {}, status: "answered" })}
              className="h-8 rounded-lg bg-[var(--brand)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] cursor-pointer disabled:opacity-50"
            >
              已完成授权
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(false, { answers: {}, status: "skipped" })}
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
          </div>
        </>
      ) : field ? (
        <>
          {multi && (
            <div className="flex flex-wrap gap-2">
              {detail.questions.map((q, idx) => {
                const answered = isFieldAnswered(q, answers[q.id]);
                const active = idx === step;
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => setStep(idx)}
                    className={`flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-medium cursor-pointer ${active ? "border-transparent surface-selected" : "border-[var(--border)] bg-[var(--panel)]/70 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                  >
                    {answered && <IconCheck size={12} />}
                    <span>{idx + 1}. {q.header || `问题 ${idx + 1}`}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {field.header && <span className="rounded-md bg-[var(--panel)] px-2 py-1 text-xs font-medium text-[var(--text-secondary)] border border-[var(--border)]">{field.header}</span>}
              {field.multiSelect && <span className="text-xs text-[var(--muted)]">可多选</span>}
              {field.required === false && <span className="text-xs text-[var(--muted)]">选填</span>}
            </div>
            <div className="whitespace-pre-wrap text-sm font-medium text-[var(--text)]">{field.question}</div>
            <FieldInput
              field={field}
              answer={answers[field.id]}
              otherOpen={Boolean(otherOpen[field.id])}
              expandedPreview={expandedPreview}
              revealed={Boolean(revealedSecrets[field.id])}
              singleText={singleText}
              onSubmit={submit}
              onNext={hasNext ? () => setStep(step + 1) : undefined}
              onPatch={(patch) => patchAnswer(field.id, patch)}
              onToggleOther={(open) => {
                setOtherOpen((prev) => ({ ...prev, [field.id]: open }));
                if (open && !field.multiSelect) setAnswers((prev) => ({ ...prev, [field.id]: { ...prev[field.id], selected: [] } }));
              }}
              onTogglePreview={(key) => setExpandedPreview((prev) => ({ ...prev, [key]: !prev[key] }))}
              onToggleSecret={() => setRevealedSecrets((prev) => ({ ...prev, [field.id]: !prev[field.id] }))}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {multi && step > 0 && (
                <button type="button" disabled={submitting} onClick={() => setStep(step - 1)} className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50">
                  上一题
                </button>
              )}
              {hasNext && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setStep(step + 1)}
                  className={primaryNext
                    ? "h-8 rounded-lg bg-[var(--brand)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] cursor-pointer disabled:opacity-50"
                    : "h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50"}
                >
                  下一题
                </button>
              )}
              {showSubmit && (
                <button
                  type="button"
                  disabled={submitting || !allRequiredAnswered}
                  onClick={submit}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] cursor-pointer disabled:opacity-50"
                >
                  提交回答
                </button>
              )}
              <button
                type="button"
                disabled={submitting}
                onClick={() => void decide(false, { answers: {}, status: "skipped" })}
                className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50"
              >
                跳过 / 取消
              </button>
            </div>
            <span className="font-mono text-2xs text-[var(--muted)]">
              {field.options?.length || field.kind === "boolean" ? "1-9 速选 · " : ""}
              {primaryNext ? "Enter 下一题" : hasNext ? `Enter 下一题 · ${MOD_KEY}Enter 提交` : singleText ? "Enter 提交" : `${MOD_KEY}Enter 提交`}
            </span>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(true, { answers: {}, status: "answered" })}
              className="h-8 rounded-lg bg-[var(--brand)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] cursor-pointer disabled:opacity-50"
            >
              确认
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide(false, { answers: {}, status: "skipped" })}
              className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
          </div>
          <span className="font-mono text-2xs text-[var(--muted)]">{MOD_KEY}Enter 确认</span>
        </div>
      )}

      {actionError && <div className="text-xs text-[var(--err)]">{actionError}</div>}
      </div>
    </div>
  );
}

function FieldInput({
  field,
  answer,
  otherOpen,
  expandedPreview,
  revealed,
  singleText,
  onSubmit,
  onNext,
  onPatch,
  onToggleOther,
  onTogglePreview,
  onToggleSecret,
}: {
  field: QuestionField;
  answer: QuestionFieldAnswer | undefined;
  otherOpen: boolean;
  expandedPreview: Record<string, boolean>;
  revealed: boolean;
  singleText: boolean;
  onSubmit: () => void;
  onNext?: () => void;
  onPatch: (patch: QuestionFieldAnswer) => void;
  onToggleOther: (open: boolean) => void;
  onTogglePreview: (key: string) => void;
  onToggleSecret: () => void;
}) {
  const selected = answer?.selected ?? [];
  const inputClass = "h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-ui focus:outline-none";

  const onInputEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      onSubmit();
    } else if (onNext) {
      e.preventDefault();
      onNext();
    } else if (singleText) {
      e.preventDefault();
      onSubmit();
    }
  };

  if (field.kind === "boolean") {
    const value = typeof answer?.value === "boolean" ? answer.value : undefined;
    return (
      <div className="flex gap-2">
        {[true, false].map((v, idx) => (
          <button
            key={String(v)}
            type="button"
            onClick={() => onPatch({ value: v })}
            className={`flex h-8 flex-1 items-center justify-center gap-2 rounded-lg border px-3 font-medium cursor-pointer transition-colors ${value === v ? "border-[var(--border-strong)] surface-selected" : "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}
          >
            <span className="rounded-md border border-[var(--border)] px-1 font-mono text-2xs tabular-nums text-[var(--muted)]">{idx + 1}</span>
            <span>{v ? "是" : "否"}</span>
          </button>
        ))}
      </div>
    );
  }

  if (field.kind === "number") {
    return (
      <input
        type="number"
        value={answer?.text ?? (typeof answer?.value === "number" ? String(answer.value) : "")}
        onChange={(e) => {
          const raw = e.target.value;
          const num = Number(raw);
          onPatch(raw.trim() && Number.isFinite(num) ? { text: raw, value: num } : { text: raw });
        }}
        onKeyDown={onInputEnter}
        className={inputClass}
      />
    );
  }

  if (field.kind === "text") {
    const textValue = answer?.text ?? "";
    if (field.secret) {
      return (
        <div className="flex items-center gap-2">
          <input
            type={revealed ? "text" : "password"}
            value={textValue}
            onChange={(e) => onPatch({ text: e.target.value, value: e.target.value })}
            onKeyDown={onInputEnter}
            className={inputClass}
          />
          <Tooltip content={revealed ? "隐藏内容" : "显示内容"}>
            <button
              type="button"
              aria-label={revealed ? "隐藏内容" : "显示内容"}
              onClick={onToggleSecret}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              {revealed ? <IconHide size={14} /> : <IconShow size={14} />}
            </button>
          </Tooltip>
        </div>
      );
    }
    return (
      <input
        type="text"
        value={textValue}
        onChange={(e) => onPatch({ text: e.target.value, value: e.target.value })}
        onKeyDown={onInputEnter}
        className={inputClass}
      />
    );
  }

  const options = field.options ?? [];
  const toggle = (label: string) => {
    if (field.multiSelect) {
      onPatch({ selected: selected.includes(label) ? selected.filter((item) => item !== label) : [...selected, label] });
    } else {
      onPatch({ selected: [label], otherText: undefined });
      onToggleOther(false);
    }
  };

  return (
    <div className="space-y-2">
      {options.map((opt, optIdx) => {
        const active = selected.includes(opt.label);
        const previewKey = `${field.id}:${opt.label}`;
        const previewOpen = Boolean(expandedPreview[previewKey]);
        return (
          <div key={opt.label}>
            <button
              type="button"
              onClick={() => toggle(opt.label)}
              className={`w-full rounded-lg border px-3 py-3 text-left transition-colors cursor-pointer ${active ? "border-[var(--border-strong)] surface-selected" : "border-[var(--border)] bg-[var(--panel)] hover:bg-[var(--hover)]"}`}
            >
              <span className="flex items-start gap-2">
                <span className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center border ${field.multiSelect ? "rounded-md" : "rounded-full"} ${active ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--on-solid)]" : "border-[var(--border-strong)]"}`}>
                  {active && <IconCheck size={12} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-[var(--text)]">{opt.label}</span>
                  {opt.description && <span className="mt-1 block text-xs text-[var(--muted)]">{opt.description}</span>}
                </span>
                {optIdx < 9 && (
                  <span className="mt-1 shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-1 font-mono text-2xs tabular-nums text-[var(--muted)]">{optIdx + 1}</span>
                )}
                {opt.preview && (
                  <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => { e.stopPropagation(); onTogglePreview(previewKey); }}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.stopPropagation(); onTogglePreview(previewKey); } }}
                    className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    {previewOpen ? <IconSectionClosed size={12} /> : <IconSectionOpen size={12} />}
                    <span>{previewOpen ? "收起预览" : "预览"}</span>
                  </span>
                )}
              </span>
            </button>
            {opt.preview && previewOpen && (
              <pre className="mt-2 max-h-48 overflow-auto rounded-md border border-[var(--border)] bg-[var(--sidebar)] p-2 font-mono text-xs whitespace-pre-wrap break-words">{opt.preview}</pre>
            )}
          </div>
        );
      })}
      {field.allowOther && (
        <div>
          <button
            type="button"
            onClick={() => onToggleOther(field.multiSelect ? !otherOpen : true)}
            className={`w-full rounded-lg border px-3 py-3 text-left transition-colors cursor-pointer ${otherOpen ? "border-[var(--border-strong)] surface-selected" : "border-[var(--border)] bg-[var(--panel)] hover:bg-[var(--hover)]"}`}
          >
            <span className="flex items-start gap-2">
              <span className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center border ${field.multiSelect ? "rounded-md" : "rounded-full"} ${otherOpen ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--on-solid)]" : "border-[var(--border-strong)]"}`}>
                {otherOpen && <IconCheck size={12} />}
              </span>
              <span className="font-medium text-[var(--text)]">其他（自定义回答）</span>
            </span>
          </button>
          {otherOpen && (
            <input
              type="text"
              autoFocus
              value={answer?.otherText ?? ""}
              onChange={(e) => onPatch({ otherText: e.target.value })}
              onKeyDown={onInputEnter}
              placeholder="输入自定义回答..."
              className="mt-2 h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-ui focus:outline-none"
            />
          )}
        </div>
      )}
    </div>
  );
}
