import type {
  NormalizedQuestionAnswer,
  NormalizedQuestionDetail,
  QuestionField,
  QuestionFieldAnswer,
  QuestionOption,
} from "../types.js";

const VALID_SOURCES = new Set(["claude_ask", "claude_dialog", "codex_input", "elicitation", "pi_ask", "generic"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function isNormalizedQuestionDetail(value: unknown): value is NormalizedQuestionDetail {
  if (!isRecord(value)) return false;
  return typeof value.source === "string" && Array.isArray(value.questions);
}

function normalizeField(raw: unknown, index: number): QuestionField {
  const q = isRecord(raw) ? raw : {};
  const id = text(q.id) ?? `q-${index}`;
  const question = typeof q.question === "string" ? q.question : text(q.prompt) ?? text(q.message) ?? "";
  const options = normalizeOptions(q.options);
  const kind = isValidKind(q.kind) ? q.kind : options.length > 0 ? "choice" : "text";
  const field: QuestionField = { id, question, kind };
  const header = text(q.header);
  if (header) field.header = header;
  if (q.multiSelect !== undefined) field.multiSelect = Boolean(q.multiSelect);
  const allowOther = q.allowOther ?? q.isOther;
  if (allowOther !== undefined) field.allowOther = Boolean(allowOther);
  const secret = q.secret ?? q.isSecret;
  if (secret !== undefined) field.secret = Boolean(secret);
  if (q.required !== undefined) field.required = Boolean(q.required);
  if (typeof q.defaultValue === "string" || typeof q.defaultValue === "boolean" || typeof q.defaultValue === "number") field.defaultValue = q.defaultValue;
  if (options.length > 0) field.options = options;
  return field;
}

function isValidKind(value: unknown): value is QuestionField["kind"] {
  return value === "choice" || value === "text" || value === "boolean" || value === "number";
}

function normalizeOptions(value: unknown): QuestionOption[] {
  if (!Array.isArray(value)) return [];
  const options: QuestionOption[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) options.push({ label: item.trim() });
      continue;
    }
    if (!isRecord(item)) continue;
    const label = text(item.label) ?? text(item.const) ?? text(item.value) ?? text(item.title);
    if (!label) continue;
    const option: QuestionOption = { label };
    const description = text(item.description);
    if (description) option.description = description;
    const preview = text(item.preview);
    if (preview) option.preview = preview;
    options.push(option);
  }
  return options;
}

export function normalizeGenericQuestion(detail: unknown): NormalizedQuestionDetail {
  if (isNormalizedQuestionDetail(detail)) {
    const source = VALID_SOURCES.has(detail.source) ? detail.source : "generic";
    const copy: NormalizedQuestionDetail = { source, questions: detail.questions.map((q, i) => normalizeField(q, i)) };
    if (text(detail.title)) copy.title = text(detail.title);
    if (text(detail.description)) copy.description = text(detail.description);
    if (detail.mode === "questions" || detail.mode === "form" || detail.mode === "url") copy.mode = detail.mode;
    if (typeof detail.url === "string") copy.url = detail.url;
    return copy;
  }
  const obj = isRecord(detail) ? detail : {};
  if (Array.isArray(obj.questions) && obj.questions.some((item) => isRecord(item))) {
    const source = typeof obj.source === "string" && VALID_SOURCES.has(obj.source) ? obj.source as NormalizedQuestionDetail["source"] : "generic";
    const result: NormalizedQuestionDetail = { source, mode: "questions", questions: obj.questions.map((q, i) => normalizeField(q, i)) };
    if (text(obj.title)) result.title = text(obj.title);
    if (text(obj.description)) result.description = text(obj.description);
    return result;
  }
  if (obj.mode === "url" || obj.requestedSchema !== undefined) return normalizeElicitationToQuestion(obj);
  const prompt = text(obj.question) ?? text(obj.prompt) ?? text(obj.message) ?? text(obj.title);
  let fallback: string;
  try {
    fallback = isRecord(detail) && Object.keys(detail).length > 0 ? JSON.stringify(detail) : "请确认";
  } catch {
    fallback = "请确认";
  }
  const body = prompt ?? fallback;
  const source = typeof obj.source === "string" && VALID_SOURCES.has(obj.source) ? obj.source as NormalizedQuestionDetail["source"] : "generic";
  const result: NormalizedQuestionDetail = {
    source, mode: "questions",
    questions: [{ id: "q-0", question: body, kind: "text", required: true }],
  };
  if (text(obj.title)) result.title = text(obj.title);
  return result;
}

