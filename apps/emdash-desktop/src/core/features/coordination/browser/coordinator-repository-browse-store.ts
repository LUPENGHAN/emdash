import type { GitBranchRef } from '@emdash/core/runtimes/git/api';
import { observable } from 'mobx';

function selectionKey(coordinatorId: string, projectId: string): string {
  return `${coordinatorId}\0${projectId}`;
}

class CoordinatorRepositoryBrowseStore {
  private readonly selections = observable.map<string, GitBranchRef>();

  get(coordinatorId: string, projectId: string): GitBranchRef | undefined {
    return this.selections.get(selectionKey(coordinatorId, projectId));
  }

  set(coordinatorId: string, projectId: string, branch: GitBranchRef): void {
    this.selections.set(selectionKey(coordinatorId, projectId), branch);
  }

  clear(coordinatorId: string, projectId: string): void {
    this.selections.delete(selectionKey(coordinatorId, projectId));
  }
}

const store = new CoordinatorRepositoryBrowseStore();

export function getCoordinatorRepositoryBrowseStore(): CoordinatorRepositoryBrowseStore {
  return store;
}
