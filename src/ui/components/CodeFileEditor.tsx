import { useEffect, useRef } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import { loadEditorLanguage, normalizeEditorText } from "../editorLanguages";

const tomiaHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword], color: "var(--tok-kw)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--tok-fn)" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName], color: "var(--tok-type)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], color: "var(--tok-str)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.self], color: "var(--tok-num)" },
  { tag: [tags.propertyName, tags.attributeName, tags.labelName], color: "var(--tok-key)" },
  { tag: [tags.tagName, tags.heading], color: "var(--tok-tag)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--tok-com)", fontStyle: "italic" },
  { tag: [tags.operator, tags.compareOperator, tags.logicOperator, tags.arithmeticOperator], color: "var(--tok-op)" },
  { tag: [tags.variableName, tags.definition(tags.variableName)], color: "var(--tok-var)" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--link)", textDecoration: "underline" },
]);

const tomiaEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--bg)",
    color: "var(--text)",
    fontSize: "12px",
    fontFamily: "var(--font-mono)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "20px",
  },
  ".cm-content": {
    padding: "8px 0 32px",
    caretColor: "var(--text)",
  },
  ".cm-line": {
    padding: "0 12px 0 8px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--sidebar)",
    color: "var(--muted)",
    borderRight: "1px solid var(--border)",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "40px",
    padding: "0 8px 0 6px",
    fontSize: "11px",
    cursor: "pointer",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-lineNumbers .cm-gutterElement:hover": {
    backgroundColor: "var(--hover)",
    color: "var(--text)",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 4px 0 2px",
    color: "var(--muted)",
    cursor: "pointer",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--brand-soft)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--brand-soft)",
    color: "var(--text)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--select-bg)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--text)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--brand-soft)",
    outline: "1px solid var(--border-strong)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--warn-soft)",
    outline: "1px solid var(--warn)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--link-soft)",
    outline: "1px solid var(--link)",
  },
  ".cm-panels": {
    backgroundColor: "var(--sidebar)",
    color: "var(--text)",
    borderColor: "var(--border)",
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--border)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border)",
  },
  ".cm-search": {
    padding: "6px 10px",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  ".cm-textfield": {
    backgroundColor: "var(--panel-alt)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    padding: "2px 8px",
    fontSize: "12px",
    outline: "none",
  },
  ".cm-textfield:focus": {
    borderColor: "var(--border-strong)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--panel-alt)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    padding: "2px 8px",
    fontSize: "11px",
    cursor: "pointer",
  },
  ".cm-button:hover": {
    backgroundColor: "var(--hover)",
  },
  ".cm-panel.cm-search label": {
    fontSize: "11px",
    color: "var(--muted)",
    display: "inline-flex",
    alignItems: "center",
    gap: "3px",
  },
  ".cm-panel.cm-search [name=close]": {
    color: "var(--muted)",
    cursor: "pointer",
  },
});

export interface CodeFileEditorProps {
  path: string;
  value: string;
  readOnly: boolean;
  wordWrap: boolean;
  targetLine?: number;
  onChange: (value: string) => void;
  onSave: () => void;
  onQuoteLine: (line: number, text: string) => void;
}

export function CodeFileEditor({
  path,
  value,
  readOnly,
  wordWrap,
  targetLine,
  onChange,
  onSave,
  onQuoteLine,
}: CodeFileEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastDocRef = useRef<string>(normalizeEditorText(value));
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onQuoteRef = useRef(onQuoteLine);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onQuoteRef.current = onQuoteLine;

  const langCompartment = useRef(new Compartment()).current;
  const editableCompartment = useRef(new Compartment()).current;
  const wrapCompartment = useRef(new Compartment()).current;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initialDoc = normalizeEditorText(value);
    lastDocRef.current = initialDoc;

    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        lineNumbers({
          domEventHandlers: {
            mousedown(view, line, event) {
              if ((event as MouseEvent).button !== 0) return false;
              const docLine = view.state.doc.lineAt(line.from);
              onQuoteRef.current(docLine.number, docLine.text);
              return true;
            },
          },
        }),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        foldGutter(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        history(),
        search({ top: true }),
        highlightSelectionMatches(),
        syntaxHighlighting(tomiaHighlightStyle, { fallback: true }),
        tomiaEditorTheme,
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
          ...defaultKeymap,
        ]),
        langCompartment.of([]),
        editableCompartment.of([EditorView.editable.of(!readOnly), EditorState.readOnly.of(readOnly)]),
        wrapCompartment.of(wordWrap ? EditorView.lineWrapping : []),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const next = update.state.doc.toString();
          lastDocRef.current = next;
          onChangeRef.current(next);
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [path, langCompartment, editableCompartment, wrapCompartment]);

  useEffect(() => {
    let cancelled = false;
    void loadEditorLanguage(path).then((ext) => {
      if (cancelled || !viewRef.current) return;
      viewRef.current.dispatch({ effects: langCompartment.reconfigure(ext ?? []) });
    }).catch(() => {
      if (cancelled || !viewRef.current) return;
      viewRef.current.dispatch({ effects: langCompartment.reconfigure([]) });
    });
    return () => { cancelled = true; };
  }, [path, langCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.reconfigure([EditorView.editable.of(!readOnly), EditorState.readOnly.of(readOnly)]),
    });
  }, [readOnly, editableCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap, wrapCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const normalized = normalizeEditorText(value);
    if (normalized === lastDocRef.current) return;
    lastDocRef.current = normalized;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: normalized },
    });
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !targetLine || targetLine < 1 || targetLine > view.state.doc.lines) return;
    const line = view.state.doc.line(targetLine);
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
  }, [targetLine, path]);

  return <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" data-testid="code-file-editor" />;
}
