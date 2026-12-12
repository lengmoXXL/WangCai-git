const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { until, withHome } = require('@lengmoxxl/wangcai-testkit');
const { openGit } = require('./git-ui.cjs');

test('gd opens the patch comparison and gf opens the worktree file in the editor', { timeout: 180000 }, async () => {
  const provider = mkdtempSync(join(tmpdir(), 'wangcai-git-editor-workspace-'));
  try {
    const lists = {
      workspaces: [{ id: 'patch-workspace', directory: provider }],
      tabs: [{ id: 'git', directory: resolve(__dirname, '..') }, { id: 'editor', directory: resolve(__dirname, '../../WangCai-editor') }],
    };
    await withHome('wangcai-git-editor', lists, async ({ home, env, open }) => {
      const repo = join(home, 'repo');
      mkdirSync(repo);
      const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Demo');
      git('config', 'user.email', 'demo@local');
      const file = join(repo, 'app.ts');
      const merged = join(repo, 'merged.ts');
      writeFileSync(file, "const greet = 'hi';\n");
      writeFileSync(merged, 'first\nsecond\nbefore merge\n');
      git('add', '.');
      git('commit', '-qm', 'initial');
      git('checkout', '-qb', 'topic');
      writeFileSync(merged, 'first\nsecond\nafter merge\n');
      git('commit', '-qam', 'topic change');
      git('checkout', '-q', 'main');
      git('merge', '--no-ff', '-qm', 'merge topic', 'topic');
      writeFileSync(file, "const greet = 'hello';\n");
      writeFileSync(merged, 'inserted locally\nfirst\nsecond\nafter merge\n');

      writeFileSync(join(provider, 'main.cjs'), `exports.activate = ({ ui, global }) => {
        ui.handle('cwd', () => ${JSON.stringify(repo)});
        ui.handle('workspaces', () => [{ id: 'test', label: 'Patch test', machine: 'local', running: true }]);
        const publish = () => global.publish('workspace:active', {
          workspaceId: 'test', sessionId: 'test', machine: { id: 'local', name: 'local' }, name: 'Patch test'
        });
        ui.handle('workspace-select', publish);
        global.subscribe('workspace:query', publish);
      };`);

      const { page } = await open();
      await page.locator('.workspaces').getByText('Patch test').waitFor();
      await openGit(page);
      await page.locator('.git-file[data-row="change:unstaged:app.ts"]').click();
      const buffer = page.locator('.git-diff .cm-content');
      const header = page.locator('.git-diff-head');
      const openDiff = header.getByRole('button', { name: '打开对比', exact: true });
      const openFile = header.getByRole('button', { name: '打开文件', exact: true });
      await openDiff.locator('svg').waitFor();
      await openFile.locator('svg').waitFor();
      assert.equal(await header.innerText(), 'app.ts');
      const hunk = page.locator('.git-diff-line.hunk').first();
      await hunk.click();
      await page.keyboard.press('Control+Shift+H');
      await until(() => page.evaluate(() => document.activeElement?.closest('.git-rail') !== null));
      await page.keyboard.press('l');
      await until(() => buffer.evaluate(el => el === document.activeElement));
      const caretIsOn = (line) => line.evaluate(el => el.contains(document.getSelection()?.focusNode));
      assert.ok(await caretIsOn(hunk), 'returning from the rail keeps the patch caret');
      await page.keyboard.type('gd');

      const gear = page.getByRole('button', { name: '差异设置' });
      await gear.click();
      const reading = page.locator('.code-menu button').filter({ hasText: /^阅读方式/ });
      for (let at = 0; at < 3 && (await reading.innerText()) !== '阅读方式：双栏'; at += 1) await reading.click();
      await page.keyboard.press('Escape');
      const diff = page.locator('.editor-diff .git-editor');
      await diff.locator('.cm-merge-a .cm-line').filter({ hasText: "const greet = 'hi';" }).waitFor();
      await diff.locator('.cm-merge-b .cm-line').filter({ hasText: "const greet = 'hello';" }).waitFor();

      const gitTab = page.locator('.sidebar-tab', { hasText: 'Git' });
      await gitTab.click();
      await until(() => buffer.evaluate(el => el === document.activeElement));
      await page.keyboard.type('gf');
      const worktree = page.locator('.editor-code .cm-line').filter({ hasText: "const greet = 'hello';" });
      await worktree.waitFor();

      await gitTab.click();
      await openDiff.click();
      await diff.locator('.cm-merge-a .cm-line').filter({ hasText: "const greet = 'hi';" }).waitFor();
      await diff.locator('.cm-merge-b .cm-line').filter({ hasText: "const greet = 'hello';" }).waitFor();
      await gitTab.click();
      await openFile.click();
      await worktree.waitFor();

      await gitTab.click();
      await page.locator('.git-rail summary').first().click();
      await page.locator('.sidebar-tab:not(:has-text("Git"))').first().click();
      await gitTab.click();
      await until(() => page.evaluate(() => document.activeElement?.closest('.git-rail') !== null));

      await page.locator('.git-commit-files .git-file[data-path="merged.ts"]').click();
      const removed = page.locator('.git-diff-line.del').getByText('-before merge', { exact: true });
      await page.locator('.git-diff-line.add').getByText('+after merge', { exact: true }).waitFor();
      assert.ok(await buffer.evaluate(el => el === document.activeElement), 'selecting a different patch hands the keys to it');
      await removed.click();
      await page.keyboard.type('gd');
      await diff.locator('.cm-merge-a .cm-line').filter({ hasText: 'before merge' }).waitFor();
      await until(() => caretIsOn(diff.locator('.cm-merge-b .cm-line').getByText('after merge', { exact: true })));

      await gitTab.click();
      await until(() => buffer.evaluate(el => el === document.activeElement));
      await page.keyboard.type('gf');
      await until(() => caretIsOn(page.locator('.editor-code .cm-line').getByText('second', { exact: true })));
    });
  } finally {
    rmSync(provider, { recursive: true });
  }
});
