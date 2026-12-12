import { useEffect, useReducer, useRef, useState } from 'react';
import type { WorkspaceActive } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { History, Overview, OverviewRead } from './shared';

export interface RepositoryProps {
  context: UiContext;
  terminal: WorkspaceActive;
  activation: number;
  autoRefresh: boolean;
}

export function useRepository({ context, terminal, activation, autoRefresh }: RepositoryProps, onRootChange: (first: string | null) => void) {
  // null means a successful read outside a repository. A rejected request keeps the existing view for retry.
  const [overview, setOverview] = useState<Overview | null>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const root = useRef('');
  const paging = useRef<Promise<History>>(undefined);

  useEffect(() => {
    let active = true;
    let reading = false;
    let firstPage = '';
    let reported = '';
    const fail = (message: string) => {
      setError(message);
      if (reported !== message) context.notify.error(message);
      reported = message;
    };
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
        reported = '';
        // Compare only the first page. An unchanged poll must leave any older pages the reader loaded in place.
        const text = JSON.stringify(value);
        if (text === firstPage) return;
        firstPage = text;
        paging.current = undefined;
        if ('repository' in value) {
          setOverview(null);
          return;
        }
        if (root.current !== value.root) onRootChange(value.commits[0]?.sha ?? null);
        root.current = value.root;
        setOverview(value);
      } catch (problem) {
        if (active) fail((problem as Error).message);
      } finally {
        reading = false;
        if (active) setLoading(false);
      }
    };
    setLoading(true);
    setError('');
    void read();
    const timer = autoRefresh ? setInterval(read, 3000) : undefined;
    return () => {
      active = false;
      clearInterval(timer);
      paging.current = undefined;
    };
  }, [context, terminal, activation, autoRefresh, revision, onRootChange]);

  const loadOlder = async () => {
    if (!overview?.hasMore || loading || paging.current) return;
    const page = context.ui.request<History>('history', {
      terminal, root: overview.root, head: overview.head, skip: overview.commits.length,
    });
    paging.current = page;
    try {
      const { commits, hasMore } = await page;
      // A poll or a manual refresh may have replaced the history while this page was in flight.
      if (paging.current === page) setOverview({ ...overview, commits: [...overview.commits, ...commits], hasMore });
    } catch (problem) {
      if (paging.current !== page) return;
      const message = (problem as Error).message;
      setError(message);
      context.notify.error(message);
    } finally {
      if (paging.current === page) paging.current = undefined;
    }
  };
  return { overview, loading, error, refresh, loadOlder };
}
