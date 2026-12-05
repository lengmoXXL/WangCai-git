import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, UIEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Compartment, EditorSelection, EditorState, StateField, type Text } from '@codemirror/state';
import { Decoration, drawSelection, EditorView } from '@codemirror/view';
import { Vim, vim } from '@replit/codemirror-vim';
import type { FileClick, WorkspaceActive } from '@lengmoxxl/sdk';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { bindKeys, pressIn } from '@lengmoxxl/sdk/keys';
import type { Commit, Comparison, DiffUpdate, Font, GitFile, History, Overview, OverviewRead, Settings, Stage } from './shared';
import './style.css';

export const title = 'Git';
let font: Font;
let activeWorkspaceId: string | undefined;
const stages: Record<Stage, string> = { conflicted: '冲突', staged: '已暂存', unstaged: '未暂存', untracked: '未跟踪' };

// The page's layout is a habit of the reader rather than of a repository, so one store holds it for every workspace: a
// width or a folded section changed in one Git tab is drawn by the others as well, and outlives them.
type PageLayout = { railShown: boolean; railWidth: number; folded: Stage[]; wrap: boolean };
const layoutDefaults: PageLayout = { railShown: true, railWidth: 260, folded: [], wrap: false };
const layoutKey = 'git-layout';
const layoutListeners = new Set<() => void>();
let layoutHeld: PageLayout | undefined;
const readLayout = (): PageLayout => layoutHeld ??= (() => {
  try { return { ...layoutDefaults, ...JSON.parse(localStorage.getItem(layoutKey) ?? '{}') }; } catch { return layoutDefaults; }
})();
const writeLayout = (patch: Partial<PageLayout>) => {
  layoutHeld = { ...readLayout(), ...patch };
  localStorage.setItem(layoutKey, JSON.stringify(layoutHeld));
  for (const listener of layoutListeners) listener();
};
const watchLayout = (listener: () => void) => { layoutListeners.add(listener); return () => { layoutListeners.delete(listener); }; };

// A rail row is named by the key the cursor holds: the kind of row, then whatever names it.
const rowKey = {
  stage: (stage: Stage) => `stage:${stage}`,
  change: (stage: Stage, path: string) => `change:${stage}:${path}`,
  commit: (sha: string) => `commit:${sha}`,
  commitFile: (sha: string, path: string) => `commitfile:${sha}:${path}`,
};

// The mark a row draws while the keys hold it: an empty value the walk reads back off the page.
const mark = (cursor: string, row: string) => cursor === row ? '' : undefined;

// A repository root and a path inside it, as the machine's absolute path: '/' is the one root that adds nothing.
const absolute = (root: string, path: string) => `${root === '/' ? '' : root}/${path}`;

// Handing a file to the editor is one protocol: the click that names it, then the view that reads it.
const openInEditor = (context: UiContext, machine: WorkspaceActive['machine'], path: string, line?: number) => {
  void context.global.publish('onclick', { type: 'file', machine, path, line } satisfies FileClick);
  void context.global.publish('core:show-view', { plugin: 'editor' });
};

// The comparison as the resource the editor reads: git://<path>@<base>~<head>, the two sides named by revision or by
// the index/worktree tokens, with the old name a rename gives carried for the old side.
const comparisonUri = (root: string, comparison: Comparison, deleted: boolean): string => {
  const path = absolute(root, comparison.path);
  const old = comparison.oldPath ? `?old=${absolute(root, comparison.oldPath)}` : '';
  const pair = comparison.source === 'commit' ? `${comparison.rev}^~${comparison.rev}`
    : comparison.source === 'staged' ? 'HEAD~:index'
    : comparison.source === 'untracked' ? ':empty~:worktree'
    : comparison.source === 'conflicted' ? ':ours~:worktree'
    : `:index~${deleted ? ':empty' : ':worktree'}`;
  return `git://${path}@${pair}${old}`;
};

