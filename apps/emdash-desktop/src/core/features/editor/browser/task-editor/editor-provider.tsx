import { autorun, reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import type * as monacoNS from 'monaco-editor';
import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react';
import { encodeFacetUri } from '@core/features/editor/api/browser/facet-binder/facet-uri';
import { useIsActiveTask } from '@core/features/tasks/api/browser/hooks/use-is-active-task';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useTaskComposition } from '@core/features/workbench/api/browser/task-composition-context';
import { editorScope } from '@core/features/workbench/contributions/scopes';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { useTheme } from '@core/primitives/theme/browser';
import { disabled, enabled, hidden, type ViewScopeImpl } from '@core/primitives/view-scopes/api';
import { useViewScope, ViewScopeInstanceProvider } from '@core/primitives/view-scopes/react';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { getLanguageServices } from '../lsp/language-services';
import { installMonacoFacetBinder } from '../monaco/install-monaco-facet-binder';
import { monacoBootstrap } from '../monaco/monaco-bootstrap';
import { addMonacoKeyboardShortcuts, configureMonacoEditor } from '../monaco/monaco-config';
import { registerActiveCodeEditor } from '../renderers/activeCodeEditor';
import { DEFAULT_EDITOR_OPTIONS } from '../renderers/utils';
import { activeFileResource as getActiveFileResource } from './pane-selectors';

const BUFFER = { kind: 'buffer' } as const;

export type SourceSelectionSnapshot = Readonly<{
  start: number;
  end: number;
  content: string;
  /** Viewport-space rectangle at the selection end, for anchoring UI. */
  rect: DOMRect;
}>;

export type SourceAnnotationMark = Readonly<{
  id: string;
  start: number;
  end: number;
  status: string;
  label: string;
}>;

interface EditorContextValue {
  /**
   * Ref callback that appends the pane's stable Monaco editor container to the
   * given DOM element. Called by MonacoFileRenderer to position the editor host.
   */
  setEditorHost: (el: HTMLElement | null) => void;
  /** Re-measures Monaco after its host becomes visible again. */
  layoutEditor: () => void;
  /** Inserts text at the current selection in this pane's Monaco editor. */
  insertText: (text: string, position?: EditorInsertPosition | null) => boolean;
  getPositionAtClientPoint: (clientX: number, clientY: number) => EditorInsertPosition | null;
  getSelectionOffsets: () => { start: number; end: number; content: string } | null;
  getSelectionSnapshot: () => SourceSelectionSnapshot | null;
  onSelectionChange: (listener: (selection: SourceSelectionSnapshot | null) => void) => () => void;
  reportSelection: (selection: SourceSelectionSnapshot | null) => void;
  setAnnotationMarks: (marks: readonly SourceAnnotationMark[]) => void;
  onAnnotationActivate: (listener: (id: string, rect: DOMRect) => void) => () => void;
  saveCurrentFile: () => void;
  replaceOffsets: (
    text: string,
    start: number,
    end: number,
    expected: string,
    path: string
  ) => boolean;
}

export type EditorInsertPosition = Readonly<{ lineNumber: number; column: number }>;

const EditorContext = createContext<EditorContextValue | null>(null);

export function useEditorContext(): EditorContextValue {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error('useEditorContext must be used within EditorProvider');
  return ctx;
}

