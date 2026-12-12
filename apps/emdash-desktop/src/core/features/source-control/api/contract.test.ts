import { gitContract } from '@emdash/core/runtimes/git/api';
import { describe, expect, it } from 'vitest';
import { sourceControlContract } from './contract';

describe('sourceControlContract', () => {
  it('keeps the repository and checkout surfaces aligned with the Git runtime', () => {
    // The deprecated review job stays on the Host contract for older clients.
    expect(Object.keys(sourceControlContract.repository)).toEqual(
      Object.keys(gitContract.repository).filter((key) => key !== 'fetchPrForReview')
    );
    // File content belongs to the files domain. Baseline synchronization is invoked
    // by Project policy, rather than a renderer-supplied destination branch.
    expect(Object.keys(sourceControlContract.checkout)).toEqual(
      Object.keys(gitContract.checkout).filter((key) => key !== 'content' && key !== 'syncBaseline')
    );
    expect(Object.keys(sourceControlContract.repository.model.states)).toEqual(
      Object.keys(gitContract.repository.model.states)
    );
    expect(Object.keys(sourceControlContract.repository.model.mutations)).toEqual(
      Object.keys(gitContract.repository.model.mutations)
    );
    expect(Object.keys(sourceControlContract.checkout.model.states)).toEqual(
      Object.keys(gitContract.checkout.model.states)
    );
    expect(Object.keys(sourceControlContract.checkout.model.mutations)).toEqual(
      Object.keys(gitContract.checkout.model.mutations)
    );
  });

  it('uses application identities instead of host paths', () => {
    expect(
      sourceControlContract.repository.model.keySchema.parse({ projectId: 'project-1' })
    ).toEqual({ projectId: 'project-1' });
    expect(
      sourceControlContract.checkout.model.keySchema.parse({ workspaceId: 'workspace-1' })
    ).toEqual({ workspaceId: 'workspace-1' });
    expect(() =>
      sourceControlContract.repository.model.keySchema.parse({ repository: '/repo' })
    ).toThrow();
    expect(() =>
      sourceControlContract.checkout.model.keySchema.parse({ checkout: '/repo/worktree' })
    ).toThrow();
  });

  it('accepts only full object IDs for merge-base inputs', () => {
    const schema = sourceControlContract.checkout.getMergeBase.input;
    const input = { workspaceId: 'workspace-1', baseOid: 'a'.repeat(40), headOid: 'b'.repeat(64) };
    expect(schema.safeParse(input).success).toBe(true);
    for (const baseOid of ['HEAD', '-h', 'abc123', `${'a'.repeat(40)}^`, 'g'.repeat(40)]) {
      expect(schema.safeParse({ ...input, baseOid }).success).toBe(false);
    }
  });
});
