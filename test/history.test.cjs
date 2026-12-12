const assert = require('node:assert/strict');
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { openGit } = require('./git-ui.cjs');

test('a late page from the previous HEAD cannot join or finish the new history', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'wangcai-git-history-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ['ui.js', 'ui.css']) copyFileSync(join(__dirname, '..', file), join(directory, file));
  // The real Git rail is driven by a provider that can hold the next page across a status poll.
  writeFileSync(join(directory, 'main.cjs'), `
exports.config = { autoRefresh: { type: 'boolean', default: true }, font: { family: { type: 'string', default: 'monospace' } } };
exports.activate = ({ ui, global }) => {
  const active = () => global.publish('workspace:active', { workspaceId: 'w', machine: { id: 'local' }, sessionId: 's', name: 'test' });
  ui.handle('workspaces', () => [{ id: 'w', label: 'Test', machine: 'local', running: true }]);
  ui.handle('workspace-select', active);
  global.subscribe('workspace:query', active);
  const commit = sha => ({ sha, subject: sha, author: 'user', refs: [], time: 1 });
  let head = 'first';
  let release;
  ui.handle('overview', () => ({ root: '/repo', head, commits: [commit(head)], changes: [], hasMore: true }));
  ui.handle('files', () => []);
  ui.handle('history', ({ head }) => {
    const next = { commits: [commit(head + '-older')], hasMore: false };
    if (head === 'second') return next;
    return new Promise(resolve => { release = () => resolve(next); });
  });
  ui.handle('switch', () => { if (!release) return false; head = 'second'; return true; });
  ui.handle('release', () => release());
};
`);
  await withWindow('wangcai-history-poll', { workspaces: [{ id: 'git', directory }] }, async ({ page, errors }) => {
    await page.locator('.workspace[data-workspace=w]').waitFor();
    await openGit(page);
    const request = method => page.evaluate(name => window.wangcai.call('request', 'git', name), method);
    const more = () => page.locator('.git-rail').dispatchEvent('wheel');
    const subjects = page.locator('.git-subject');
    await subjects.filter({ hasText: 'first' }).waitFor();
    await more();
    await until(() => request('switch'));
    await subjects.filter({ hasText: 'second' }).waitFor();
    await request('release');
    await more();
    await subjects.nth(1).waitFor();
    assert.deepEqual(await subjects.allTextContents(), ['second', 'second-older']);
    assert.deepEqual(errors, []);
  });
});