export const EditorProvider = observer(function EditorProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { projectId, taskId, navigationTaskId } = useTaskViewContext();
  const taskView = useTaskComposition();
  const { editorView, paneLayout } = taskView;
  const { paneId, pane: paneTabManager } = usePaneContext();
  const { effectiveTheme } = useTheme();
  const isActive = useIsActiveTask(navigationTaskId ?? taskId);
  const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(projectId);
  const editorScopeImplementation = {
    'editor.save': () => ({
      availability: () => {
        if (liveActionDisabledReason) return disabled(liveActionDisabledReason);
        const resource = getActiveFileResource(paneTabManager);
        if (!resource) return hidden;
        return resource.readOnly ? disabled('File is read-only') : enabled;
      },
      execute: () => {
        const resource = getActiveFileResource(paneTabManager);
        if (resource && !resource.readOnly) void editorView.saveFile(resource.path);
      },
    }),
    'editor.saveAll': () => ({
      availability: () => (liveActionDisabledReason ? disabled(liveActionDisabledReason) : enabled),
      execute: () => {
        void editorView.saveAllFiles();
      },
    }),
  } satisfies ViewScopeImpl<typeof editorScope>;
  const { instance: editorScopeInstance } = useViewScope(
    editorScope({ paneId }),
    editorScopeImplementation
  );

  // Conflict dialog — shown when editorView.pendingConflictPath is set.
  const openConflictModal = useOpenModal('conflictDialog');

  // The directly-created Monaco editor for this pane.
  const editorRef = useRef<monacoNS.editor.IStandaloneCodeEditor | null>(null);
  // The container <div> appended to the pane's host element.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const focusPendingRef = useRef(false);

  // Stable host element provided by PaneContent via setEditorHost.
  const hostRef = useRef<HTMLElement | null>(null);

  // Tracks the previously-attached buffer facet URI so the binder can save
  // view state before switching models.
  const prevBufUriRef = useRef<string | undefined>(undefined);

  // Subscribers that show selection-anchored UI (the annotation trigger).
  const selectionListenersRef = useRef(
    new Set<(selection: SourceSelectionSnapshot | null) => void>()
  );
  const annotationMarksRef = useRef<readonly SourceAnnotationMark[]>([]);
  const annotationDecorationRef = useRef<monacoNS.editor.IEditorDecorationsCollection | null>(null);
  const annotationListenersRef = useRef(new Set<(id: string, rect: DOMRect) => void>());

  const applyAnnotationMarks = useCallback(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const decorations = annotationMarksRef.current.map((mark) => {
      const from = model.getPositionAt(mark.start);
      const to = model.getPositionAt(Math.max(mark.start + 1, mark.end));
      return {
        range: {
          startLineNumber: from.lineNumber,
          startColumn: from.column,
          endLineNumber: to.lineNumber,
          endColumn: to.column,
        },
        options: {
          inlineClassName: `md-annotation-inline md-annotation-${mark.status}`,
          glyphMarginClassName: `md-annotation-glyph md-annotation-${mark.status}`,
          hoverMessage: { value: mark.label },
        },
      };
    });
    if (!annotationDecorationRef.current) {
      annotationDecorationRef.current = editor.createDecorationsCollection(decorations);
    } else {
      annotationDecorationRef.current.set(decorations);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Theme sync — update editor theme when app theme changes.
  // When this pane's editor is created it will inherit the current theme.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    monacoBootstrap.setTheme(effectiveTheme);
  }, [effectiveTheme]);

  // ---------------------------------------------------------------------------
  // Editor creation — fires once on mount. Creates a Monaco editor directly
  // using the globally-loaded Monaco instance. Monaco is guaranteed to be loaded
  // before any pane renders (bootstrap awaits init in main.tsx).
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const m = monacoBootstrap.getMonaco();
    if (!m) return;
    const binder = installMonacoFacetBinder();

    const container = document.createElement('div');
    container.style.width = '100%';
    container.style.height = '100%';
    containerRef.current = container;

    const editor = m.editor.create(container, { ...DEFAULT_EDITOR_OPTIONS, glyphMargin: true });
    editorRef.current = editor;

    configureMonacoEditor(editor);

    const cleanupActive = registerActiveCodeEditor(editor);
    const cleanupLanguage = getLanguageServices()?.bindEditor(editor, { projectId, taskId });

    addMonacoKeyboardShortcuts(editor, m, {
      onSave: () => {
        const resource = getActiveFileResource(paneTabManager);
        if (resource && !resource.readOnly) void editorView.saveFile(resource.path);
      },
      onSaveAll: () => {
        void editorView.saveAllFiles();
      },
    });

    const focusDisposable = editor.onDidFocusEditorWidget(() => {
      taskView.setFocusedRegion('main');
      paneLayout.setActiveGroup(paneId);
    });

    const annotationClick = editor.onMouseDown((event) => {
      if (event.target.type !== m.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
      const line = event.target.position?.lineNumber;
      const model = editor.getModel();
      if (!line || !model) return;
      const mark = annotationMarksRef.current
        .filter((entry) => model.getPositionAt(entry.start).lineNumber === line)
        .at(-1);
      if (!mark) return;
      const visible = editor.getScrolledVisiblePosition({ lineNumber: line, column: 1 });
      const dom = editor.getDomNode()?.getBoundingClientRect();
      if (!visible || !dom) return;
      const rect = new DOMRect(dom.left + visible.left, dom.top + visible.top, 0, visible.height);
      for (const listener of annotationListenersRef.current) listener(mark.id, rect);
    });

    if (hostRef.current) {
      hostRef.current.appendChild(container);
      editor.layout();
    }

    return () => {
      focusDisposable.dispose();
      annotationClick.dispose();
      annotationDecorationRef.current = null;
      cleanupActive();
      cleanupLanguage?.();
      // Save the active file's view state before disposal. Must run here, not in
      // the attachment autorun's cleanup — that fires after the editor is disposed.
      binder.detach(editor, prevBufUriRef.current);
      editor.dispose();
      container.remove();
      editorRef.current = null;
      containerRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    const editor = editorRef.current;
    if (!editorScopeInstance || !container || !editor) return;
    editorScopeInstance.attachRef(container);
    editorScopeInstance.setFocusDelegate(() => editor.focus());
    return () => {
      editorScopeInstance.setFocusDelegate(undefined);
      editorScopeInstance.attachRef(null);
    };
  }, [editorScopeInstance]);

  // ---------------------------------------------------------------------------
  // Model attachment — autorun that re-evaluates whenever the pane-local active
  // file or its OpenFileStore buffer handle changes.
  // ---------------------------------------------------------------------------
  useEffect(
    () =>
      autorun(() => {
        const editor = editorRef.current;
        if (!editor) return;
        // A model switch invalidates any selection-anchored UI from the old file.
        for (const listener of selectionListenersRef.current) listener(null);
        const binder = installMonacoFacetBinder();

        const resource = getActiveFileResource(paneTabManager); // reactive
        // Snapshot tabs acquire only their commit facet. Observe the same handle
        // we attach so its arrival also wakes a pane opened before content loaded.
        const facet = resource?.snapshot ? ({ kind: 'git', ref: resource.snapshot.ref } as const) : BUFFER;
        const handle = resource?.entry?.handleFor(facet);
        const newBufUri = resource?.ref && handle ? encodeFacetUri(resource.ref, facet) : null;

        if (!newBufUri) {
          // detach saves the file's view state, so the scroll position survives
          // switching to a non-file tab (conversation, diff, …).
          binder.detach(editor, prevBufUriRef.current);
          prevBufUriRef.current = undefined;
          return;
        }

        binder.attach(editor, newBufUri, prevBufUriRef.current);
        prevBufUriRef.current = newBufUri;
        annotationDecorationRef.current?.clear();
        annotationDecorationRef.current = null;
        applyAnnotationMarks();

        const selectionRequest = resource?.selectionRequest;
        if (selectionRequest) {
          const { lineNumber, startColumn, endColumn, endLineNumber } = selectionRequest.selection;
          const selection = {
            startLineNumber: lineNumber,
            startColumn,
            endLineNumber: endLineNumber ?? lineNumber,
            endColumn,
          };
          editor.setSelection(selection);
          editor.revealRangeInCenter(selection);
          editor.focus();
          resource?.consumeSelectionRequest(selectionRequest.id);
        }

        // Satisfy any focus request that arrived while the model was still loading.
        if (focusPendingRef.current) {
          focusPendingRef.current = false;
          editor.focus();
        }
      }),
    // oxlint-disable-next-line react/exhaustive-deps
    []
  );

  // ---------------------------------------------------------------------------
  // Restore — re-apply crash-recovery buffer content for persisted open tabs.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!taskId) return;
    void editorView.restoreBuffers();
    // oxlint-disable-next-line react/exhaustive-deps
  }, [taskId]);

  // ---------------------------------------------------------------------------
  // Conflict dialog — reaction on pendingConflictPath shows the modal.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    // Opening the modal writes observables; inside a tracking autorun that re-ran the
    // autorun until MobX gave up, stacking ~100 copies of the dialog. The effect side
    // of a reaction is untracked, and `shown` keeps one dialog per conflict.
    let shown: string | null = null;
    return reaction(
      () => {
        const filePath = editorView.pendingConflictPath;
        return filePath && editorView.openFilePaths.includes(filePath) ? filePath : null;
      },
      (filePath) => {
        if (!filePath || filePath === shown) return;
        shown = filePath;
        void (async () => {
          const outcome = await openConflictModal({ filePath });
          shown = null;
          if (outcome.success) {
            void editorView.resolveConflict(outcome.data);
          }
        })();
      },
      { fireImmediately: true }
    );
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------
  // Focus restore — when this task becomes active and focusedRegion is 'main',
  // focus Monaco if a model is loaded; otherwise queue the intent.
  // ---------------------------------------------------------------------------
  const focusedRegion = taskView.focusedRegion;
  useEffect(() => {
    if (!isActive || focusedRegion !== 'main') return;
    // Only the focused pane should attempt to focus.
    if (paneLayout.activePaneId !== paneId) return;
    const editor = editorRef.current;
    if (editor?.getModel()) {
      editor.focus();
    } else {
      focusPendingRef.current = true;
    }
  }, [isActive, focusedRegion, paneId, paneLayout.activePaneId]);

  // ---------------------------------------------------------------------------
  // setEditorHost — called by PaneContent to give the editor a stable DOM node.
  // ---------------------------------------------------------------------------
  const setEditorHost = useCallback((el: HTMLElement | null) => {
    hostRef.current = el;
    const container = containerRef.current;
    const editor = editorRef.current;
    if (el && container && editor) {
      el.appendChild(container);
      editor.layout();
    }
  }, []);

  const layoutEditor = useCallback(() => {
    editorRef.current?.layout();
  }, []);

  const insertText = useCallback(
    (text: string, position?: EditorInsertPosition | null): boolean => {
      const editor = editorRef.current;
      const selection = position
        ? {
            startLineNumber: position.lineNumber,
            startColumn: position.column,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          }
        : editor?.getSelection();
      if (!editor || !selection || !editor.getModel()) return false;
      editor.pushUndoStop();
      const applied = editor.executeEdits('markdown-image-import', [
        { range: selection, text, forceMoveMarkers: true },
      ]);
      editor.pushUndoStop();
      editor.focus();
      return applied;
    },
    []
  );

  const getPositionAtClientPoint = useCallback(
    (clientX: number, clientY: number): EditorInsertPosition | null => {
      const position = editorRef.current?.getTargetAtClientPoint(clientX, clientY)?.position;
      return position ? { lineNumber: position.lineNumber, column: position.column } : null;
    },
    []
  );
  const getSelectionOffsets = useCallback(() => {
    const model = editorRef.current?.getModel();
    const selection = editorRef.current?.getSelection();
    if (!model || !selection || selection.isEmpty()) return null;
    return {
      start: model.getOffsetAt(selection.getStartPosition()),
      end: model.getOffsetAt(selection.getEndPosition()),
      content: model.getValue(),
    };
  }, []);

  const getSelectionSnapshot = useCallback((): SourceSelectionSnapshot | null => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    const selection = editor?.getSelection();
    if (!editor || !model || !selection || selection.isEmpty()) return null;
    const end = selection.getEndPosition();
    const visible = editor.getScrolledVisiblePosition(end);
    const dom = editor.getDomNode()?.getBoundingClientRect();
    if (!visible || !dom) return null;
    return {
      start: model.getOffsetAt(selection.getStartPosition()),
      end: model.getOffsetAt(end),
      content: model.getValue(),
      rect: new DOMRect(dom.left + visible.left, dom.top + visible.top, 0, visible.height),
    };
  }, []);

  const onSelectionChange = useCallback(
    (listener: (selection: SourceSelectionSnapshot | null) => void) => {
      selectionListenersRef.current.add(listener);
      return () => {
        selectionListenersRef.current.delete(listener);
      };
    },
    []
  );

  const reportSelection = useCallback((selection: SourceSelectionSnapshot | null) => {
    for (const listener of selectionListenersRef.current) listener(selection);
  }, []);

  const setAnnotationMarks = useCallback(
    (marks: readonly SourceAnnotationMark[]) => {
      annotationMarksRef.current = marks;
      applyAnnotationMarks();
    },
    [applyAnnotationMarks]
  );

  const onAnnotationActivate = useCallback((listener: (id: string, rect: DOMRect) => void) => {
    annotationListenersRef.current.add(listener);
    return () => {
      annotationListenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    let timer: number | undefined;
    const emit = () => {
      const snapshot = getSelectionSnapshot();
      for (const listener of selectionListenersRef.current) listener(snapshot);
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(emit, 120);
    };
    const selectionChange = editor.onDidChangeCursorSelection(schedule);
    const scroll = editor.onDidScrollChange(() => {
      window.clearTimeout(timer);
      for (const listener of selectionListenersRef.current) listener(null);
    });
    return () => {
      window.clearTimeout(timer);
      selectionChange.dispose();
      scroll.dispose();
    };
  }, [getSelectionSnapshot]);

  const saveCurrentFile = useCallback(() => {
    const resource = getActiveFileResource(paneTabManager);
    if (resource && !resource.readOnly) void editorView.saveFile(resource.path);
  }, [editorView, paneTabManager]);

  const replaceOffsets = useCallback(
    (text: string, start: number, end: number, expected: string, path: string) => {
      const editor = editorRef.current;
      const model = editor?.getModel();
      const resource = getActiveFileResource(paneTabManager);
      if (
        !editor ||
        !model ||
        !resource ||
        resource.path !== path ||
        resource.readOnly ||
        model.getValue() !== expected
      )
        return false;
      const from = model.getPositionAt(start);
      const to = model.getPositionAt(end);
      editor.pushUndoStop();
      const applied = editor.executeEdits('markdown-annotation', [
        {
          range: {
            startLineNumber: from.lineNumber,
            startColumn: from.column,
            endLineNumber: to.lineNumber,
            endColumn: to.column,
          },
          text,
        },
      ]);
      editor.pushUndoStop();
      return applied;
    },
    [paneTabManager]
  );

  return (
    <ViewScopeInstanceProvider instance={editorScopeInstance}>
      <EditorContext.Provider
        value={{
          setEditorHost,
          layoutEditor,
          insertText,
          getPositionAtClientPoint,
          getSelectionOffsets,
          getSelectionSnapshot,
          onSelectionChange,
          reportSelection,
          setAnnotationMarks,
          onAnnotationActivate,
          saveCurrentFile,
          replaceOffsets,
        }}
      >
        {children}
      </EditorContext.Provider>
    </ViewScopeInstanceProvider>
  );
});
