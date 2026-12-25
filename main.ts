import { workspaceAlias, type MachineConnection, type WorkspaceActive } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { readFiles, readHistory, readOverview, readPatch, watchPatch, type RunGit } from './git';
import type { DiffRequest, DiffUpdate, FilesRequest, HistoryRequest, OverviewRequest } from './shared';

// What asks the window for the view this plugin draws: the topic it answers, and the plugin id init.ts lists.
const showView = { event: 'core:show-view', data: { plugin: 'git' } };

export const keys = {
  '<leader>gg': { global: true, insert: true, desc: ['git', '打开 Git 视图'], ...showView },
  '<leader>gf': { insert: true, desc: ['goto', '打开文件'], event: 'git:open-file' },
  // The page's own Ctrl+Shift+h and Ctrl+Shift+l: the core's Ctrl+h and Ctrl+l walk the window's panes, so the page
  // keeps this pair for itself and answers it only while it holds the keys.
  '<C-S-h>': { insert: true, desc: '回到 Git 列表', event: 'git:focus-rail' },
  '<C-S-l>': { insert: true, desc: '进入补丁', event: 'git:focus-diff' },
};

// Which fields this plugin takes from init.ts, and the default each one falls back to.
export const config = {
  font: {
    family: { type: 'string', default: 'Menlo, monospace' },
  },
  // Whether the page reads the repository on its own: a poll of `git status`, so a change made outside the window
  // arrives without the refresh button.
  autoRefresh: { type: 'boolean', default: true },
};

export function activate(context: MainContext) {
  const pending = new Set<AbortController>();
  const watches = new Map<string, AbortController>();
  const closeWatch = (id: string, controller = watches.get(id)) => {
    if (!controller) return;
    if (watches.get(id) === controller) watches.delete(id);
    controller.abort();
  };
  const connectFor = async (machine: WorkspaceActive['machine'], controller: AbortController) => {
    let connection: MachineConnection | undefined;
    const release = () => { connection?.disconnect(); connection = undefined; };
    try {
      connection = await context.connect(machine, controller.signal);
      controller.signal.throwIfAborted();
      controller.signal.addEventListener('abort', release, { once: true });
      return { connection, release };
    } catch (error) {
      release();
      throw error;
    }
  };
  const withConnection = async <T>(machine: WorkspaceActive['machine'], body: (connection: MachineConnection) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    pending.add(controller);
    try {
      const { connection, release } = await connectFor(machine, controller);
      try { return await body(connection); } finally { release(); }
    } finally {
      pending.delete(controller);
    }
  };
  const runGit = (connection: MachineConnection): RunGit => async (cwd, args, unset = []) => {
    const gitArgs = ['--literal-pathspecs', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...args];
    const [program, ...parameters] = unset.length
      ? ['env', ...unset.flatMap(name => ['-u', name]), 'git', ...gitArgs]
      : ['git', ...gitArgs];
    const result = await connection.subprocess.exec(program, parameters, {
      cwd, env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    return { stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr).toString(), code: result.code };
  };
  const handlers = [
    context.ui.handle('overview', (query: OverviewRequest) => withConnection(query.terminal.machine, async connection =>
      readOverview(await context.request<string>(workspaceAlias, 'cwd', { workspaceId: query.terminal.workspaceId }), runGit(connection)))),
    context.ui.handle('history', (query: HistoryRequest) => withConnection(query.terminal.machine, async connection =>
      readHistory(query, runGit(connection)))),
    context.ui.handle('files', (query: FilesRequest) => withConnection(query.terminal.machine, async connection =>
      readFiles(query, runGit(connection)))),
    context.ui.handle('open-diff', async ({ id, machine, root, comparison }: DiffRequest) => {
      const controller = new AbortController();
      const { signal } = controller;
      closeWatch(id);
      watches.set(id, controller);
      const close = () => closeWatch(id, controller);
      try {
        // Core shares an in-flight connection across callers, so a closed preview releases its own reference once ready.
        const { connection } = await connectFor(machine, controller);
        // A fresh command lease cannot inherit a failed environment expansion from before reconnection.
        const run: RunGit = (cwd, args, unset) => withConnection(machine, commands => {
          signal.throwIfAborted();
          return runGit(commands)(cwd, args, unset);
        });
        const live = comparison.source !== 'commit';
        let previous: DiffUpdate | undefined;
        const publish = (update: DiffUpdate) => {
          if (signal.aborted || (previous?.watchError === update.watchError && previous.patch === update.patch && previous.error === update.error)) return;
          previous = update;
          context.ui.publish('diff-updated', update);
        };
        const refresh = async (watchError = '') => {
          if (signal.aborted) return;
          const { status, generation, error } = connection.state;
          if (live && status !== 'connected') {
            publish({ id, watchError: error ?? '正在重新连接' });
            return;
          }
          const update: DiffUpdate = await readPatch(connection, root, comparison, run).then(
            patch => ({ id, watchError, patch }), error => ({ id, watchError, error: String(error.message ?? error) }),
          );
          if (!live || (connection.state.status === 'connected' && connection.state.generation === generation)) publish(update);
        };
        if (live) await watchPatch(connection, root, comparison, run, signal, refresh);
        else { await refresh(); close(); }
      } catch (error) {
        if (signal.aborted) return;
        close();
        throw error;
      }
    }),
    context.ui.handle('close-diff', (id: string) => closeWatch(id)),
  ];
  return () => {
    for (const remove of handlers) remove();
    for (const watch of watches.values()) watch.abort();
    watches.clear();
    for (const controller of pending) controller.abort();
  };
}
