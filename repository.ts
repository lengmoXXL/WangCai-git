import { useEffect, useReducer, useRef, useState, type RefObject } from 'react';
import type { WorkspaceActive } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { Change, Commit, History, Overview, OverviewRead } from './shared';

type OverviewReadState = { key: string; text: string };

const sameChange = (before: Change, after: Change) =>
  before.path === after.path && before.oldPath === after.oldPath &&
  before.status === after.status && before.stage === after.stage;
const sameCommit = (before: Commit, after: Commit) =>
  before.sha === after.sha && before.author === after.author && before.time === after.time &&
  before.subject === after.subject && before.refs.length === after.refs.length &&
  before.refs.every((ref, index) => ref === after.refs[index]);

// Keep the objects an unchanged row or commit already holds, so React can leave its DOM in place instead of redrawing
// the whole list when only one item changed.
function mergeList<T>(previous: T[] | undefined, next: T[], keyOf: (item: T) => string, same: (before: T, after: T) => boolean): T[] {
  if (!previous) return next;
  const byKey = new Map(previous.map(item => [keyOf(item), item]));
  const merged = next.map(item => {
    const old = byKey.get(keyOf(item));
    return old && same(old, item) ? old : item;
  });
  return merged.length === previous.length && merged.every((item, index) => item === previous[index]) ? previous : merged;
}

function mergeOverview(previous: Overview | null | undefined, next: Overview): Overview {
  if (!previous) return next;
  const changes = mergeList(previous.changes, next.changes, change => `${change.stage}\0${change.path}\0${change.oldPath ?? ''}`, sameChange);
  const commits = mergeList(previous.commits, next.commits, commit => commit.sha, sameCommit);
  if (
    previous.root === next.root && previous.branch === next.branch && previous.upstream === next.upstream &&
    previous.ahead === next.ahead && previous.behind === next.behind && previous.head === next.head &&
    previous.hasMore === next.hasMore && previous.truncated === next.truncated &&
    changes === previous.changes && commits === previous.commits
  ) return previous;
  return { ...next, changes, commits };
}

export interface RepositoryProps {
  context: UiContext;
  terminal: WorkspaceActive;
  activation: number;
  autoRefresh: boolean;
}

export function useRepository({ context, terminal, activation, autoRefresh }: RepositoryProps, resetView: (firstCommit: string | null) => void,
  page: RefObject<HTMLElement | null>) {
  // null means a successful read outside a repository. A rejected request keeps the existing view for retry.
  const [overview, setOverview] = useState<Overview | null>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const root = useRef('');
  const paging = useRef<Promise<History>>(undefined);
  const reported = useRef('');
  // The last successful answer belongs to the page, not to one polling effect: a tab becoming active or a manual
  // refresh repeats the read, and an unchanged answer must not redraw the page.
  const lastRead = useRef<OverviewReadState | undefined>(undefined);
  const fail = (message: string) => {
    setError(previous => previous === message ? previous : message);
    if (reported.current !== message) context.notify.error(message);
    reported.current = message;
  };

  useEffect(() => {
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    reported.current = '';
    const shown = () => Boolean(page.current?.checkVisibility());
    const key = `${terminal.workspaceId}\0${JSON.stringify(terminal.machine)}`;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const value = await context.ui.request<OverviewRead>('overview', { terminal });
        if (!active) return;
        if ('error' in value) {
          lastRead.current = undefined;
          paging.current = undefined;
          setOverview(previous => previous === undefined ? previous : undefined);
          fail(value.error);
          return;
        }
        setError(previous => previous === '' ? previous : '');
        reported.current = '';
        // Compare only the first page. An unchanged poll must leave any older pages the reader loaded in place.
        const text = JSON.stringify(value);
        if (lastRead.current?.key === key && lastRead.current.text === text) return;
        lastRead.current = { key, text };
        paging.current = undefined;
        if ('repository' in value) {
          setOverview(previous => previous === null ? previous : null);
          return;
        }
        if (root.current !== value.root) resetView(value.commits[0]?.sha ?? null);
        root.current = value.root;
        setOverview(previous => mergeOverview(previous, value));
      } catch (problem) {
        if (active) fail(String((problem as Error).message ?? problem));
      } finally {
        reading = false;
        if (active) setLoading(false);
      }
    };
    const schedule = () => {
      if (!active || !autoRefresh || !shown()) return;
      timer = setTimeout(async () => {
        if (!active || !shown()) return;
        await read();
        schedule();
      }, 3000);
    };
    if (shown()) {
      if (!lastRead.current) setLoading(true);
      setError(previous => previous === '' ? previous : '');
      void read().then(schedule);
    }
    return () => {
      active = false;
      clearTimeout(timer);
      paging.current = undefined;
    };
  }, [context, terminal, activation, autoRefresh, revision, resetView]);

  const loadOlder = async () => {
    if (!overview?.hasMore || loading || paging.current) return;
    const page = context.ui.request<History>('history', {
      terminal, root: overview.root, head: overview.head, skip: overview.commits.length,
    });
    paging.current = page;
    try {
      const { commits, hasMore } = await page;
      // A poll or a manual refresh may have replaced the history while this page was in flight.
      if (paging.current === page) {
        setError(previous => previous === '' ? previous : '');
        reported.current = '';
        setOverview(previous => previous ? { ...previous, commits: [...previous.commits, ...commits], hasMore } : previous);
      }
    } catch (problem) {
      if (paging.current !== page) return;
      fail(String((problem as Error).message ?? problem));
    } finally {
      if (paging.current === page) paging.current = undefined;
    }
  };
  return { overview, loading, error, refresh, loadOlder };
}
