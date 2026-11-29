import { createEventStreamHost } from '@emdash/wire/live';
import { editorContract } from '../api/contract';

export const markdownAnnotationEvents = createEventStreamHost(
  editorContract.markdownAnnotationEvents
);
