import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Annotation, Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import type { SkillFile } from "../../src/skill";

const colors = HighlightStyle.define([
  { tag: [tags.heading, tags.strong], fontWeight: "650" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.monospace, fontFamily: "var(--font-mono)", color: "#8b3b58" },
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "#8142af" },
  { tag: [tags.atom, tags.number, tags.bool, tags.null, tags.constant(tags.name)], color: "#98490a" },
  { tag: [tags.string, tags.regexp, tags.inserted], color: "#17624d" },
  { tag: [tags.propertyName, tags.attributeName, tags.labelName], color: "#185b99" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.typeName, tags.tagName], color: "#3257ba" },
  { tag: [tags.comment, tags.meta, tags.processingInstruction], color: "#737377" },
  { tag: [tags.link, tags.url], color: "#2563cf", textDecoration: "underline" },
  { tag: [tags.invalid, tags.deleted], color: "#b91c1c" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--color-ink)", fontSize: "13px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.65", overflow: "auto", overscrollBehavior: "contain" },
  ".cm-content": { padding: "12px 0 28px", caretColor: "var(--color-ink)" },
  ".cm-line": { padding: "0 16px" },
  ".cm-gutters": { backgroundColor: "var(--color-surface)", color: "var(--color-ink-3)", borderRight: "1px solid var(--color-line)" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "36px", padding: "0 9px" },
  "&.prose-file .cm-scroller": { fontFamily: "var(--font-sans)", fontSize: "14px" },
});

const syntax = new Compartment();
const access = new Compartment();
const external = Annotation.define<boolean>();
const permissions = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

async function loadLanguage(language: LanguageDescription) {
  const support = await language.load();
  if (language.name !== "Markdown") return support;
  const { yamlFrontmatter } = await import("@codemirror/lang-yaml");
  return yamlFrontmatter({ content: support });
}

type Props = {
  file: SkillFile;
  onLanguage?: (name: string) => void;
} & (
  | { files: SkillFile[]; readOnly: boolean; onChange: (text: string) => void }
  | { files?: never; readOnly: true; onChange?: never }
);

export default function SkillFileEditor({ file, files, readOnly, onChange, onLanguage }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const sessions = useRef(new Map<string, { state: EditorState; scroll: ReturnType<EditorView["scrollSnapshot"]> }>());
  const { path, text } = file;
  const change = useEffectEvent((value: string) => onChange?.(text.includes("\r\n") ? value.replaceAll("\n", "\r\n") : value));

  useLayoutEffect(() => {
    const language = LanguageDescription.matchFilename(languages, path.split("/").at(-1)!);
    const prose = !language || language.name === "Markdown";
    const cached = sessions.current.get(path);
    const state = cached?.state ?? EditorState.create({
      doc: text,
      extensions: [
        theme,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        prose ? [EditorView.lineWrapping, EditorView.editorAttributes.of({ class: "prose-file" })] : [lineNumbers(), bracketMatching()],
        EditorView.contentAttributes.of({ "aria-label": path, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
        syntaxHighlighting(colors),
        syntax.of([]),
        access.of(permissions(readOnly)),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.some(t => t.annotation(external))) {
            change(update.state.doc.toString());
          }
        }),
      ],
    });
    const view = new EditorView({ parent: container.current!, state, scrollTo: cached?.scroll });
    editor.current = view;
    onLanguage?.(language?.name ?? "Plain text");
    if (language) {
      loadLanguage(language).then(support => {
        if (editor.current === view) view.dispatch({ effects: syntax.reconfigure(support) });
      }).catch(() => {
        if (editor.current === view) onLanguage?.("Plain text");
      });
    }
    return () => {
      sessions.current.set(path, { state: view.state, scroll: view.scrollSnapshot() });
      editor.current = null;
      view.destroy();
    };
  }, [path]);

  useLayoutEffect(() => {
    const view = editor.current!;
    if (view.state.readOnly !== readOnly) view.dispatch({ effects: access.reconfigure(permissions(readOnly)) });
    const source = text.replace(/\r\n?/g, "\n");
    if (view.state.doc.toString() !== source) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source }, annotations: [external.of(true), Transaction.addToHistory.of(false)] });
    }
  }, [path, text, readOnly]);

  useLayoutEffect(() => {
    if (!files) return;
    for (const name of sessions.current.keys()) if (!files.some(f => f.path === name)) sessions.current.delete(name);
  }, [files]);

  return <div ref={container} className="min-h-0 min-w-0 flex-1 overflow-hidden max-sm:[&_.cm-scroller]:text-16! max-sm:[&_.cm-line]:px-2.5!" />;
}