function FileRow({ file, row, cursor, select }: { file: GitFile; row: string; cursor: string; select: () => void }) {
  const cut = file.path.lastIndexOf('/');
  return <button className="git-file" data-row={row} data-path={file.path} data-cursor={mark(cursor, row)} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path} onClick={select}>
    <span className={`git-status git-status-${file.status}`}>{file.status}</span>
    <span className="git-path">{cut < 0 ? file.path : <>
      <span className="git-dir">{file.path.slice(0, cut + 1)}</span><span>{file.path.slice(cut + 1)}</span>
    </>}</span>
  </button>;
}

function CommitRow({ commit, context, terminal, root, selected, cursor, toggle, select }: {
  commit: Commit; context: UiContext; terminal: WorkspaceActive; root: string; selected: boolean; cursor: string;
  toggle: () => void; select: (comparison: Comparison) => void;
}) {
  const row = rowKey.commit(commit.sha);
  const [files, setFiles] = useState<GitFile[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!selected || files) return;
    let alive = true;
    setError('');
    void context.ui.request<GitFile[]>('files', { terminal, root, rev: commit.sha }).then(value => { if (alive) setFiles(value); })
      .catch((error: Error) => { if (alive) { setError(error.message); context.notify.error(error.message); } });
    return () => { alive = false; };
  }, [selected, context, terminal, root, commit.sha, files]);
  const [tip, setTip] = useState<{ top: number; left: number }>();
  const tipElement = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = tipElement.current;
    if (!tip || !node) return;
    node.style.left = `${Math.max(8, Math.min(tip.left, window.innerWidth - node.offsetWidth - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(tip.top, window.innerHeight - node.offsetHeight - 8))}px`;
  }, [tip]);
  return <>
    <div onMouseLeave={() => setTip(undefined)}>
      <button className="git-commit-row" data-row={row} data-cursor={mark(cursor, row)} aria-expanded={selected} onClick={toggle} onMouseEnter={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setTip({ top: rect.top, left: rect.right + 8 });
      }}>
        <span>{selected ? '▾' : '▸'}</span>
        <span className="git-subject">{commit.subject}</span>
      </button>
      {tip && <div className="git-tip" ref={tipElement}>
        <div><b>{commit.subject}</b></div>
        <div className="mono">{commit.sha}</div>
        <div>{commit.author} · {new Date(commit.time * 1000).toLocaleString()}</div>
        <div>{commit.refs.map(ref => ref.replace(/refs\/(heads|remotes|tags)\//g, '')).join(' · ') || '没有引用'}</div>
      </div>}
    </div>
    {selected && <div className="git-commit-files" data-commit={row}>
      {!files ? <div className="git-note">{error ? '读取失败，重新展开重试' : '正在读取…'}</div>
        : files.length ? files.map(file => <FileRow key={file.path} file={file} row={rowKey.commitFile(commit.sha, file.path)} cursor={cursor} select={() => select({ ...file, source: 'commit', rev: commit.sha })} />)
        : <div className="git-note">没有文件改动</div>}
    </div>}
  </>;
}

// How long an open page waits between two reads of the repository, when `autoRefresh` is on.
const pollMilliseconds = 3000;

const patchMarks = {
  add: Decoration.line({ class: 'git-diff-line add' }),
  del: Decoration.line({ class: 'git-diff-line del' }),
  ctx: Decoration.line({ class: 'git-diff-line ctx' }),
  hunk: Decoration.line({ class: 'git-diff-line hunk' }),
  meta: Decoration.line({ class: 'git-diff-line meta' }),
};

function indexPatch(doc: Text) {
  const marks = [];
  const jumpLines: Array<number | undefined> = [];
  let next: number | undefined;
  let deleted = false, created = false;
  for (let number = 1; number <= doc.lines; number++) {
    const { text, from } = doc.line(number);
    let kind: keyof typeof patchMarks = 'meta';
    if (text.startsWith('diff ')) next = undefined;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      const [, newStart, newCount] = hunk;
      // An empty range starts at the line before the deletion.
      next = Number(newStart) + (newCount === '0' ? 1 : 0);
      kind = 'hunk';
      jumpLines[number] = next;
    } else if (next !== undefined) {
      if (text.startsWith('-')) {
        kind = 'del';
        jumpLines[number] = next;
      } else if (text.startsWith('+') || text.startsWith(' ') || text === '') {
        kind = text.startsWith('+') ? 'add' : 'ctx';
        jumpLines[number] = next++;
      }
    } else {
      deleted ||= text.startsWith('deleted file mode ');
      created ||= text.startsWith('new file mode ');
    }
    marks.push(patchMarks[kind].range(from));
  }
  return { marks: Decoration.set(marks), jumpLines, deleted: deleted && !created };
}

const patchIndex = StateField.define<ReturnType<typeof indexPatch>>({
  create: state => indexPatch(state.doc),
  update: (index, transaction) => transaction.docChanged ? indexPatch(transaction.newDoc) : index,
  provide: field => EditorView.decorations.from(field, index => index.marks),
});

type PatchTarget = 'diff' | 'file';
const patchActions = new WeakMap<EditorView, (target: PatchTarget) => void>();
for (const [keys, target] of [['gd', 'diff'], ['gf', 'file']] as const) {
  const name = 'wangcai-git-patch-' + target;
  Vim.defineAction(name, cm => { patchActions.get((cm as { cm6: EditorView }).cm6)?.(target); });
  Vim.mapCommand(keys, 'action', name, {}, { context: 'normal' });
}

const patchTheme = EditorView.theme({
  '&': { height: '100%' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit' },
  '.cm-line': { padding: '0 8px', position: 'relative' },
  // CodeMirror draws the selection behind the line text, so paint the row below it.
  '.cm-line::before': { content: '""', position: 'absolute', inset: 0, zIndex: -10, pointerEvents: 'none', backgroundColor: 'var(--git-patch-line-background, transparent)' },
  '&.cm-editor.cm-focused .cm-fat-cursor': { backgroundColor: 'var(--wc-cursor)' },
  '&.cm-editor:not(.cm-focused) .cm-fat-cursor': { outlineColor: 'var(--wc-cursor)' },
  '&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--wc-selection)' },
  '.cm-panels-bottom': { backgroundColor: 'var(--wc-surface)', color: 'var(--wc-foreground)', borderTop: '1px solid var(--wc-border)' },
  '.cm-vim-panel input': { color: 'inherit', caretColor: 'var(--wc-cursor)' },
});

function updatePatch(view: EditorView, patch: string) {
  const { state } = view;
  const text = patch.replace(/\n$/, '');
  const previous = state.doc.toString();
  if (text === previous) return;
  const doc = state.toText(text);
  const offset = (pos: number) => {
    const old = state.doc.lineAt(pos);
    const line = doc.line(Math.min(old.number, doc.lines));
    return Math.min(line.to, line.from + pos - old.from);
  };
  const { ranges, mainIndex } = state.selection;
  const selection = EditorSelection.create(ranges.map(range => EditorSelection.range(offset(range.anchor), offset(range.head))), mainIndex);
  // Leave the unchanged ends in place so CodeMirror can anchor its viewport through a refresh.
  let from = 0, to = previous.length, end = text.length;
  while (from < to && from < end && previous[from] === text[from]) from++;
  while (to > from && end > from && previous[to - 1] === text[end - 1]) { to--; end--; }
  view.dispatch({ changes: { from, to, insert: text.slice(from, end) }, selection });
}

type PatchNotice = { empty?: boolean; error?: string; watchError?: string };
const hasCurrentPatch = ({ empty, error }: PatchNotice) => empty !== undefined && !error;

function DiffPreview({ context, machine, root, comparison }: { context: UiContext; machine: WorkspaceActive['machine']; root: string; comparison: Comparison }) {
  const [notice, setNotice] = useState<PatchNotice>({});
  const { empty, error, watchError } = notice;
  const element = useRef<HTMLDivElement>(null);
  const openTarget = useRef<(target: PatchTarget) => void>(undefined);
  useLayoutEffect(() => {
    const file = absolute(root, comparison.path);
    const wrapping = new Compartment();
    const noWrapping: [] = [];
    const wrappingExtension = () => readLayout().wrap ? EditorView.lineWrapping : noWrapping;
    const view = new EditorView({ parent: element.current!, extensions: [
      vim(), drawSelection(), patchIndex, patchTheme, wrapping.of(wrappingExtension()),
      EditorState.readOnly.of(true), EditorState.allowMultipleSelections.of(true), EditorState.lineSeparator.of('\n'),
      EditorView.editable.of(false), EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': 'Git 补丁' }),
    ] });
    const offLayout = watchLayout(() => {
      const extension = wrappingExtension();
      if (extension !== wrapping.get(view.state)) view.dispatch({ effects: wrapping.reconfigure(extension) });
    });
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(focused.tagName))) {
      view.focus();
    }
    let current: PatchNotice = {};
    setNotice(current);
    const report = (change: PatchNotice) => {
      current = { ...current, ...change };
      setNotice(current);
    };
    const open = (target: PatchTarget) => {
      const { doc, selection } = view.state;
      const { jumpLines, deleted } = view.state.field(patchIndex);
      const patchAvailable = hasCurrentPatch(current);
      const line = patchAvailable ? jumpLines[doc.lineAt(selection.main.head).number] : undefined;
      if (target === 'file') openInEditor(context, machine, file, comparison.source === 'staged' ? undefined : line);
      else if (patchAvailable) openInEditor(context, machine, comparisonUri(root, comparison, deleted), line);
    };
    patchActions.set(view, open);
    openTarget.current = open;
    const pane = view.dom.closest('.git-diff');
    const offOpenFile = context.global.subscribe('git:open-file', () => {
      if (pane?.contains(document.activeElement) && pane.checkVisibility()) open('file');
    });
    let alive = true;
    const id = crypto.randomUUID();
    const off = context.ui.subscribe<DiffUpdate>('diff-updated', update => {
      if (!alive || update.id !== id) return;
      if (update.watchError && update.watchError !== current.watchError) context.notify.error(`无法监听改动：${update.watchError}`);
      if (update.patch !== undefined) {
        updatePatch(view, update.patch);
        report({ empty: !update.patch, error: undefined, watchError: update.watchError });
      } else {
        if (update.error && update.error !== current.error) context.notify.error(update.error);
        report({ error: update.error ?? current.error, watchError: update.watchError });
      }
    });
    void context.ui.request('open-diff', { id, machine, root, comparison }).catch(problem => {
      if (alive) { report({ error: problem.message }); context.notify.error(problem.message); }
    });
    return () => {
      alive = false;
      off();
      offLayout();
      offOpenFile();
      openTarget.current = undefined;
      patchActions.delete(view);
      view.destroy();
      void context.ui.request('close-diff', id).catch(() => undefined);
    };
  }, [context, machine, root, comparison]);
  return <div className="git-diff">
    <div className="git-diff-head">
      <span className="git-diff-path" title={comparison.oldPath ? comparison.oldPath + ' → ' + comparison.path : comparison.path}>{comparison.path}</span>
      <button className="git-icon" aria-label="打开对比" title="打开对比" disabled={!hasCurrentPatch(notice)} onClick={() => openTarget.current?.('diff')}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 7.5h4m-2-2v4m-2 2h4"/></svg>
      </button>
      <button className="git-icon" aria-label="打开文件" title="打开文件" onClick={() => openTarget.current?.('file')}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 8.5h5m-5 2.5h5"/></svg>
      </button>
    </div>
    {empty === undefined ? <div className="git-note">{error ? '读取失败，重新选择文件重试' : '正在读取…'}</div>
      : (error || watchError) ? <div className="git-note" role="status">{error ? '读取失败，重新选择文件重试' : '无法监听改动，内容可能过期'}</div>
      : empty ? <div className="git-note">无改动</div> : null}
    <div className="git-patch-buffer" ref={element} />
  </div>;
}

