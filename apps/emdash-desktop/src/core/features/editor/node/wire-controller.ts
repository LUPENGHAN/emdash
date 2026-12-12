import { createController, type Controller } from '@emdash/wire/rpc';
import type { ContractImpl } from '@emdash/wire/rpc';
import { editorContract } from '../api';
import type { EditorBufferService } from './editor-buffer-service';
import { createEditorLspImpl, type EditorLspControllerOptions } from './lsp-controller';
import { markdownAnnotationEvents } from './markdown-annotation-events';

export type CreateEditorWireControllerOptions = Readonly<{
  editorBuffer: EditorBufferService;
  annotationResults: Pick<
    ContractImpl<typeof editorContract>,
    'registerMarkdownAnnotationBatch' | 'readMarkdownAnnotationBatch'
  >;
}> &
  EditorLspControllerOptions;

export function createEditorWireController(options: CreateEditorWireControllerOptions): Controller {
  return createController(editorContract, {
    lsp: createEditorLspImpl(options, editorContract.lsp),
    ...options.annotationResults,
    markdownAnnotationEvents,
    saveBuffer: ({ uri, content, baseEtag, baseHash }) =>
      options.editorBuffer.saveBuffer(uri, content, baseEtag, baseHash ?? null),
    getBuffer: ({ uri }) => options.editorBuffer.getBuffer(uri),
    retryFailedClears: () => options.editorBuffer.retryFailedClears(),
    clearBuffer: ({ uri }) => options.editorBuffer.clearBuffer(uri),
    clearBuffers: ({ root }) => options.editorBuffer.clearBuffers(root),
    listBuffers: ({ root }) => options.editorBuffer.listBuffers(root),
  });
}