function mapQuestionArray(questions: unknown, defaults: { allowOther?: boolean; required?: boolean }): QuestionField[] {
  if (!Array.isArray(questions)) return [];
  return questions.filter(isRecord).map((q, index) => {
    const options = normalizeOptions(q.options);
    const field: QuestionField = {
      id: text(q.id) ?? (q.id !== undefined ? String(q.id) : `q-${index}`),
      question: typeof q.question === "string" ? q.question : String(q.question ?? ""),
      kind: options.length > 0 ? "choice" : "text",
    };
    const header = text(q.header);
    if (header) field.header = header;
    field.multiSelect = Boolean(q.multiSelect);
    field.allowOther = defaults.allowOther ?? Boolean(q.isOther ?? q.allowOther);
    if (q.isSecret !== undefined || q.secret !== undefined) field.secret = Boolean(q.isSecret ?? q.secret);
    field.required = defaults.required ?? true;
    if (options.length > 0) field.options = options;
    return field;
  });
}

export function normalizeClaudeAskUserQuestion(input: Record<string, unknown>): NormalizedQuestionDetail {
  const questions = mapQuestionArray(input.questions, { allowOther: true, required: true });
  return { source: "claude_ask", mode: "questions", questions };
}

export function normalizeCodexUserInput(params: Record<string, unknown>): NormalizedQuestionDetail {
  const questions = mapQuestionArray(params.questions, { required: true });
  return { source: "codex_input", mode: "questions", questions };
}

export function normalizePiAskUser(params: Record<string, unknown>): NormalizedQuestionDetail {
  const list = Array.isArray(params.questions) ? params.questions : typeof params.question === "string" ? [params] : [];
  const questions = list.filter(isRecord).map((q, index) => {
    const options = normalizeOptions(q.options);
    const field: QuestionField = {
      id: text(q.id) ?? `q-${index}`,
      question: typeof q.question === "string" ? q.question : String(q.question ?? ""),
      kind: options.length > 0 ? "choice" : "text",
    };
    const header = text(q.header);
    if (header) field.header = header;
    field.multiSelect = Boolean(q.multiSelect);
    field.allowOther = q.allowOther !== undefined ? Boolean(q.allowOther) : options.length > 0 ? params.allowOther !== false : false;
    if (q.secret !== undefined || q.isSecret !== undefined) field.secret = Boolean(q.secret ?? q.isSecret);
    field.required = true;
    if (options.length > 0) field.options = options;
    return field;
  });
  const result: NormalizedQuestionDetail = { source: "pi_ask", mode: "questions", questions };
  if (text(params.title)) result.title = text(params.title);
  return result;
}

export function normalizeElicitationToQuestion(params: unknown): NormalizedQuestionDetail {
  const obj = isRecord(params) ? params : {};
  const schema = isRecord(obj.requestedSchema) ? obj.requestedSchema : undefined;
  const title = text(obj.title) ?? text(obj.displayName) ?? text(obj.serverName) ?? (schema ? text(schema.title) : undefined);
  const description = text(obj.message) ?? text(obj.description) ?? (schema ? text(schema.description) : undefined);
  if (obj.mode === "url" || (typeof obj.url === "string" && !schema)) {
    const result: NormalizedQuestionDetail = { source: "elicitation", mode: "url", questions: [] };
    if (title) result.title = title;
    if (description) result.description = description;
    if (typeof obj.url === "string") result.url = obj.url;
    return result;
  }
  const questions: QuestionField[] = [];
  const properties = schema && isRecord(schema.properties) ? schema.properties : {};
  const requiredList = schema && Array.isArray(schema.required) ? schema.required : [];
  const requiredSet = new Set(requiredList.filter((item): item is string => typeof item === "string"));
  for (const [key, rawProp] of Object.entries(properties)) {
    const prop = isRecord(rawProp) ? rawProp : {};
    const field: QuestionField = {
      id: key,
      header: text(prop.title) ?? key,
      question: text(prop.description) ?? text(prop.title) ?? key,
      kind: "text",
      required: requiredSet.has(key),
    };
    if (prop.format === "password" || prop.writeOnly === true) field.secret = true;
    if (prop.type === "boolean") {
      field.kind = "boolean";
      if (typeof prop.default === "boolean") field.defaultValue = prop.default;
    } else if (prop.type === "number" || prop.type === "integer") {
      field.kind = "number";
      if (typeof prop.default === "number") field.defaultValue = prop.default;
    } else if (prop.type === "array") {
      field.kind = "choice";
      field.multiSelect = true;
      const items = isRecord(prop.items) ? prop.items : {};
      const options = enumOptions(items.anyOf) ?? enumArrayOptions(items.enum);
      if (options.length > 0) field.options = options;
    } else if (prop.type === "string" && (Array.isArray(prop.enum) || Array.isArray(prop.oneOf))) {
      field.kind = "choice";
      field.multiSelect = false;
      if (Array.isArray(prop.oneOf)) {
        field.options = enumOptions(prop.oneOf);
      } else {
        const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
        field.options = (prop.enum as unknown[]).filter((v) => v !== undefined && v !== null).map((v, i) => {
          const label = String(v);
          const name = names[i];
          return typeof name === "string" && name !== label ? { label, description: name } : { label };
        });
      }
    } else {
      if (typeof prop.default === "string") field.defaultValue = prop.default;
    }
    questions.push(field);
  }
  const result: NormalizedQuestionDetail = { source: "elicitation", mode: "form", questions };
  if (title) result.title = title;
  if (description) result.description = description;
  return result;
}