function Repository({ context, terminal, activation, autoRefresh }: { context: UiContext; terminal: WorkspaceActive; activation: number; autoRefresh: boolean }) {
  const [overview, setOverview] = useState<Overview>();
  const [outside, setOutside] = useState(false);
  const [error, setError] = useState('');
  const [toolbarRead, setToolbarRead] = useState(0);
  const [loading, setLoading] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const { railShown, railWidth, folded, wrap } = useSyncExternalStore(watchLayout, readLayout);
  // Whether the keys slid the hidden list out, as the pointer does: the slide goes away with the file it chose.
  const [railPeek, setRailPeek] = useState(false);
  // The row the rail's keys hold, named by the row's own key, so a read that redraws the list leaves it on that row.
  const [cursor, setCursor] = useState('');
  // The preview selection is independent of the row holding keyboard focus.
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const lastPane = useRef<'history' | 'patch'>('history');
  const drag = useRef<{ origin: number; width: number }>(undefined);
  const railMinimum = 180;
  const railMaximum = Math.round((body.current?.clientWidth ?? 0) * 0.7);
  const clampWidth = (requested: number) => Math.round(Math.max(railMinimum, Math.min(railMaximum, requested)));
  const generation = useRef(0);
  const repositoryRoot = useRef('');
  const busy = useRef(false); // a poll skips the read in flight instead of piling up
  const lastRead = useRef(''); // what the last read found, as the text the next one is compared against
  const paging = useRef(false);
  useEffect(() => {
    const current = ++generation.current;
    setLoading(true); paging.current = false; setError('');
    // A poll that keeps finding the same failure reports it once, not once per poll.
    let reported = '';
    const fail = (message: string) => {
      setError(message);
      if (reported !== message) context.notify.error(message);
      reported = message;
    };
    // The page follows the machine by asking git for the repository again: the index holds each file's stat data, so a
    // repeated status reads what changed instead of the whole tree. A read that finds the repository the last one did
    // is left alone, so a poll of an unchanged tree redraws nothing.
    const read = (forced: boolean) => {
      if (!forced && busy.current) return;
      busy.current = true;
      void context.ui.request<OverviewRead>('overview', { terminal }).then(value => {
        if (current !== generation.current) return;
        if ('error' in value) {
          lastRead.current = '';
          setOverview(undefined);
          setOutside(false);
          fail(value.error);
          return;
        }
        if ('repository' in value) {
          lastRead.current = '';
          setOverview(undefined);
          setOutside(true);
          setError(''); reported = '';
          return;
        }
        setOutside(false); setError(''); reported = '';
        const text = JSON.stringify(value);
        if (!forced && text === lastRead.current) return;
        lastRead.current = text;
        if (repositoryRoot.current !== value.root) { setOpened(value.commits[0]?.sha ?? null); setComparison(null); }
        repositoryRoot.current = value.root;
        setOverview(value);
      }).catch((error: Error) => {
        if (current !== generation.current) return;
        fail(error.message);
      })
        .finally(() => {
          busy.current = false;
          if (forced && current === generation.current) setLoading(false);
        });
    };
    read(true);
    const timer = autoRefresh ? setInterval(() => read(false), pollMilliseconds) : undefined;
    return () => { clearInterval(timer); generation.current++; };
  }, [context, terminal, toolbarRead, activation, autoRefresh]);
  const loadOlder = () => {
    if (!overview?.hasMore || loading || paging.current) return;
    const current = generation.current;
    paging.current = true;
    void context.ui.request<History>('history', { terminal, root: overview.root, head: overview.head, skip: overview.commits.length }).then(value => {
      if (current === generation.current) setOverview(previous => ({ ...previous!, commits: [...previous!.commits, ...value.commits], hasMore: value.hasMore }));
    }).catch((error: Error) => { if (current === generation.current) { setError(error.message); context.notify.error(error.message); } })
      .finally(() => { paging.current = false; });
  };
  const endReached = (event: UIEvent<HTMLElement>) => {
    const rail = event.currentTarget;
    if (rail.scrollHeight - rail.scrollTop - rail.clientHeight <= 80) loadOlder();
  };
  const summaryOf = (details: Element) => details.querySelector<HTMLElement>('summary');
  // The rail's rows as the page draws them: a folded section keeps the summary that reopens it and loses the rows
  // under it, so one walk covers every row the keys can reach.
  const rows = () => [...(body.current?.querySelectorAll<HTMLElement>('.git-rail [data-row]') ?? [])]
    .filter((row) => {
      const closed = row.closest('details:not([open])');
      return !closed || row === summaryOf(closed);
    });
  // The row the keys hold takes the focus with the cursor, so a press that folds a section lands on something the keys read.
  const occupy = (row: HTMLElement) => { setCursor(row.dataset.row!); row.focus({ preventScroll: true }); row.scrollIntoView({ block: 'nearest' }); };
  const isHeld = (row: HTMLElement) => row.hasAttribute('data-cursor');
  const heldRow = () => rows().find(isHeld);
  const step = (delta: number) => {
    const list = rows();
    if (!list.length) return;
    const at = list.findIndex(isHeld);
    // A list the cursor is not in yet is entered at its top, whichever way the key walks.
    occupy(list[at < 0 ? 0 : Math.min(list.length - 1, Math.max(0, at + delta))]);
  };
  const jump = (to: 'first' | 'last') => {
    const list = rows();
    if (list.length) occupy(list[to === 'first' ? 0 : list.length - 1]);
  };
  const foldTo = (details: HTMLDetailsElement, closed: boolean) => {
    const stage = details.dataset.stage as Stage;
    writeLayout({ folded: closed ? (folded.includes(stage) ? folded : [...folded, stage]) : folded.filter((one) => one !== stage) });
  };
  const focusPatch = () => body.current?.querySelector<HTMLElement>('.git-diff .cm-content')?.focus({ preventScroll: true });
  const show = (next: Comparison) => {
    setRailPeek(false);
    setComparison(current => current && current.path === next.path && current.oldPath === next.oldPath &&
      (current.source === 'commit' ? next.source === 'commit' && current.rev === next.rev : current.source === next.source)
      ? current : next);
    if (!railShown) requestAnimationFrame(focusPatch);
  };
  // leader gf opens the held file as a normal editable view rather than a comparison: the worktree file itself.
  const openHeldFile = () => {
    const path = heldRow()?.dataset.path;
    if (!path || !overview) return;
    setRailPeek(false);
    openInEditor(context, terminal.machine, absolute(overview.root, path));
  };
  const into = () => {
    const row = heldRow();
    row?.click();
    // A file row opens the patch and hands it the keys once the click settles; a commit or section row only toggles its list.
    if (row?.dataset.path && railShown) requestAnimationFrame(focusPatch);
  };
  const out = () => {
    const row = heldRow();
    if (!row) return;
    // Closing fires on what is open: a row inside a section closes it through its summary, a commit's file closes the
    // commit row its list names, and a commit row itself says it is open through aria-expanded.
    const details = row.closest('details');
    if (details) {
      if (details.open) summaryOf(details)!.click();
      return;
    }
    const list = row.closest<HTMLElement>('.git-commit-files');
    const commit = list && rows().find((one) => one.dataset.row === list.dataset.commit);
    if (commit) { commit.click(); occupy(commit); }
    else if (row.getAttribute('aria-expanded') === 'true') row.click();
  };
  // The row the keys land on when they come back to the list: the one they were on, or the list's top.
  const seatRow = () => {
    const row = heldRow() ?? rows()[0];
    if (row) occupy(row);
  };
  const leaveDiff = () => {
    if (!railShown && !railPeek) return setRailPeek(true);
    seatRow();
  };
  useEffect(() => { if (railPeek) seatRow(); }, [railPeek]);
  const shown = () => Boolean(body.current?.checkVisibility());
  // Ctrl+Shift+l enters the held file's patch, or toggles a commit/section row's list; Ctrl+Shift+h lands the keys back on the list.
  useEffect(() => {
    const backToRail = context.global.subscribe('git:focus-rail', () => { if (shown()) leaveDiff(); });
    const intoDiff = context.global.subscribe('git:focus-diff', () => { if (shown()) into(); });
    const openFile = context.global.subscribe('git:open-file', () => {
      const active = document.activeElement;
      if (active?.closest('.git-rail') && body.current?.contains(active) && shown()) openHeldFile();
    });
    return () => { backToRail(); intoDiff(); openFile(); };
  }, [context, overview?.root, terminal.machine, railShown, railPeek]);
  // The rail answers the keys the way a vim list does. The width handle reads its own keys, so a press made in it is
  // not a press for the rail.
  useEffect(() => {
    const panel = body.current?.closest<HTMLElement>('.sidebar-panel');
    if (!panel) return;
    const regain = () => {
      const patch = lastPane.current === 'patch' ? panel.querySelector<HTMLElement>('.git-diff .cm-content') : null;
      if (patch) patch.focus({ preventScroll: true }); else seatRow();
    };
    const notePane = (event: FocusEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('.git-diff')) lastPane.current = 'patch';
      else if (target.closest('.git-rail')) lastPane.current = 'history';
    };
    panel.addEventListener('wangcai:shown', regain);
    panel.addEventListener('focusin', notePane);
    const unbind = bindKeys(panel, [
      { keys: 'j', run: () => step(1) },
      { keys: '<Down>', run: () => step(1) },
      { keys: 'k', run: () => step(-1) },
      { keys: '<Up>', run: () => step(-1) },
      { keys: 'G', run: () => jump('last') },
      { keys: 'gg', run: () => jump('first') },
      { keys: 'l', run: into },
      { keys: '<Right>', run: into },
      { keys: '<Enter>', run: into },
      { keys: 'h', run: out },
      { keys: '<Left>', run: out },
    ], {
      ignore: (event) => pressIn(event, '.git-divider, .git-diff') || (event.key === 'Enter' && pressIn(event, '.git-toolbar button')),
    });
    return () => { panel.removeEventListener('wangcai:shown', regain); panel.removeEventListener('focusin', notePane); unbind(); };
  });
  return <section className="git-page" aria-label="Git history">
    <header className="git-toolbar">
      <span className="git-branch" title={overview?.upstream}>{overview?.branch}
        {overview?.ahead ? <b> ↑{overview.ahead}</b> : null}{overview?.behind ? <i> ↓{overview.behind}</i> : null}</span>
      <span className="git-spacer" />
      <button className="git-icon" aria-label="长行折行" title="长行折行" aria-pressed={wrap} onClick={() => writeLayout({ wrap: !readLayout().wrap })}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11M2.5 6.5h8a3 3 0 0 1 0 6h-3m2-2-2 2 2 2M2.5 9.5h2"/></svg>
      </button>
      <button className="git-icon" aria-label="切换 Git 列表" aria-pressed={railShown} onClick={() => { setRailPeek(false); writeLayout({ railShown: !railShown }); }}>
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11v9h-11zM6 3.5v9"/></svg>
      </button>
      <button className="git-icon" aria-label="刷新 Git" disabled={loading} onClick={() => setToolbarRead(value => value + 1)}>
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6.2A5 5 0 1 0 13 9"/><path d="M13.2 3v3.4h-3.4"/></svg>
      </button>
    </header>
    {overview && error && <div className="git-note" role="status">读取失败，点击刷新重试</div>}
    {!overview ? <div className="git-note">{error ? '读取失败，点击刷新重试' : outside ? '当前目录不是 Git 仓库' : '正在读取 Git…'}</div>
      : <div className="git-body" ref={body} data-rail={railShown ? 'shown' : 'hidden'} data-peek={railPeek ? '' : undefined} style={{ '--rail-width': `${railWidth}px` } as CSSProperties}>
        <div className="git-rail-wrap">
          <nav className="git-rail" aria-label="Git 改动与历史" onScroll={endReached} onWheel={endReached}
            onClick={(event) => {
              const row = (event.target as HTMLElement).closest<HTMLElement>('[data-row]');
              if (row) occupy(row);
            }}>
            {!overview.changes.length && <div className="git-note">工作区干净</div>}
            {(Object.entries(stages) as [Stage, string][]).map(([stage, label]) => {
              const files = overview.changes.filter(file => file.stage === stage);
              const row = rowKey.stage(stage);
              return files.length > 0 && <details key={stage} data-stage={stage} open={!folded.includes(stage)}
                onToggle={(event) => foldTo(event.currentTarget, !event.currentTarget.open)}>
                <summary data-row={row} data-cursor={mark(cursor, row)}>{label} <small>{files.length}</small></summary>
                {files.map(file => <FileRow key={file.path} file={file} row={rowKey.change(stage, file.path)} cursor={cursor} select={() => show({ ...file, source: stage })} />)}
              </details>;
            })}
            {overview.truncated && <div className="git-note">仅显示前 1000 项改动</div>}
            <div className="git-gap" />
            <div className="git-history">
              {overview.commits.map(commit => <CommitRow key={`${overview.root}:${commit.sha}`} commit={commit} context={context} terminal={terminal} root={overview.root}
                cursor={cursor} selected={opened === commit.sha} toggle={() => setOpened(opened === commit.sha ? null : commit.sha)} select={show} />)}
              {!overview.commits.length && <div className="git-note">暂无提交</div>}
            </div>
          </nav>
          <div className="git-divider" role="separator" aria-orientation="vertical" aria-label="调整 Git 列表宽度" tabIndex={0}
            aria-valuenow={railWidth} aria-valuemin={railMinimum} aria-valuemax={railMaximum}
            onPointerDown={(event) => { event.preventDefault(); drag.current = { origin: event.clientX, width: railWidth }; event.currentTarget.setPointerCapture(event.pointerId); }}
            onPointerMove={(event) => { if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) writeLayout({ railWidth: clampWidth(drag.current.width + event.clientX - drag.current.origin) }); }}
            onPointerUp={(event) => { drag.current = undefined; if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
            onKeyDown={(event) => { if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; event.preventDefault(); writeLayout({ railWidth: clampWidth(railWidth + (event.key === 'ArrowRight' ? 20 : -20)) }); }} />
        </div>
        <div className="git-board">
          {comparison
            ? <DiffPreview context={context} machine={terminal.machine} root={overview.root} comparison={comparison} />
            : <div className="git-note">选择文件查看改动</div>}
        </div>
      </div>}
  </section>;
}

