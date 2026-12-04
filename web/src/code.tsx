import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import hljs from "highlight.js/lib/core";
import hlPython from "highlight.js/lib/languages/python";
import hlSql from "highlight.js/lib/languages/sql";
import hlYaml from "highlight.js/lib/languages/yaml";
import { useEffect, useMemo, useRef } from "react";
import { langOf } from "./api";

hljs.registerLanguage("sql", hlSql);
hljs.registerLanguage("python", hlPython);
hljs.registerLanguage("yaml", hlYaml);

// One palette for the editor and for static highlighting (diffs, previews).
const style = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword], color: "var(--syn-kw)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-str)" },
  { tag: [t.number, t.bool, t.null], color: "var(--syn-num)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syn-com)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.standard(t.name)], color: "var(--syn-fn)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--syn-prop)" },
  { tag: [t.typeName, t.className], color: "var(--syn-type)" },
]);

const theme = EditorView.theme({
  "&": { fontSize: "12.5px", backgroundColor: "var(--code-bg)" },
  ".cm-content": { fontFamily: "var(--mono)", padding: "8px 0" },
  ".cm-gutters": { backgroundColor: "var(--code-bg)", color: "var(--faint)", border: "none" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
  "&.cm-focused .cm-activeLine": { backgroundColor: "var(--hover)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { lineHeight: "1.6" },
});

function langExt(path: string) {
  const l = langOf(path);
  return l === "sql" ? [sql()] : l === "python" ? [python()] : l === "yaml" ? [yaml()] : [];
}

/** CodeMirror editor. Read-only unless onChange is given. Cmd/Ctrl+S calls onSave. */
export function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  maxHeight,
  minHeight,
}: {
  path: string;
  value: string;
  onChange?: (v: string) => void;
  onSave?: () => void;
  maxHeight?: string;
  minHeight?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const cbs = useRef({ onChange, onSave });
  cbs.current = { onChange, onSave };

  useEffect(() => {
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        ...langExt(path),
        syntaxHighlighting(style),
        theme,
        EditorView.theme({ ".cm-scroller": { maxHeight: maxHeight ?? "none", minHeight: minHeight ?? "0" } }),
        EditorState.readOnly.of(!onChange),
        EditorView.editable.of(!!onChange),
        keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (cbs.current.onSave?.(), true) }]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) cbs.current.onChange?.(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current! });
    return () => view.current?.destroy();
  }, [path, !!onChange]);

  // external value changes (e.g. discard, reload) replace the document
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={host} className="code-editor" />;
}

/** Static syntax highlighting of one line (for diffs). */
export function HighlightedLine({ text, lang }: { text: string; lang: string }) {
  const html = useMemo(() => (lang === "text" ? escape(text) : hljs.highlight(text, { language: lang, ignoreIllegals: true }).value), [text, lang]);
  return <span dangerouslySetInnerHTML={{ __html: html || " " }} />;
}

function escape(s: string) {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

/** A unified diff, lines highlighted. lines: unified diff body lines (from @@ on). */
export function Diff({ path, lines }: { path: string; lines: string[] }) {
  const lang = langOf(path);
  let oldNo = 0;
  let newNo = 0;
  return (
    <div className="diff-view">
      {lines.map((l, i) => {
        if (l.startsWith("@@")) {
          const m = /-(\d+)(?:,\d+)? \+(\d+)/.exec(l);
          oldNo = m ? +m[1] - 1 : 0;
          newNo = m ? +m[2] - 1 : 0;
          return (
            <div key={i} className="dl hunk">
              <span className="ln" />
              <span className="ln" />
              <span className="dt">{l}</span>
            </div>
          );
        }
        const kind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "ctx";
        if (kind !== "add") oldNo++;
        if (kind !== "del") newNo++;
        return (
          <div key={i} className={`dl ${kind}`}>
            <span className="ln">{kind !== "add" ? oldNo : ""}</span>
            <span className="ln">{kind !== "del" ? newNo : ""}</span>
            <span className="sign">{kind === "add" ? "+" : kind === "del" ? "−" : " "}</span>
            <span className="dt">
              <HighlightedLine text={l.slice(1)} lang={lang} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