function enumOptions(anyOf: unknown): QuestionOption[] | undefined {
  if (!Array.isArray(anyOf)) return undefined;
  const options: QuestionOption[] = [];
  for (const item of anyOf) {
    if (!isRecord(item) || item.const === undefined) continue;
    const label = String(item.const);
    const titleText = text(item.title);
    const descText = text(item.description);
    const description = [titleText && titleText !== label ? titleText : undefined, descText].filter((part): part is string => Boolean(part)).join(" · ");
    options.push(description ? { label, description } : { label });
  }
  return options;
}

function enumArrayOptions(values: unknown): QuestionOption[] {
  if (!Array.isArray(values)) return [];
  return values.filter((v): v is string => typeof v === "string").map((v) => ({ label: v }));
}

function isNormalizedAnswer(value: unknown): value is NormalizedQuestionAnswer {
  return isRecord(value) && isRecord(value.answers);
}

export function normalizeQuestionDecisionAnswer(detail: NormalizedQuestionDetail, rawValue: unknown): NormalizedQuestionAnswer {
  if (isNormalizedAnswer(rawValue)) {
    const answers: Record<string, QuestionFieldAnswer> = {};
    for (const [key, value] of Object.entries(rawValue.answers)) {
      answers[key] = isRecord(value) ? value as QuestionFieldAnswer : {};
    }
    return { answers, ...(rawValue.status === "skipped" ? { status: "skipped" as const } : { status: "answered" as const }) };
  }
  if (typeof rawValue === "string") {
    const first = detail.questions[0];
    return { answers: first ? { [first.id]: { text: rawValue, value: rawValue } } : {}, status: "answered" };
  }
  if (isRecord(rawValue)) {
    const answers: Record<string, QuestionFieldAnswer> = {};
    for (const field of detail.questions) {
      if (!(field.id in rawValue)) continue;
      const value = rawValue[field.id];
      if (isRecord(value)) {
        answers[field.id] = value as QuestionFieldAnswer;
      } else if (typeof value === "string") {
        answers[field.id] = { text: value, value };
      } else if (typeof value === "number" || typeof value === "boolean" || Array.isArray(value)) {
        answers[field.id] = { value: value as string | number | boolean | string[] };
      }
    }
    return { answers, status: "answered" };
  }
  return { answers: {}, status: "answered" };
}

export function resolveSingleFieldValues(_field: QuestionField, answer: QuestionFieldAnswer | undefined): string[] {
  if (!answer) return [];
  const values: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !values.includes(trimmed)) values.push(trimmed);
  };
  if (Array.isArray(answer.selected)) for (const item of answer.selected) push(item);
  push(answer.otherText);
  push(answer.text);
  if (Array.isArray(answer.value)) {
    for (const item of answer.value) push(typeof item === "string" ? item : String(item));
  } else if (typeof answer.value === "boolean" || typeof answer.value === "number" || typeof answer.value === "string") {
    push(String(answer.value));
  }
  return values;
}

