import { useEffect, useReducer, useRef, useState, type RefObject } from 'react';
import type { WorkspaceActive } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { History, Overview, OverviewRead } from './shared';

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
  const fail = (message: string) => {
    setError(message);
    if (reported.current !== message) context.notify.error(message);
    reported.current = message;
  };

  useEffect(() => {
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let firstPage = '';
    reported.current = '';
    const shown = () => Boolean(page.current?.checkVisibility());
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const value = await context.ui.request<OverviewRead>('overview', { terminal });
        if (!active) return;
        if ('error' in value) {
          firstPage = '';
          paging.current = undefined;
          setOverview(undefined);
          fail(value.error);
          return;
        }
        setError('');
        reported.current = '';
        // Compare only the first page. An unchanged poll must leave any older pages the reader loaded in place.
        const text = JSON.stringify(value);
        if (text === firstPage) return;
        firstPage = text;
        paging.current = undefined;
        if ('repository' in value) {
          setOverview(null);
          return;
        }
        if (root.current !== value.root) resetView(value.commits[0]?.sha ?? null);
        root.current = value.root;
        setOverview(value);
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
      setLoading(true);
      setError('');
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
        setError('');
        reported.current = '';
        setOverview({ ...overview, commits: [...overview.commits, ...commits], hasMore });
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
