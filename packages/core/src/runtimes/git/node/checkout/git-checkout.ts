import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { redactSecrets } from '@emdash/shared/logger';
import { blobSourceFromBytes, type BlobSource } from '@emdash/wire/rpc';
import { parsePortableRelativePath, type PortableRelativePath } from '#primitives/path/api';
import {
  gitErr,
  localBranchRefSchema,
  type BlameResult,
  type CheckoutHeadState,
  type CheckoutStatusState,
  type Commit,
  type CommitError,
  type CommitFile,
  type CommitOptions,
  type DiffTarget,
  type MergeBaseRange,
  type DownloadError,
  type DownloadMeta,
  type GitChange,
  type GitBranchRef,
  type GitCommandError,
  type BoundGitFileContentKey,
  type GitFileContentState,
  type GitLogOptions,
  type GitLogResult,
  type PullError,
  type PushError,
  type PushOptions,
  type PushTarget,
  type PushBranchJobInput,
} from '#runtimes/git/api';
import type { SyncBaselineJobInput } from '#runtimes/git/api/checkout/baseline-sync';
import {
  isPlainRemoteName,
  type ReadRemoteBranchInput,
} from '#runtimes/git/api/checkout/schemas';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { blame as readBlame } from '#runtimes/git/node/checkout/ops/blame';
import { readGitFileContent } from '#runtimes/git/node/checkout/ops/content';
import {
  getMergeBase as readMergeBase,
  getChangedFiles as readChangedFiles,
} from '#runtimes/git/node/checkout/ops/diff';
import { readGitBlobDownload } from '#runtimes/git/node/checkout/ops/download';
import { computeHeadState } from '#runtimes/git/node/checkout/ops/head';
import {
  getCommit as readCommit,
  getCommitFiles as readCommitFiles,
  getLog as readLog,
} from '#runtimes/git/node/checkout/ops/log';
import { computeStatusState } from '#runtimes/git/node/checkout/ops/status';
import { syncBaseline as synchronizeBaseline } from '#runtimes/git/node/checkout/ops/sync-baseline';
import {
  UntrackedStatsCache,
  type UntrackedStatsOptions,
} from '#runtimes/git/node/checkout/ops/untracked-stats';
import { commandFailed, pushFailed } from '#runtimes/git/node/exec/errors';
import type { GitOperationContext } from '#runtimes/git/node/exec/operation-context';
import { execGitWithProgress } from '#runtimes/git/node/exec/transfer-progress';
import type { BoundExec } from '#services/exec/api';
import { assertSafeRevision, checkoutFailures, InvalidCheckoutPathError } from './errors';

type GitCheckoutOptions = {
  identity: CheckoutIdentity;
  exec: BoundExec;
  untrackedStats?: UntrackedStatsOptions;
};

export class GitCheckout {
  readonly identity: CheckoutIdentity;
  private readonly exec: BoundExec;
  private readonly untrackedStats: UntrackedStatsCache;

  constructor(options: GitCheckoutOptions) {
    this.identity = options.identity;
    this.exec = options.exec;
    this.untrackedStats = new UntrackedStatsCache(options.untrackedStats);
  }

  get checkoutRoot(): string {
    return this.identity.checkoutRoot;
  }

  get gitDir(): string {
    return this.identity.gitDir;
  }

  getStatus(): Promise<CheckoutStatusState> {
    return computeStatusState(this.exec, this.gitDir, {
      checkoutRoot: this.checkoutRoot,
      stats: this.untrackedStats,
    });
  }

  getHead(): Promise<CheckoutHeadState> {
    return computeHeadState(this.exec);
  }

  // -- Staging ----------------------------------------------------------------

  async stage(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(() =>
      this.exec.exec(['add', '--', ...this.toRelativePaths(paths)])
    );
  }

  async unstage(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(() =>
      this.exec.exec(['reset', 'HEAD', '--', ...this.toRelativePaths(paths)])
    );
  }

