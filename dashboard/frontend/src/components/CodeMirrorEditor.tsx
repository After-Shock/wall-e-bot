import { useEffect, useRef, useCallback, forwardRef, useImperativeHandle } from 'react';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { history, defaultKeymap, historyKeymap } from '@codemirror/commands';
import { oneDark } from '@codemirror/theme-one-dark';

// Split out so CodeMirror (~85 KB compressed) loads only when a command editor opens.
export interface CMHandle { insertAtCursor: (text: string) => void; }

const cmTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: '#dcddde', fontSize: '13px',
         fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace', minHeight: '8rem' },
  '.cm-content': { padding: '8px', caretColor: '#ffffff' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground': { backgroundColor: '#5865f2 !important' },
  '&.cm-focused .cm-selectionBackground': { backgroundColor: '#5865f2 !important' },
  '.cm-cursor': { borderLeftColor: '#ffffff' },
});

const CodeMirrorEditor = forwardRef<CMHandle, { value: string; onChange: (v: string) => void }>(
  function CodeMirrorEditor({ value, onChange }, ref) {
    const containerRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const onChangeCb = useCallback((v: string) => onChange(v), [onChange]);

    useImperativeHandle(ref, () => ({
      insertAtCursor: (text: string) => {
        const view = viewRef.current;
        if (!view) return;
        const { from } = view.state.selection.main;
        view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
      },
    }));

    useEffect(() => {
      if (!containerRef.current) return;
      const view = new EditorView({
        state: EditorState.create({
          doc: value,
          extensions: [
            history(), keymap.of([...defaultKeymap, ...historyKeymap]),
            EditorView.lineWrapping, oneDark, cmTheme,
            EditorView.updateListener.of(u => { if (u.docChanged) onChangeCb(u.state.doc.toString()); }),
          ],
        }),
        parent: containerRef.current,
      });
      viewRef.current = view;
      return () => { view.destroy(); viewRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (current !== value) {
        view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
      }
    }, [value]);

    return <div ref={containerRef} className="input w-full min-h-32" style={{ padding: 0 }} />;
  },
);

export default CodeMirrorEditor;
