const assert = require('node:assert/strict');
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { withWindow } = require('@lengmoxxl/wangcai-testkit');
const { openGit } = require('./git-ui.cjs');

test('an unchanged poll leaves the page in place and a change updates only what changed', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'wangcai-git-refresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ['ui.js', 'ui.css']) copyFileSync(join(__dirname, '..', file), join(directory, file));
  writeFileSync(join(directory, 'main.cjs'), `
exports.config = { autoRefresh: { type: 'boolean', default: true }, font: { family: { type: 'string', default: 'monospace' } } };
exports.activate = ({ ui, global }) => {
  const active = () => global.publish('workspace:active', { workspaceId: 'w', machine: { id: 'local' }, sessionId: 's', name: 'test' });
  ui.handle('workspaces', () => [{ id: 'w', label: 'Test', machine: 'local', running: true }]);
  ui.handle('workspace-select', active);
  global.subscribe('workspace:query', active);
  const commit = (sha, subject) => ({ sha, subject, author: 'user', refs: [], time: 1 });
  const first = commit('first', 'first commit');
  const second = commit('second', 'second commit');
  let state = {
    root: '/repo', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: second.sha,
    changes: [{ path: 'a.ts', status: 'M', stage: 'unstaged' }],
    commits: [second, first], hasMore: false, truncated: false,
  };
  let filesCalls = 0;
  ui.handle('overview', () => JSON.parse(JSON.stringify(state)));
  ui.handle('files', () => { filesCalls += 1; return [{ path: 'a.ts', status: 'M' }]; });
  ui.handle('stats', () => ({ filesCalls }));
  ui.handle('mutate', () => {
    const latest = commit('third', 'third commit');
    state = {
      ...state, head: latest.sha,
      changes: [...state.changes, { path: 'added.ts', status: '?', stage: 'untracked' }],
      commits: [latest, ...state.commits],
    };
  });
};
`);
  await withWindow('wangcai-refresh-poll', { workspaces: [{ id: 'git', directory }] }, async ({ page, errors }) => {
    const request = method => page.evaluate(name => window.wangcai.call('request', 'git', name), method);
    await page.locator('.workspace[data-workspace=w]').waitFor();
    await openGit(page);
    await page.locator('.git-file[data-row="change:unstaged:a.ts"]').waitFor();
    await page.locator('.git-commit-files .git-file[data-path="a.ts"]').waitFor();
    assert.equal((await request('stats')).filesCalls, 1, 'the first commit reads its files once');

    await page.evaluate(() => {
      const nodes = {
        file: document.querySelector('.git-file[data-row="change:unstaged:a.ts"]'),
        commit: document.querySelector('.git-commit-row[data-row="commit:second"]'),
        commitFiles: document.querySelector('.git-commit-files[data-commit="commit:second"]'),
        summary: document.querySelector('details[data-stage="unstaged"] summary'),
      };
      nodes.summary.focus();
      window.__nodes = nodes;
      window.__mutations = [];
      new MutationObserver(records => {
        for (const record of records) {
          window.__mutations.push({ type: record.type, target: record.target.nodeName });
        }
      }).observe(document.querySelector('.git-page'), {
        subtree: true, childList: true, attributes: true, characterData: true,
      });
    });

    // A poll with the same overview, even from a fresh object, must not touch the DOM.
    await page.waitForTimeout(3500);
    assert.deepEqual(await page.evaluate(() => window.__mutations), []);
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.git-rail summary')?.textContent), '未暂存 1');

    await request('mutate');
    await page.locator('.git-file[data-row="change:untracked:added.ts"]').waitFor();
    await page.locator('.git-commit-row[data-row="commit:third"]').waitFor();
    assert.deepEqual(await page.evaluate(() => ({
      file: document.querySelector('.git-file[data-row="change:unstaged:a.ts"]') === window.__nodes.file,
      commit: document.querySelector('.git-commit-row[data-row="commit:second"]') === window.__nodes.commit,
      commitFiles: document.querySelector('.git-commit-files[data-commit="commit:second"]') === window.__nodes.commitFiles,
      focused: document.activeElement === window.__nodes.summary,
    })), { file: true, commit: true, commitFiles: true, focused: true }, 'existing rows and the open commit update in place');
    assert.equal((await request('stats')).filesCalls, 1, 'an expanded commit does not read its files again');
    const mutations = await page.evaluate(() => { const all = window.__mutations; window.__mutations = []; return all; });
    assert.ok(mutations.length > 0 && mutations.every(mutation => mutation.type === 'childList'), 'mutations only add the new rows');
    await page.waitForTimeout(3500);
    assert.deepEqual(await page.evaluate(() => window.__mutations), [], 'the changed overview settles without another redraw');
    assert.deepEqual(errors, []);
  });
});