  async stageAll(): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(() => this.exec.exec(['add', '-A']));
  }

  async unstageAll(): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(async () => {
      try {
        await this.exec.exec(['reset', 'HEAD']);
      } catch (error) {
        if (!checkoutFailures.isUnbornHead(error)) throw error;
        await this.exec.exec(['rm', '-r', '--cached', '--', '.']).catch((rmError) => {
          if (!checkoutFailures.isPathNotMatched(rmError)) throw rmError;
        });
      }
    });
  }

  async revert(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(async () => {
      const relativePaths = this.toRelativePaths(paths);
      const indexedPaths = await this.getIndexedPaths(relativePaths);
      const headPaths = await this.getHeadPaths(relativePaths);
      const indexedPathSet = new Set(indexedPaths);
      const headOnlyPaths = headPaths.filter((filePath) => !indexedPathSet.has(filePath));
      if (indexedPaths.length > 0) {
        await this.exec.exec(['checkout', '--', ...indexedPaths]);
      }
      if (headOnlyPaths.length > 0) {
        await this.exec.exec(['checkout', 'HEAD', '--', ...headOnlyPaths]);
      }
      const trackedPathSet = new Set([...indexedPaths, ...headPaths]);
      const untrackedPaths = relativePaths.filter((filePath) => !trackedPathSet.has(filePath));
      if (untrackedPaths.length > 0) {
        await this.exec.exec(['clean', '-fd', '--', ...untrackedPaths]);
      }
    });
  }

  async revertAll(
    options: { includeUntracked: boolean } = { includeUntracked: true }
  ): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(async () => {
      try {
        await this.exec.exec(['reset', '--hard', 'HEAD']);
      } catch (error) {
        if (!checkoutFailures.isUnbornHead(error)) throw error;
      }
      if (!options.includeUntracked) return;
      const untracked = await this.untrackedPathsWithoutSymlinks();
      if (untracked.length > 0) await this.exec.exec(['clean', '-fd', '--', ...untracked]);
    });
  }

  async switchBranch(target: GitBranchRef): Promise<Result<void, GitCommandError>> {
    const name = target.branch;
    return this.commandMutation(async () => {
      try {
        const { stdout } = await this.exec.exec(['symbolic-ref', 'HEAD']);
        if (stdout.trim() === `refs/heads/${name}`) return;
      } catch (error) {
        if (!checkoutFailures.isDetachedHead(error)) throw error;
      }

      let localRefExists = false;
      try {
        await this.exec.exec(['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
        localRefExists = true;
      } catch {
        localRefExists = false;
      }

      if (localRefExists || target.type === 'local') {
        await this.exec.exec(['switch', '--no-guess', '--', name]);
        return;
      }

      await this.exec.exec([
        'switch',
        '-c',
        name,
        '--track',
        `refs/remotes/${target.remote.name}/${name}`,
      ]);
    });
  }

  // -- Commit / history-changing operations -----------------------------------

  async commitFiles(input: {
    paths: string[];
    message: string;
    expectedHead: string;
    expectedBranch: string;
  }): Promise<Result<{ hash: string }, CommitError>> {
    if (!input.paths.length) return gitErr.commandFailed('Select at least one file to commit.');
    if (!input.message.trim()) return gitErr.emptyMessage('Enter a commit message.');
    try {
      const paths = [...new Set(this.toRelativePaths(input.paths))];
      const head = await this.getHead();
      if (
        head.kind !== 'branch' ||
        head.ref !== input.expectedBranch ||
        head.oid.toLowerCase() !== input.expectedHead.toLowerCase()
      )
        return gitErr.staleRefUpdate(
          'The checkout branch or commit changed. Refresh before committing selected files.'
        );
      const status = await this.getStatus();
      if (status.kind !== 'ok' || status.operation !== 'none' || status.summary.conflicted)
        return gitErr.commandFailed(
          'Resolve the checkout operation and conflicts before committing selected files.'
        );
      for (const file of paths) {
        try {
          if ((await lstat(path.join(this.identity.checkoutRoot, file))).isDirectory())
            return gitErr.commandFailed('Select individual files instead of directories.');
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
            return gitErr.commandFailed('Could not inspect a selected file.');
        }
      }
      // Intent-to-add makes untracked selections known to Git without staging other paths.
      await this.exec.exec([
        '--literal-pathspecs',
        'add',
        '--intent-to-add',
        '--all',
        '--',
        ...paths,
      ]);
      await this.exec.exec([
        '--literal-pathspecs',
        'commit',
        '--only',
        '-m',
        input.message.trim(),
        '--',
        ...paths,
      ]);
      const { stdout } = await this.exec.exec(['rev-parse', 'HEAD']);
      return ok({ hash: stdout.trim() });
    } catch (error) {
      if (error instanceof InvalidCheckoutPathError) return gitErr.commandFailed(error.message);
      return checkoutFailures.commit(error);
    }
  }

  async commit(
    message: string,
    options: CommitOptions = {}
  ): Promise<Result<{ hash: string }, CommitError>> {
    try {
      await this.exec.exec([
        'commit',
        '-m',
        message,
        ...(options.amend ? ['--amend'] : []),
        ...(options.signoff ? ['--signoff'] : []),
        ...(options.noVerify ? ['--no-verify'] : []),
        ...(options.allowEmpty ? ['--allow-empty'] : []),
      ]);
      const { stdout } = await this.exec.exec(['rev-parse', 'HEAD']);
      return ok({ hash: stdout.trim() });
    } catch (error) {
      return checkoutFailures.commit(error);
    }
  }

  // -- Sync --------------------------------------------------------------------

  syncBaseline(
    input: Omit<SyncBaselineJobInput, 'checkout' | 'credentials'>,
    context: GitOperationContext = {}
  ) {
    return synchronizeBaseline(this.exec, this.identity, input, context);
  }

  async inspectPushTarget(remote: string): Promise<Result<PushTarget, GitCommandError>> {
    try {
      const { stdout } = await this.exec.exec([
        'remote',
        'get-url',
        '--push',
        '--all',
        '--',
        remote,
      ]);
      const urls = stdout.trim().split('\n').filter(Boolean);
      if (urls.length !== 1)
        return gitErr.commandFailed('Choose a remote with exactly one push destination.');
      const url = urls[0]!;
      let destination = url;
      try {
        const parsed = new URL(url);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        destination = parsed.href;
      } catch {
        /* Git also accepts native paths and scp-style remote addresses. */
      }
      return ok({
        remote,
        destination: redactSecrets(destination),
        fingerprint: createHash('sha256').update(url).digest('hex'),
      });
    } catch (error) {
      return checkoutFailures.command(error);
    }
  }

  async readRemoteBranch(
    input: Omit<ReadRemoteBranchInput, 'checkout' | 'credentials'>,
    context: GitOperationContext = {}
  ): Promise<Result<{ oid: string | null }, GitCommandError>> {
    try {
      const branch = localBranchRefSchema.parse(input.branch);
      const urls = (
        await this.exec.exec(['remote', 'get-url', '--push', '--all', '--', input.remote])
      ).stdout
        .trim()
        .split('\n')
        .filter(Boolean);
      const url = urls[0];
      if (
        urls.length !== 1 ||
        !url ||
        createHash('sha256').update(url).digest('hex') !== input.expectedRemoteFingerprint
      )
        return gitErr.commandFailed(
          'The pinned push destination changed. Refresh before reading its branch.'
        );
      // Read the push URL: a remote may fetch from upstream but publish to a personal fork.
      const result = await execGitWithProgress(
        this.exec,
        ['ls-remote', '--refs', '--', url, branch],
        context
      );
      const rows = result.stdout.trim().split('\n').filter(Boolean);
      if (!rows.length) return ok({ oid: null });
      const match = /^([a-fA-F0-9]{40}|[a-fA-F0-9]{64})\t(.+)$/.exec(rows[0] ?? '');
      if (rows.length !== 1 || !match || match[2] !== branch)
        return gitErr.commandFailed('The remote branch response was not an exact match.');
      return ok({ oid: match[1] ?? null });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      const failure = commandFailed(error);
      return err({ ...failure.error, message: redactSecrets(failure.error.message) });
    }
  }

  async pushBranch(
    input: Omit<PushBranchJobInput, 'checkout' | 'credentials'>,
    context: GitOperationContext = {}
  ): Promise<Result<{ output: string; oid: string; targetRef: string }, PushError>> {
    try {
      const target = await this.inspectPushTarget(input.remote);
      if (!target.success) return target;
      if (target.data.fingerprint !== input.expectedRemoteFingerprint)
        return gitErr.staleRefUpdate(
          'The saved push destination changed. Configure the remote again before pushing.'
        );
      const head = await this.getHead();
      if (
        head.kind !== 'branch' ||
        head.ref !== input.sourceRef ||
        head.oid.toLowerCase() !== input.oid.toLowerCase()
      )
        return gitErr.staleRefUpdate(
          'The source branch or commit changed. Refresh before pushing.'
        );
      const { stdout, stderr } = await execGitWithProgress(
        this.exec,
        [
          'push',
          '--progress',
          '--no-follow-tags',
          '--',
          input.remote,
          `${input.oid}:${input.targetRef}`,
        ],
        context
      );
      return ok({
        output: redactSecrets((stdout || stderr).trim()),
        oid: input.oid,
        targetRef: input.targetRef,
      });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return pushFailed(error);
    }
  }

  async push(
    options: PushOptions = {},
    context: GitOperationContext = {}
  ): Promise<Result<{ output: string }, PushError>> {
    if (options.remote) assertSafeRevision(options.remote);
    try {
      const head = await this.getHead();
      if (head.kind === 'branch' && head.ref.startsWith('refs/heads/emdash/manage/'))
        return gitErr.commandFailed(
          'Use an explicit management document push target for this branch.'
        );
      if (options.remote !== undefined && !(await this.isConfiguredRemote(options.remote))) {
        return err(unknownRemote(options.remote));
      }
      const args = ['push', '--progress'];
      if (options.force) args.push('--force-with-lease');
      if (options.remote) args.push(options.remote);
      const { stdout, stderr } = await execGitWithProgress(this.exec, args, context);
      return ok({ output: (stdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return pushFailed(error);
    }
  }

  async publish(
    remote: string,
    context: GitOperationContext = {}
  ): Promise<Result<{ output: string }, PushError>> {
    assertSafeRevision(remote);
    try {
      if (!(await this.isConfiguredRemote(remote))) return err(unknownRemote(remote));
      const { stdout } = await this.exec.exec(['symbolic-ref', 'HEAD']);
      const branchRef = localBranchRefSchema.parse(stdout.trim());
      if (branchRef.startsWith('refs/heads/emdash/manage/'))
        return gitErr.commandFailed(
          'Use an explicit management document push target for this branch.'
        );
      const { stdout: pushStdout, stderr } = await execGitWithProgress(
        this.exec,
        ['push', '--progress', '--set-upstream', remote, `${branchRef}:${branchRef}`],
        context
      );
      return ok({ output: (pushStdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return pushFailed(error);
    }
  }

  /** Push and publish name a remote of this repository, never a URL or a path. */
  private async isConfiguredRemote(remote: string): Promise<boolean> {
    if (!isPlainRemoteName(remote)) return false;
    const { stdout } = await this.exec.exec(['remote']);
    return stdout.split('\n').some((name) => name.trim() === remote);
  }

  async pull(context: GitOperationContext = {}): Promise<Result<{ output: string }, PullError>> {
    try {
      const { stdout, stderr } = await execGitWithProgress(
        this.exec,
        ['pull', '--progress'],
        context
      );
      return ok({ output: (stdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return checkoutFailures.pull(error, await this.getConflictedPaths());
    }
  }

  // -- Diff reads -----------------------------------------------------------------

  async getChangedFiles(base: DiffTarget): Promise<GitChange[]> {
    return readChangedFiles(this.exec, base, (filePath) => this.toRelativePath(filePath));
  }

  getMergeBase(range: MergeBaseRange): Promise<string>;
  getMergeBase(baseOid: string, headOid: string): Promise<Result<{ oid: string }, GitCommandError>>;
  async getMergeBase(
    rangeOrBaseOid: MergeBaseRange | string,
    headOid?: string
  ): Promise<string | Result<{ oid: string }, GitCommandError>> {
    if (typeof rangeOrBaseOid !== 'string') {
      return readMergeBase(this.exec, rangeOrBaseOid);
    }
    const baseOid = rangeOrBaseOid;
    try {
      const [baseType, headType] = await Promise.all([
        this.exec.exec(['cat-file', '-t', baseOid]),
        this.exec.exec(['cat-file', '-t', headOid!]),
      ]);
      if (baseType.stdout.trim() !== 'commit' || headType.stdout.trim() !== 'commit') {
        return gitErr.commandFailed('Merge-base inputs must be commits');
      }
      const { stdout } = await this.exec.exec(['merge-base', '--all', baseOid, headOid!]);
      const bases = stdout.trim().split(/\s+/).filter(Boolean);
      if (bases.length !== 1 || !/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(bases[0]!)) {
        return gitErr.commandFailed('Unable to determine a unique merge base');
      }
      return ok({ oid: bases[0]! });
    } catch (error) {
      return commandFailed(error);
    }
  }

  // -- Content / history reads ----------------------------------------------------

  getFileContent(key: BoundGitFileContentKey, signal?: AbortSignal): Promise<GitFileContentState> {
    return readGitFileContent(this.exec, this.toRelativePath(key.path), key.source, signal);
  }

  /** One-shot text read over the same machinery as the content live model. */
  async getFile(
    key: BoundGitFileContentKey
  ): Promise<Result<{ content: string | null }, GitCommandError>> {
    const state = await this.getFileContent(key);
    switch (state.kind) {
      case 'text':
        return ok({ content: state.content });
      case 'missing':
        return ok({ content: null });
      case 'binary':
        return gitErr.commandFailed(`Not a text file: ${key.path}; use download for binary reads`);
      case 'unavailable':
        return err(state.error);
    }
  }

  /** One-shot binary read; bytes are handed off as a blob source for the wire blob channel. */
  async download(
    key: BoundGitFileContentKey
  ): Promise<Result<{ meta: DownloadMeta; source: BlobSource }, DownloadError>> {
    const result = await readGitBlobDownload(this.exec, this.toRelativePath(key.path), key.source);
    if (!result.success) return result;
    return ok({ meta: result.data.meta, source: blobSourceFromBytes(result.data.bytes) });
  }

  async getLog(options: GitLogOptions = {}): Promise<GitLogResult> {
    return readLog(this.exec, options);
  }

  async getCommit(hash: string): Promise<Commit | null> {
    return readCommit(this.exec, hash);
  }

  async getCommitFiles(hash: string): Promise<CommitFile[]> {
    return readCommitFiles(this.exec, hash, (filePath) => this.toRelativePath(filePath));
  }

  async blame(filePath: string, ref?: string): Promise<Result<BlameResult, GitCommandError>> {
    try {
      return await readBlame(this.exec, this.toRelativePath(filePath), ref);
    } catch (error) {
      return checkoutFailures.command(error);
    }
  }

  // -- Internals --------------------------------------------------------------------

  private async commandMutation(
    run: () => Promise<unknown>
  ): Promise<Result<void, GitCommandError>> {
    try {
      await run();
      return ok(undefined);
    } catch (error) {
      return checkoutFailures.command(error);
    }
  }

  private async getConflictedPaths(): Promise<PortableRelativePath[] | undefined> {
    let stdout: string;
    try {
      ({ stdout } = await this.exec.exec(['diff', '--name-only', '-z', '--diff-filter=U']));
    } catch {
      return undefined;
    }
    if (!stdout || !stdout.endsWith('\0')) return undefined;
    const paths: PortableRelativePath[] = [];
    for (const filePath of stdout.slice(0, -1).split('\0')) {
      if (!filePath) continue;
      try {
        paths.push(this.toRelativePath(filePath));
      } catch {
        // Advisory conflict list: skip unparseable entries rather than masking the pull error.
      }
    }
    return paths.length > 0 ? paths : undefined;
  }

  /**
   * Untracked entries that are not symlinks. Untracked links such as a
   * `node_modules` shortcut survive `reset --hard` but `git clean -fd` would
   * remove them, because ignore patterns with a trailing slash only match
   * directories.
   */
  private async untrackedPathsWithoutSymlinks(): Promise<string[]> {
    const { stdout } = await this.exec.exec([
      'ls-files',
      '--others',
      '--exclude-standard',
      '--directory',
      '-z',
    ]);
    const untracked: string[] = [];
    for (const relative of stdout.split('\0').filter(Boolean)) {
      const stats = await lstat(path.resolve(this.checkoutRoot, relative)).catch(() => undefined);
      if (stats?.isSymbolicLink()) continue;
      untracked.push(relative);
    }
    return untracked;
  }
  private async getIndexedPaths(paths: string[]): Promise<string[]> {
    const { stdout } = await this.exec.exec(['ls-files', '-z', '--', ...paths]);
    return [...new Set(stdout.split('\0').filter(Boolean))];
  }

  private async getHeadPaths(paths: string[]): Promise<string[]> {
    try {
      const { stdout } = await this.exec.exec([
        'ls-tree',
        '-z',
        '--name-only',
        'HEAD',
        '--',
        ...paths,
      ]);
      return [...new Set(stdout.split('\0').filter(Boolean))];
    } catch (error) {
      if (!checkoutFailures.isUnbornHead(error)) throw error;
      return [];
    }
  }

  private toRelativePath(filePath: string): PortableRelativePath {
    const parsed = parsePortableRelativePath(filePath, { unicodeNormalization: 'preserve' });
    if (!parsed.success || !parsed.data || (path.sep === '\\' && parsed.data.includes('\\'))) {
      throw new InvalidCheckoutPathError(filePath);
    }
    return parsed.data;
  }

  private toRelativePaths(paths: string[]): PortableRelativePath[] {
    return paths.map((filePath) => this.toRelativePath(filePath));
  }
}

function unknownRemote(remote: string): PushError {
  return { type: 'no_remote', message: `"${remote}" is not a remote of this repository.` };
}
