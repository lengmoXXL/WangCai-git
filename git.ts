import { posix } from 'node:path';
import type { MachineConnection } from '@lengmoxxl/sdk';
import { changeLimit, historyPageSize, type Commit, type Comparison, type FilesRequest, type GitFile, type History, type HistoryRequest, type Overview, type OverviewRead } from './shared';

export type RunGit = (cwd: string, args: string[], unset?: string[]) => Promise<{ stdout: Buffer; stderr: string; code: number }>;
type Git = (args: string[]) => Promise<Buffer>;
const logFormat = '%H%x00%an%x00%at%x00%D%x00%s';

// Git translates its messages, so the one message readOverview reads is taken with no locale in the environment.
const untranslated = ['LANG', 'LANGUAGE', 'LC_ALL', 'LC_MESSAGES'];

const gitOf = (cwd: string, run: RunGit): Git => async (args) => {
  const result = await run(cwd, args);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed (${result.code})`);
  return result.stdout;
};
const revision = (value: string) => {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error('Invalid commit ID');
  return value;
};

const log = async (git: Git, head: string, skip = 0): Promise<History> => {
  if (!head) return { commits: [], hasMore: false };
  if (!Number.isSafeInteger(skip) || skip < 0) throw new Error('Invalid history offset');
  const fields = (await git(['log', '-z', `--format=${logFormat}`, '--decorate=full', '-n', String(historyPageSize + 1), `--skip=${skip}`, revision(head), '--'])).toString().split('\0');
  const commits: Commit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    commits.push({ sha: fields[i], author: fields[i + 1], time: Number(fields[i + 2]), refs: fields[i + 3].split(', ').filter(Boolean), subject: fields[i + 4] });
  }
  return { commits: commits.slice(0, historyPageSize), hasMore: commits.length > historyPageSize };
};

export async function readOverview(cwd: string, run: RunGit): Promise<OverviewRead> {
  const location = await run(cwd, ['rev-parse', '--show-toplevel'], untranslated);
  // A directory outside any repository is an ordinary place to be, so the page says so instead of reporting a failure.
  if (location.code !== 0) return /not a git repository/.test(location.stderr) ? { repository: false } : { error: location.stderr.trim() || `git rev-parse failed (${location.code})` };
  const root = location.stdout.toString().replace(/\n$/, '');
  const git = gitOf(cwd, run);
  const fields = (await git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])).toString().split('\0');
  const result: Overview = { root, branch: '', upstream: '', ahead: 0, behind: 0, head: '', changes: [], commits: [], hasMore: false, truncated: false };
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.startsWith('# branch.oid ')) result.head = field.slice(13) === '(initial)' ? '' : field.slice(13);
    else if (field.startsWith('# branch.head ')) result.branch = field.slice(14);
    else if (field.startsWith('# branch.upstream ')) result.upstream = field.slice(18);
    else if (field.startsWith('# branch.ab ')) {
      const [ahead, behind] = field.slice(12).split(' ');
      result.ahead = Number(ahead); result.behind = -Number(behind);
    } else if (field[0] === '?') result.changes.push({ path: field.slice(2), status: '?', stage: 'untracked' });
    else if (field[0] === 'u') {
      const parts = field.split(' ');
      result.changes.push({ path: parts.slice(10).join(' '), status: 'U', stage: 'conflicted' });
    } else if (field[0] === '1' || field[0] === '2') {
      const parts = field.split(' ');
      const path = parts.slice(field[0] === '1' ? 8 : 9).join(' ');
      const oldPath = field[0] === '2' ? fields[++i] : undefined;
      if (parts[1][0] !== '.') result.changes.push({ path, oldPath, status: parts[1][0], stage: 'staged' });
      if (parts[1][1] !== '.') result.changes.push({ path, status: parts[1][1], stage: 'unstaged' });
    }
  }
  result.truncated = result.changes.length > changeLimit;
  result.changes = result.changes.slice(0, changeLimit);
  Object.assign(result, await log(git, result.head));
  return result;
}

export async function readHistory(request: HistoryRequest, run: RunGit): Promise<History> {
  return log(gitOf(request.root, run), request.head, request.skip);
}

export async function readFiles(request: FilesRequest, run: RunGit): Promise<GitFile[]> {
  const git = gitOf(request.root, run);
  const sha = revision(request.rev);
  const parents = (await git(['rev-list', '--parents', '-n', '1', sha, '--'])).toString().trim().split(' ');
  const fields = (await git(['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', '--root', '-M', ...(parents[1] ? [parents[1], sha] : [sha]), '--'])).toString().split('\0');
  const files: GitFile[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++][0];
    const first = fields[i++];
    if (status === 'R' || status === 'C') files.push({ status, oldPath: first, path: fields[i++] });
    else files.push({ status, path: first });
  }
  return files;
}

const patchPath = (path: string) => {
  if (!path || path === '.' || path === '..' || path.startsWith('../') || path.includes('\0') || posix.isAbsolute(path) || path !== posix.normalize(path)) throw new Error('Invalid repository path');
  return path;
};

// The change as the patch git itself prints: each source names the two sides git diff reads, so the preview is the
// command's own output rather than a second diffing of the two texts.
export async function readPatch(connection: MachineConnection, root: string, comparison: Comparison, run: RunGit): Promise<string> {
  const path = patchPath(comparison.path);
  const oldPath = comparison.oldPath === undefined ? undefined : patchPath(comparison.oldPath);
  const paths = oldPath ? ['--', oldPath, path] : ['--', path];
  const args = comparison.source === 'commit' ? ['show', '--first-parent', '--format=', '-M', revision(comparison.rev), ...paths]
    : comparison.source === 'staged' ? ['diff', '--cached', '-M', ...paths]
    : comparison.source === 'unstaged' ? ['diff', '-M', ...paths]
    : comparison.source === 'untracked' ? ['diff', '--no-index', '--', '/dev/null', path]
    : ['diff', '--ours', ...paths];
  const result = await run(root, args);
  if (result.code === 0) return result.stdout.toString();
  const problem = result.stderr.trim();
  if (comparison.source === 'untracked' && result.code === 1) {
    // Git uses the same exit code for differences and for a path it cannot access.
    if (result.stdout.length || !problem) return result.stdout.toString();
    // A failed stat does not prove the file is gone; fall through to Git's own error.
    if (await connection.fs.stat(posix.join(root, path)).catch(() => undefined) === null) return '';
  }
  throw new Error(problem || `git ${args[0]} failed (${result.code})`);
}

export async function watchPatch(connection: MachineConnection, root: string, comparison: Comparison, run: RunGit, signal: AbortSignal, onChange: (error?: string) => Promise<void>) {
  const source = comparison.source;
  const base = posix.resolve(root);
  const path = posix.join(base, patchPath(comparison.path));
  const oldPath = comparison.oldPath === undefined ? undefined : posix.join(base, patchPath(comparison.oldPath));
  const withWorktreeIndex = source === 'unstaged' || source === 'conflicted';
  const gitMarker = posix.join(base, '.git');
  const moduleMarker = posix.join(path, '.git');
  const directories = new Map<string, { names: Set<string>; recursive?: boolean }>();
  const directoryOf = (path: string) => {
    const directory = directories.get(path) ?? { names: new Set<string>() };
    directories.set(path, directory);
    return directory;
  };
  const observePath = (path: string) => {
    const boundary = posix.dirname(base);
    for (let entry = path; entry !== boundary && entry !== '/'; ) {
      const parent = posix.dirname(entry);
      directoryOf(parent).names.add(entry);
      entry = parent;
    }
  };
  const gitInputs = async (cwd: string, withHead: boolean, arm: () => Promise<void>, runInRepository = run) => {
    const git = gitOf(cwd, runInRepository);
    const names = withHead ? ['index', 'HEAD', 'packed-refs', 'refs', 'reftable'] : ['index'];
    const inputs = await Promise.all(names.map(async name => {
      const output = await git(['rev-parse', '--git-path', name]);
      return [name, posix.resolve(cwd, output.toString().replace(/\n$/, ''))] as const;
    }));
    for (const [name, input] of inputs) {
      observePath(input);
      if (name === 'refs') directoryOf(input).recursive = true;
      if (name === 'reftable') observePath(posix.join(input, 'tables.list'));
    }
    const index = inputs[0][1];
    // Git writes a symlinked index through its target, while a retarget changes the alias itself.
    await arm();
    if (signal.aborted) return [index];
    const resolved = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    const target = resolved.toString().replace(/\n$/, '');
    if (!posix.isAbsolute(target) || target === index) return [index];
    observePath(target);
    await arm();
    return [index, target];
  };

  const watching = new Map<string, { recursive?: boolean; stop: () => void }>();
  let queued = Promise.resolve();
  let metadataError = '';
  let indexes: string[] = [];
  let submodule = false;
  let generation = connection.state.generation;
  const off = connection.onState(state => {
    if (signal.aborted) return;
    if (state.status !== 'connected') {
      void onChange().catch(() => {
        // The renderer may already be closed; the reconnect pass reports the state again.
      });
      return;
    }
    if (state.generation === generation) return;
    generation = state.generation;
    // Re-registration alone cannot report changes that happened while the agent was disconnected.
    void reconcile().catch(() => {
      // reconcile reports its own failures through onChange.
    });
  });
  signal.addEventListener('abort', () => {
    off();
    for (const { stop } of watching.values()) stop();
    watching.clear();
  }, { once: true });

  function reconcile(touched?: string[]) {
    queued = queued.then(async () => {
      if (signal.aborted) return;
      const replaced = (entry: string) => touched?.some(path => entry === path || entry.startsWith(path + '/'));
      const rebuild = !touched || (source !== 'untracked' && replaced(gitMarker)) ||
        indexes.some(replaced) ||
        (submodule && (replaced(path) || touched.includes(moduleMarker)));
      for (const [entry, { stop }] of watching) {
        if (!rebuild && !replaced(entry)) continue;
        stop(); watching.delete(entry);
      }
      const problems: string[] = [];
      const attempts = new Map<string, { recursive?: boolean; ready: Promise<void> }>();
      const arm = async () => {
        // Arm parents first so a missing child that appears during setup still produces an event.
        for (const [directory, { names, recursive }] of [...directories].sort(([a], [b]) => a.length - b.length)) {
          const registration = watching.get(directory) ?? attempts.get(directory);
          if (registration && registration.recursive === recursive) continue;
          watching.get(directory)?.stop();
          watching.delete(directory);
          const parent = attempts.get(posix.dirname(directory))?.ready;
          const install = async () => {
            await parent;
            if (signal.aborted) return;
            try {
              const stop = await connection.fs.watch(directory, { recursive }, event => {
                const affected = [...event.created, ...event.modified, ...event.removed].filter(entry =>
                  names.has(entry) || (recursive && entry.startsWith(directory + '/')));
                if (affected.length && !signal.aborted) {
                  void reconcile(affected).catch(() => {
                    // reconcile reports its own failures through onChange.
                  });
                }
              });
              if (signal.aborted) stop();
              else watching.set(directory, { recursive, stop });
            } catch (error) {
              if (signal.aborted) return;
              // A failed stat cannot prove the directory is gone, so keep the original watch error.
              const info = await connection.fs.stat(directory).catch(() => undefined);
              if (info?.isDirectory || info === undefined) {
                const problem = String((error as Error).message ?? error);
                if (!problems.includes(problem)) problems.push(problem);
              }
            }
          };
          attempts.set(directory, { recursive, ready: install() });
        }
        await Promise.all([...attempts.values()].map(({ ready }) => ready));
      };
      if (rebuild) {
        directories.clear();
        metadataError = '';
        indexes = [];
        // Watches on directory entries survive atomic saves and can rearm after a directory is recreated.
        if (source !== 'staged') observePath(path);
        if (oldPath !== undefined && withWorktreeIndex) observePath(oldPath);
        if (source !== 'untracked') {
          observePath(gitMarker);
          // A Git directory moved during path discovery must invalidate that discovery.
          await arm();
          if (signal.aborted) return;
          try { indexes = await gitInputs(base, source === 'staged', arm); }
          catch (error) { metadataError = String((error as Error).message ?? error); }
        }
      }
      // Arm the index before reading its topology, and the submodule before resolving its Git directory.
      await arm();
      if (rebuild && withWorktreeIndex && !signal.aborted) {
        try {
          const entries = (await gitOf(base, run)(['ls-files', '--stage', '-z', '--', comparison.path])).toString().split('\0');
          submodule = entries.some(entry => entry.startsWith('160000 ') && entry.slice(entry.indexOf('\t') + 1) === comparison.path);
          if (submodule) {
            directoryOf(path).recursive = true;
            await arm();
            if (!signal.aborted && await connection.fs.stat(moduleMarker)) {
              // Resolve dependencies in the same repository-local environment that Git uses for submodule status.
              const variables = await gitOf(base, run)(['rev-parse', '--local-env-vars']);
              const unset = variables.toString().trim().split('\n').filter(name =>
                name !== 'GIT_CONFIG_PARAMETERS' && name !== 'GIT_CONFIG_COUNT');
              indexes.push(...await gitInputs(path, true, arm, (cwd, args) => run(cwd, ['--git-dir=.git', ...args], unset)));
            }
          }
        } catch (error) { metadataError = String((error as Error).message ?? error); }
      }
      if (metadataError && !problems.includes(metadataError)) problems.push(metadataError);
      if (!signal.aborted) await onChange(problems.join('\n'));
    }).catch((error: unknown) => {
      // A failed pass must not leave the serialized queue rejected and stop later watch updates.
      if (signal.aborted) return;
      metadataError = String((error as Error).message ?? error);
      return onChange(metadataError).catch(() => {
        // The renderer may already be closed; the next pass reports the problem again.
      });
    });
    return queued;
  }
  await reconcile();
}