function GitView({ context, activation, workspaceId, autoRefresh }: { context: UiContext; activation: number; workspaceId?: string; autoRefresh: boolean }) {
  const [terminal, setTerminal] = useState<WorkspaceActive | null>(null);
  useEffect(() => {
    const off = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
      if (workspaceId !== undefined && value !== null && value.workspaceId !== workspaceId) return;
      setTerminal(previous => {
        if (JSON.stringify(previous) === JSON.stringify(value)) return previous;
        if (previous && value && JSON.stringify(previous.machine) === JSON.stringify(value.machine)) return { ...value, machine: previous.machine };
        return value;
      });
    });
    void context.global.publish('workspace:query', null);
    return off;
  }, [context, activation, workspaceId]);
  if (!terminal) return <div className="git-note">请选择一个已连接的终端</div>;
  // The page follows a session, not everything the workspace reports about it: a shell that retitles its workspace
  // does not move the page to another one.
  const session = `${terminal.machine.id}|${terminal.machine.host ?? ''}|${terminal.sessionId}`;
  return <Repository key={session} context={context} terminal={terminal} activation={activation} autoRefresh={autoRefresh} />;
}

export function open(context: UiContext, record?: TabRecord) {
  const workspaceId = record?.workspaceId ?? activeWorkspaceId;
  const profile: Settings = context.host.config;
  context.host.tabs({ id: 'history', title: 'Git', workspaceId, mount(container: HTMLElement) {
    container.style.fontFamily = font.family;
    const root = createRoot(container);
    let activation = 0;
    return { onSelect: () => root.render(<GitView context={context} activation={++activation} workspaceId={workspaceId} autoRefresh={profile.autoRefresh} />), dispose: () => root.unmount() };
  } });
}

export async function mount(_container: HTMLElement, context: UiContext) {
  const profile: Settings = context.host.config;
  font = profile.font;
  const offActive = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => { activeWorkspaceId = value?.workspaceId; });
  void context.global.publish('workspace:query', null);
  return () => { offActive(); };
}