export function extractAnswerText(_field: QuestionField, answer: QuestionFieldAnswer | undefined): string {
  return resolveSingleFieldValues(_field, answer).join(", ");
}

export function decisionApproved(decision: unknown): boolean {
  return decision === true || decision === "allow" || (isRecord(decision) && Boolean(decision.approved));
}

export function decisionRawValue(decision: unknown): unknown {
  return isRecord(decision) && ("value" in decision || "approved" in decision) ? decision.value : decision;
}

export function decisionReason(decision: unknown): string | undefined {
  return isRecord(decision) && typeof decision.reason === "string" ? decision.reason : undefined;
}

export function buildClaudeAskUserQuestionResponse(
  detail: NormalizedQuestionDetail,
  originalInput: Record<string, unknown>,
  decision: unknown,
): { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string } {
  const normalized = normalizeQuestionDecisionAnswer(detail, decisionRawValue(decision));
  if (!decisionApproved(decision) || normalized.status === "skipped") {
    return { behavior: "deny", message: decisionReason(decision) ?? "User cancelled question" };
  }
  const answers: Record<string, string> = {};
  for (const field of detail.questions) {
    const value = extractAnswerText(field, normalized.answers[field.id]);
    if (value) answers[field.question] = value;
  }
  const raw = decisionRawValue(decision);
  const first = detail.questions[0];
  if (Object.keys(answers).length === 0 && typeof raw === "string" && raw.trim() && first) {
    answers[first.question] = raw;
  }
  return { behavior: "allow", updatedInput: { ...originalInput, answers } };
}

export function buildCodexUserInputResponse(detail: NormalizedQuestionDetail, decision: unknown): { answers: Record<string, { answers: string[] }> } {
  const normalized = normalizeQuestionDecisionAnswer(detail, decisionRawValue(decision));
  if (!decisionApproved(decision) || normalized.status === "skipped") return { answers: {} };
  const answers: Record<string, { answers: string[] }> = {};
  for (const field of detail.questions) {
    answers[field.id] = { answers: resolveSingleFieldValues(field, normalized.answers[field.id]) };
  }
  return { answers };
}

export function buildElicitationResponse(
  detail: NormalizedQuestionDetail,
  decision: unknown,
): { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> } {
  const normalized = normalizeQuestionDecisionAnswer(detail, decisionRawValue(decision));
  if (!decisionApproved(decision)) return { action: normalized.status === "skipped" ? "cancel" : "decline" };
  if (normalized.status === "skipped") return { action: "cancel" };
  if (detail.mode === "url") return { action: "accept" };
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of detail.questions) {
    const ans = normalized.answers[field.id];
    if (field.kind === "boolean") {
      if (typeof ans?.value === "boolean") content[field.id] = ans.value;
      else {
        const value = extractAnswerText(field, ans).toLowerCase();
        if (value === "true" || value === "是") content[field.id] = true;
        else if (value === "false" || value === "否") content[field.id] = false;
      }
    } else if (field.kind === "number") {
      const num = typeof ans?.value === "number" ? ans.value : Number(extractAnswerText(field, ans));
      if (Number.isFinite(num) && (ans?.value !== undefined || extractAnswerText(field, ans) !== "")) content[field.id] = num;
    } else if (field.kind === "choice" && field.multiSelect) {
      const values = resolveSingleFieldValues(field, ans);
      if (values.length > 0) content[field.id] = values;
    } else {
      const value = extractAnswerText(field, ans);
      if (value !== "") content[field.id] = value;
    }
  }
  return { action: "accept", content };
}

export function buildPiAskUserResult(
  detail: NormalizedQuestionDetail,
  decision: unknown,
): { status: "answered" | "cancelled"; answers?: Record<string, { question: string; values: string[]; text: string }>; reason?: string } {
  const normalized = normalizeQuestionDecisionAnswer(detail, decisionRawValue(decision));
  if (!decisionApproved(decision) || normalized.status === "skipped") {
    const reason = decisionReason(decision);
    return { status: "cancelled", ...(reason ? { reason } : {}) };
  }
  const answers: Record<string, { question: string; values: string[]; text: string }> = {};
  for (const field of detail.questions) {
    const ans = normalized.answers[field.id];
    answers[field.id] = { question: field.question, values: resolveSingleFieldValues(field, ans), text: extractAnswerText(field, ans) };
  }
  return { status: "answered", answers };
}

