const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { until, withHome } = require('@lengmoxxl/wangcai-testkit');
const { openGit } = require('./git-ui.cjs');

// What a case does to the window's own chrome.
//
// The menu that makes a workspace is the space under the rows: the rows have to end above the list's bottom edge, so the
// click lands on the list rather than on a row.
const openWorkspaceMenu = async (page) => {
  const list = page.locator('.workspaces');
  const box = await list.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4, { button: 'right' });
};

/** The terminal of the workspace in front: the app's own pane, not a plugin's panel. */
const activeTerminal = (page) => page.locator('.terminal-pane.active');

/** Types a line into the pane in front and runs it, the way a person does. */
const run = async (page, line) => {
  await activeTerminal(page).locator('.xterm-helper-textarea').click();
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
};

/** Waits until the terminal in front draws that text, which it does once the shell has written it. */
const terminalShows = (page, text) => activeTerminal(page).locator('.xterm-screen').filter({ hasText: text }).waitFor();

/** Opens a local workspace, and waits for the shell its pane draws a moment after the workspace appears. */
const createWorkspace = async (page) => {
  await openWorkspaceMenu(page);
  await page.locator('#workspace-row-menu').getByRole('menuitem', { name: '新建 本机', exact: true }).click();
  await terminalShows(page, /\S/);
};

const directory = resolve(__dirname, '..');
const caseTimeout = 180000;
// Match the automatic refresh interval in repository.ts.
const poll = 3000;

// The file click the rail publishes when it opens a comparison, caught on the page instead of in a view of its own.
const catchClicks = (page) => page.evaluate((topic) => {
  if (window.__clicks) { window.__clicks.length = 0; return; }
  window.__clicks = [];
  window.wangcai.subscribe(topic, (file) => window.__clicks.push(file));
}, '\u001fwindow:onclick');
const lastClick = (page) => page.evaluate(() => window.__clicks.at(-1));

const gitFile = '.git-file';
const gitRail = (page) => page.locator('.git-rail');
const patchBuffer = (page) => page.locator('.git-diff .cm-content');
const railFiles = (page) => gitRail(page).locator(gitFile);
const sectionFiles = (page, name) => gitRail(page).locator('details').filter({ has: page.locator('summary', { hasText: new RegExp(`^${name}`) }) }).locator(gitFile);
const commitFiles = (page) => gitRail(page).locator(`.git-commit-files ${gitFile}`);
const commitRows = (page) => gitRail(page).locator('.git-commit-row');
const heldKey = (page) => gitRail(page).locator('[data-cursor]').getAttribute('data-row');
const refreshGit = (page) => page.getByRole('button', { name: '刷新 Git' });
const mainBranch = (page) => page.locator('.git-branch').filter({ hasText: 'main' });

// Points the terminal at a repository and has the page read it.
const readRepo = async (page, repo, shows) => {
  await run(page, `cd '${repo.replaceAll("'", "'\\''")}'`);
  await terminalShows(page, shows);
  await refreshGit(page).click();
  await mainBranch(page).waitFor();
};

// A repository of this case's own, with a committer to write as.
const repoIn = (home, env, name) => {
  const repo = join(home, name);
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'UI Test');
  git('config', 'user.email', 'ui@test.local');
  return { repo, git };
};

const gitTab = { id: 'git', directory };
// Terminal waits read DOM text, which the WebGL renderer paints onto a canvas.
const gitLists = { workspaces: [{ id: 'terminal-agent', config: { gpuAcceleration: false } }], tabs: [gitTab] };
const gitListsNoAutoRefresh = { ...gitLists, tabs: [{ ...gitTab, config: { autoRefresh: false } }] };

// One case with the Git view open, a local workspace it follows, and no error on the page by the end.
const withGitApp = (prefix, lists, body) => withHome(prefix, lists, async ({ home, env, open }) => {
  const { page } = await open();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await createWorkspace(page);
  await openGit(page);
  await body({ home, env, page });
  assert.deepEqual(errors, []);
});

test('Git history loads the next page when the rail is scrolled to its end', { timeout: caseTimeout }, () => withGitApp('wangcai-git-page',
  gitLists,
  async ({ home, env, page }) => {
    // More commits than the 50 the first page holds, so the rail has a second page to reach.
    const total = 55;
    const { repo, git } = repoIn(home, env, 'paging');
    for (let commit = 0; commit < total; commit++) {
      writeFileSync(join(repo, 'count.txt'), `${commit}\n`);
      git('add', 'count.txt'); git('commit', '-qm', `commit ${commit}`);
    }
    await readRepo(page, repo, 'paging');
    assert.equal(await commitRows(page).count(), 50, 'the first page stops at 50 commits');
    const railBox = await gitRail(page).boundingBox();
    await page.mouse.move(railBox.x + railBox.width / 2, railBox.y + railBox.height / 2);
    // Only the wheel touches the rail from here on: reaching its end is what fetches the second page.
    await until(async () => (await commitRows(page).count()) === total, { act: () => page.mouse.wheel(0, 400) });
    assert.match(await commitRows(page).last().textContent(), /commit 0/, 'the appended page keeps the history order');
  }));

test('With auto refresh off, the Git page reads the repository only when asked', { timeout: caseTimeout }, () => withGitApp('wangcai-git-off',
  gitListsNoAutoRefresh,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    writeFileSync(join(repo, 'tracked.ts'), 'const tracked = true;\n');
    git('add', 'tracked.ts'); git('commit', '-qm', 'initial commit');
    await run(page, `cd '${repo}'`);
    await terminalShows(page, 'repo');
    await mainBranch(page).waitFor();
    // The shell's cd reaches the page as the workspace's rename, a tick of the core's renamer after the branch read:
    // let that read land too, so the page is idle from here until a read is asked for.
    await page.waitForTimeout(1500);
    writeFileSync(join(repo, 'asked.ts'), 'const asked = true;\n');
    git('add', 'asked.ts');
    await refreshGit(page).click();
    await railFiles(page).filter({ hasText: 'asked.ts' }).waitFor();
    writeFileSync(join(repo, 'fresh.ts'), 'const fresh = true;\n');
    // A page that read on its own would bring the file to the rail inside this window.
    await page.waitForTimeout(poll + 2000);
    assert.equal(await railFiles(page).filter({ hasText: 'fresh.ts' }).count(), 0, 'the page reads the repository only when asked');
    await refreshGit(page).click();
    await railFiles(page).filter({ hasText: 'fresh.ts' }).waitFor();
  }));

test('an open patch follows worktree saves and index changes with status polling off', { timeout: caseTimeout }, async () => {
  const provider = mkdtempSync(join(tmpdir(), 'wangcai-git-workspace-'));
  try {
    const lists = { tabs: gitListsNoAutoRefresh.tabs, workspaces: [{ id: 'patch-workspace', directory: provider }] };
    await withHome('wangcai-git-patch-watch', lists, async ({ home, env, open }) => {
      const { repo, git } = repoIn(home, env, 'repo');
      const statusFailure = join(home, 'status-failure');
      const alternateIndex = join(home, 'alternate-index');
      writeFileSync(join(provider, 'main.cjs'), `exports.activate = ({ ui, global }) => {
        ui.handle('cwd', () => {
          if (require('node:fs').existsSync(${JSON.stringify(statusFailure)})) throw new Error('Workspace temporarily unavailable');
          return ${JSON.stringify(repo)};
        });
        ui.handle('workspaces', () => [{ id: 'test', label: 'Patch test', machine: 'local', running: true }]);
        let name = 'Patch test';
        const machine = { id: 'local', name: 'local' };
        const publish = () => global.publish('workspace:active', {
          workspaceId: 'test', sessionId: 'test', machine, name
        });
        ui.handle('workspace-select', publish);
        ui.handle('rename', () => { name = 'Renamed workspace'; return publish(); });
        ui.handle('alternate-index', () => {
          machine.env = { GIT_INDEX_FILE: '$HOME/alternate-index' };
          return publish();
        });
        global.subscribe('workspace:query', publish);
      };`);
      const dir = join(repo, 'src');
      mkdirSync(dir);
      const file = join(dir, 'tracked.ts');
      const deleted = join(repo, 'deleted.ts');
      const moduleRepo = repoIn(home, env, 'upstream');
      const moduleFile = join(moduleRepo.repo, 'module.ts');
      writeFileSync(moduleFile, 'module base\n');
      moduleRepo.git('add', '.'); moduleRepo.git('commit', '-qm', 'base');
      const previousModuleHead = moduleRepo.git('rev-parse', 'HEAD').trim();
      writeFileSync(moduleFile, 'module second commit\n');
      moduleRepo.git('commit', '-qam', 'second commit');
      const moduleHead = moduleRepo.git('rev-parse', 'HEAD').trim();
      git('-c', 'protocol.file.allow=always', 'submodule', 'add', moduleRepo.repo, 'module');
      writeFileSync(deleted, 'unchanged\n\nbefore deletion\n');
      writeFileSync(file, 'base\n');
      git('add', '.'); git('commit', '-qm', 'initial');
      rmSync(deleted);
      const nested = join(repo, 'module', 'module.ts');
      writeFileSync(nested, 'dirty submodule\n');
      writeFileSync(file, 'staged\n');
      git('add', 'src/tracked.ts');
      writeFileSync(file, 'first save\n');

      const { page } = await open();
      await page.locator('.workspaces').getByText('Patch test').waitFor();
      await openGit(page);
      await sectionFiles(page, '未暂存').filter({ hasText: 'tracked.ts' }).click();
      const added = (text) => page.locator('.git-diff-line.add').getByText(text, { exact: true });
      await added('+first save').waitFor();
      assert.equal(await patchBuffer(page).getAttribute('contenteditable'), 'false');
      const original = await patchBuffer(page).textContent();
      await patchBuffer(page).press('d');
      await page.keyboard.press('d');
      assert.equal(await patchBuffer(page).textContent(), original, 'Vim commands cannot change the patch');
      await page.keyboard.type('gg');
      await page.keyboard.press('Control+v');
      await page.keyboard.type('jl');
      await until(() => page.locator('.git-diff .cm-selectionBackground').count().then(count => count >= 2));
      await page.keyboard.press('Escape');
      const cursorRow = () => page.locator('.git-diff-line').evaluateAll(lines => lines.findIndex(line => line.contains(document.getSelection()?.focusNode)));
      await page.keyboard.type('gg2j');
      assert.equal(await cursorRow(), 2, 'Vim applies counts to vertical motions');
      await patchBuffer(page).press('k');
      const row = await cursorRow();
      assert.equal(row, 1);
      assert.ok(await page.locator('.git-diff .cm-fat-cursor.cm-cursor-primary').evaluate(cursor => {
        const expected = document.createElement('span');
        expected.style.backgroundColor = 'var(--wc-cursor)';
        cursor.after(expected);
        const matches = getComputedStyle(cursor).backgroundColor === getComputedStyle(expected).backgroundColor;
        expected.remove();
        return matches;
      }), 'the Vim cursor uses the editor theme’s cursor color');
      const temporary = join(dir, 'atomic-save');
      writeFileSync(temporary, 'second save\n');
      renameSync(temporary, file);
      await added('+second save').waitFor();
      assert.equal(await cursorRow(), row, 'saving does not reset the cursor');

      writeFileSync(statusFailure, '');
      await page.evaluate(() => window.wangcai.call('request', 'patch-workspace', 'rename'));
      const statusError = page.locator('.notification.error').filter({ hasText: 'Workspace temporarily unavailable' });
      await statusError.waitFor();
      // The card also lands in the plugin's log, which outlives the card's own few seconds on screen.
      await until(() => readFileSync(join(home, '.local/share/wangcai/logs/git.log'), 'utf8').includes('Workspace temporarily unavailable'));
      assert.equal(await cursorRow(), row, 'a workspace rename and failed status refresh keep the selected patch');

      rmSync(dir, { recursive: true });
      await page.locator('.git-diff-line.meta').getByText(/^deleted file mode /).waitFor();
      rmSync(statusFailure);
      await refreshGit(page).click();
      await statusError.waitFor({ state: 'hidden' });
      mkdirSync(dir);
      writeFileSync(file, 'restored\n');
      await added('+restored').waitFor();

      const diff = page.locator('.git-diff');
      const scroller = diff.locator('.cm-scroller');
      const manyLines = (count) => Array.from({ length: count }, (_, line) => `line ${line + 1}`).join('\n') + '\n';
      writeFileSync(file, manyLines(160));
      await added('+line 1').waitFor();
      await patchBuffer(page).press('G');
      await added('+line 160').waitFor();
      await scroller.evaluate(element => { element.scrollTop = 0; });
      writeFileSync(file, manyLines(80));
      await diff.locator('.hunk').getByText(/^@@ -1 \+1,80 @@/).waitFor();
      assert.equal(await scroller.evaluate(element => element.scrollTop), 0, 'clamping the cursor leaves the viewport in place');

      const index = join(repo, '.git', 'index');
      const indexData = readFileSync(index);
      await scroller.evaluate(element => { element.scrollTop = 400; });
      writeFileSync(index, 'invalid');
      const patchError = page.locator('.notification.error').filter({ hasText: /index file/ });
      await patchError.first().waitFor();
      await until(() => readFileSync(join(home, '.local/share/wangcai/logs/git.log'), 'utf8').includes('index file'));
      await added('+line 1').waitFor({ state: 'attached' });
      assert.ok(await scroller.evaluate(element => element.scrollTop > 0), 'a read failure keeps the last patch and its scroll position');
      writeFileSync(index, indexData);
      await patchError.first().waitFor({ state: 'hidden' });

      writeFileSync(file, 'saved again\n');
      await added('+saved again').waitFor();

      execFileSync(env.WANGCAI_AGENT_SOURCE, ['server', 'stop'], { env });
      writeFileSync(file, 'saved while disconnected\n');
      await added('+saved while disconnected').waitFor();

      await sectionFiles(page, '已暂存').filter({ hasText: 'tracked.ts' }).click();
      await added('+staged').waitFor();
      await catchClicks(page);
      await added('+staged').click();
      await page.keyboard.type('gf');
      await until(() => lastClick(page).then(click => click?.path === file));
      assert.equal((await lastClick(page)).line, undefined, 'staged line numbers do not direct the worktree caret');
      git('add', 'src/tracked.ts');
      await added('+saved while disconnected').waitFor();
      git('commit', '-qm', 'save', '--', 'src/tracked.ts');
      await page.locator('.git-diff').getByText('无改动', { exact: true }).waitFor();

      await sectionFiles(page, '未暂存').filter({ hasText: 'deleted.ts' }).click();
      await page.locator('.git-diff-line.meta').getByText(/^deleted file mode /).waitFor();
      git('config', 'diff.suppressBlankEmpty', 'true');
      writeFileSync(deleted, 'unchanged\n\nrestored after deletion\n');
      await added('+restored after deletion').waitFor();
      await catchClicks(page);
      await added('+restored after deletion').click();
      assert.equal(await lastClick(page), undefined, 'a mouse click only seats the cursor');
      await page.keyboard.type('gd');
      await until(() => lastClick(page).then(click => click?.path === `git://${deleted}@:index~:worktree`));
      assert.equal((await lastClick(page)).line, 3);
      await page.keyboard.type('gf');
      await until(() => lastClick(page).then(click => click?.path === deleted));
      assert.equal((await lastClick(page)).line, 3);

      await page.keyboard.press('Control+Shift+H');
      await until(() => gitRail(page).evaluate(rail => rail.contains(document.activeElement)));
      await page.keyboard.press('j');
      assert.equal(await heldKey(page), 'change:unstaged:module');
      const openFocusedFile = () => page.evaluate(async () => {
        const { bindings } = await window.wangcai.call('keymap');
        const binding = bindings.find(key => key.plugin === 'git' && key.keys === '<leader>gf');
        await window.wangcai.call('key', binding.id);
      });
      await catchClicks(page);
      await openFocusedFile();
      await until(() => lastClick(page).then(click => click?.path === join(repo, 'module')));
      await added('+restored after deletion').click();
      await catchClicks(page);
      await openFocusedFile();
      await until(() => lastClick(page).then(click => click?.path === deleted));

      const toggleRail = page.getByRole('button', { name: '切换 Git 列表' });
      await toggleRail.click();
      await page.keyboard.press('Control+Shift+H');
      await sectionFiles(page, '未暂存').filter({ hasText: 'module' }).click();
      await until(() => patchBuffer(page).evaluate(buffer => buffer === document.activeElement));
      await toggleRail.click();
      await added(`+Subproject commit ${moduleHead}-dirty`).waitFor();
      writeFileSync(nested, 'module second commit\n');
      await page.locator('.git-diff').getByText('无改动', { exact: true }).waitFor();
      git('-C', 'module', 'update-ref', 'HEAD', previousModuleHead);
      await added(`+Subproject commit ${previousModuleHead}-dirty`).waitFor();

      git('-C', 'module', 'update-ref', 'HEAD', moduleHead);
      const oldBlob = moduleRepo.git('rev-parse', `${previousModuleHead}:module.ts`).trim();
      const newBlob = moduleRepo.git('rev-parse', `${moduleHead}:module.ts`).trim();
      git('-C', 'module', 'update-index', '--cacheinfo', `100644,${oldBlob},module.ts`);
      const indexDirectory = join(home, 'metadata');
      mkdirSync(indexDirectory);
      const indexTarget = join(indexDirectory, 'index');
      writeFileSync(indexTarget, readFileSync(index));
      symlinkSync(indexTarget, alternateIndex);
      const alternateFile = join(repo, 'alternate.txt');
      const stageAlternate = (text) => {
        writeFileSync(alternateFile, text + '\n');
        execFileSync('git', ['-C', repo, 'add', 'alternate.txt'], { env: { ...env, GIT_INDEX_FILE: alternateIndex } });
      };
      stageAlternate('alternate index only');
      await page.evaluate(() => window.wangcai.call('request', 'patch-workspace', 'alternate-index'));
      await sectionFiles(page, '已暂存').filter({ hasText: 'alternate.txt' }).waitFor();
      await sectionFiles(page, '未暂存').filter({ hasText: 'module' }).click();
      await added(`+Subproject commit ${moduleHead}-dirty`).waitFor();
      git('-C', 'module', 'update-index', '--cacheinfo', `100644,${newBlob},module.ts`);
      await diff.getByText('无改动', { exact: true }).waitFor();
      await sectionFiles(page, '已暂存').filter({ hasText: 'alternate.txt' }).click();
      await added('+alternate index only').waitFor();
      stageAlternate('updated through index symlink');
      await added('+updated through index symlink').waitFor();
    });
  } finally {
    rmSync(provider, { recursive: true });
  }
});

test('a directory outside any repository is not a failure', { timeout: caseTimeout }, () => withGitApp('wangcai-git-outside',
  gitListsNoAutoRefresh,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    writeFileSync(join(repo, 'a.ts'), 'const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');

    // The shell starts in the home directory, which holds the repository rather than being inside it.
    const outsideNote = page.getByText('当前目录不是 Git 仓库', { exact: true });
    await outsideNote.waitFor();
    assert.equal(await page.locator('.notification.error').count(), 0, 'a directory outside any repository reports no error');

    // Entering the repository draws it through the read a workspace rename triggers, with no refresh of its own.
    await run(page, `cd '${repo}'`);
    await terminalShows(page, 'repo');
    await mainBranch(page).waitFor();
    assert.equal(await outsideNote.count(), 0);
  }));

// A failed read must not leave a blank panel behind: each panel keeps a small cue that names its own way back, and
// the cue outlives the error card's few seconds on screen.
test('a failed read keeps a retry cue instead of a blank panel', { timeout: caseTimeout }, () => withHome('wangcai-git-failure',
  gitListsNoAutoRefresh, async ({ home, env, open }) => {
    const { page } = await open();
    await createWorkspace(page);
    await openGit(page);
    const { repo, git } = repoIn(home, env, 'repo');
    writeFileSync(join(repo, 'a.ts'), 'const a = 1;\n');
    writeFileSync(join(repo, 'b.ts'), 'const b = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');
    const initialSha = git('rev-list', '--max-parents=0', 'HEAD').trim();
    writeFileSync(join(repo, 'a.ts'), 'const a = 2;\n');
    git('commit', '-qam', 'second commit');
    writeFileSync(join(repo, 'a.ts'), 'const a = 3;\n');
    writeFileSync(join(repo, 'b.ts'), 'const b = 2;\n');

    // Entering the repository draws it through the read a workspace rename triggers, with no refresh of its own.
    await run(page, `cd '${repo}'`);
    await terminalShows(page, 'repo');
    await mainBranch(page).waitFor();

    // The fresh read opened the newest commit by itself, so its files are read before the repository is broken.
    await commitFiles(page).first().waitFor();

    // A repository git cannot read is a failure: the page reports it and keeps the cue that names its way back.
    const config = join(repo, '.git', 'config');
    const configData = readFileSync(config);
    writeFileSync(config, '[broken\n');
    await refreshGit(page).click();
    const overviewCue = page.getByText('读取失败，点击刷新重试', { exact: true });
    await overviewCue.waitFor();
    const card = page.locator('.notification.error').first();
    await card.waitFor();
    await card.waitFor({ state: 'hidden', timeout: 15000 });
    assert.ok(await overviewCue.isVisible(), 'the overview cue outlives the error card');
    writeFileSync(config, configData);
    writeFileSync(join(repo, 'recovered.ts'), 'const recovered = true;\n');
    await refreshGit(page).click();
    // The file written while the repository was unreadable shows that the refresh read the repository again.
    await sectionFiles(page, '未跟踪').filter({ hasText: 'recovered.ts' }).waitFor();
    assert.equal(await overviewCue.count(), 0);

    // A Git directory moved away fails a never-opened commit's file read and the patch read; the overview stays.
    // The failed read dropped the overview, so the recovered page reads the newest commit's files again.
    await commitFiles(page).first().waitFor();
    const stash = join(home, 'git-stash');
    renameSync(join(repo, '.git'), stash);
    const olderRow = page.locator(`.git-commit-row[data-row="commit:${initialSha}"]`);
    await olderRow.click();
    const commitCue = page.locator('.git-commit-files').getByText('读取失败，重新展开重试', { exact: true });
    await commitCue.waitFor();
    await sectionFiles(page, '未暂存').filter({ hasText: 'a.ts' }).click();
    const diffCue = page.locator('.git-diff').getByText('读取失败，重新选择文件重试', { exact: true });
    await diffCue.waitFor();

    // Each panel recovers the way its cue names: the commit reads again on a fresh expand, the patch on a fresh choice.
    renameSync(stash, join(repo, '.git'));
    await olderRow.click();
    await olderRow.click();
    await page.locator(`.git-commit-files[data-commit="commit:${initialSha}"] .git-file`).first().waitFor();
    assert.equal(await commitCue.count(), 0);
    await sectionFiles(page, '未暂存').filter({ hasText: 'b.ts' }).click();
    await sectionFiles(page, '未暂存').filter({ hasText: 'a.ts' }).click();
    await page.locator('.git-diff-line.add').getByText('+const a = 3;', { exact: true }).waitFor();
    assert.equal(await diffCue.count(), 0);
  }));

test('The rail answers hjkl, folds sections and toggles commits', { timeout: caseTimeout }, () => withGitApp('wangcai-git-keys',
  gitLists,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    writeFileSync(join(repo, 'a.ts'), 'const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');
    writeFileSync(join(repo, 'a.ts'), 'const a = 2;\n');
    writeFileSync(join(repo, 'b.ts'), 'const b = 1;\n');
    await readRepo(page, repo, 'repo');
    const closedSections = () => gitRail(page).locator('details:not([open])');
    // The keys belong to the panel: a row with the focus is enough for the first press, which enters at the top.
    await railFiles(page).first().focus();
    await page.keyboard.press('k');
    assert.equal(await heldKey(page), 'stage:unstaged', 'the first k enters the list at its top');
    await page.keyboard.press('h');
    assert.equal(await closedSections().count(), 1, 'h folds the section around the cursor');
    assert.equal(await railFiles(page).first().isVisible(), false, 'a folded section draws no row');
    await page.keyboard.press('l');
    assert.equal(await closedSections().count(), 0, 'l unfolds it again');
    await page.keyboard.press('j');
    assert.equal(await heldKey(page), 'change:unstaged:a.ts', 'j walks down into the section');
    await catchClicks(page);
    await page.keyboard.press('F');
    await until(() => lastClick(page).then(click => click?.path === join(repo, 'a.ts')));
    await catchClicks(page);
    await page.keyboard.press('D');
    await until(() => lastClick(page).then(click => click?.path === `git://${join(repo, 'a.ts')}@:index~:worktree`));
    assert.equal((await lastClick(page)).line, undefined, 'the list opens the comparison without a line');
    // A commit row toggles its files where it stands, and h on one of those files closes the commit it hangs under.
    await page.keyboard.press('G');
    // The last row is a commit's file when its commit stands open; h closes that and leaves the keys on the commit row.
    await page.keyboard.press('h');
    assert.match(await heldKey(page), /^commit:/, 'G lands on the last commit row');
    await page.keyboard.press('l');
    await commitFiles(page).first().waitFor();
    assert.ok(await page.evaluate(() => document.activeElement?.closest('.git-rail') !== null), 'l on a commit toggles its files without leaving the list for the patch');
    await page.keyboard.press('j');
    assert.match(await heldKey(page), /^commitfile:/, 'j walks into the commit files');
    const initialSha = git('rev-list', '--max-parents=0', 'HEAD').trim();
    await catchClicks(page);
    await page.keyboard.press('D');
    await until(() => lastClick(page).then(click => click?.path === `git://${join(repo, 'a.ts')}@${initialSha}^~${initialSha}`));
    await page.keyboard.press('h');
    await commitFiles(page).first().waitFor({ state: 'detached' });
    assert.match(await heldKey(page), /^commit:/, 'h on a file closes the commit and leaves the keys on its row');
  }));

test('A chosen file previews its change; gd opens the comparison and the button opens the file', { timeout: caseTimeout }, () => withGitApp('wangcai-git-click',
  gitLists,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    const file = join(repo, 'app.ts');
    writeFileSync(file, 'const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');
    writeFileSync(file, 'const a = 2;\n');
    git('add', 'app.ts');
    writeFileSync(file, 'const a = 3;\n');
    writeFileSync(join(repo, 'new.ts'), 'const n = 1;\n');
    await readRepo(page, repo, 'repo');
    await catchClicks(page);
    // The hunk seats the cursor; gd hands its comparison to the editor.
    const choose = async (section, name) => {
      await sectionFiles(page, section).filter({ hasText: name }).click();
      await page.locator('.git-diff-line.hunk').first().waitFor();
      await page.locator('.git-diff-line.hunk').first().click();
      await page.keyboard.type('gd');
    };
    // The unstaged side reads the index against the worktree; the staged side reads HEAD against the index.
    await choose('未暂存', 'app.ts');
    await until(async () => (await lastClick(page))?.path.endsWith('app.ts@:index~:worktree'));
    assert.equal((await lastClick(page)).type, 'file');
    await choose('已暂存', 'app.ts');
    await until(async () => (await lastClick(page))?.path.endsWith('app.ts@HEAD~:index'));
    // An untracked file has no old side, so its base is the empty token.
    await choose('未跟踪', 'new.ts');
    await until(async () => (await lastClick(page))?.path.endsWith('new.ts@:empty~:worktree'));
    // The header button opens the worktree file directly, not a comparison.
    await sectionFiles(page, '未暂存').filter({ hasText: 'app.ts' }).click();
    await page.getByRole('button', { name: '打开文件' }).click();
    await until(async () => { const click = await lastClick(page); return click && !click.path.startsWith('git://') && click.path.endsWith('/app.ts'); });
    // Right-clicking a file row offers the same two jumps without opening its preview first.
    await catchClicks(page);
    const unstaged = sectionFiles(page, '未暂存').filter({ hasText: 'app.ts' });
    await unstaged.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: '文件操作' });
    await menu.waitFor();
    assert.equal(await menu.getByRole('menuitem').allTextContents().then(items => items.join('|')), '跳转文件|跳转diff');
    await menu.getByRole('menuitem', { name: '跳转文件', exact: true }).click();
    await menu.waitFor({ state: 'detached' });
    await until(async () => (await lastClick(page))?.path === file);
    await sectionFiles(page, '已暂存').filter({ hasText: 'app.ts' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '跳转diff', exact: true }).click();
    await until(async () => (await lastClick(page))?.path.endsWith('app.ts@HEAD~:index'));
  }));

test('Ctrl+Shift+h slides a hidden list out, and choosing a file slides it back', { timeout: caseTimeout }, () => withGitApp('wangcai-git-peek',
  gitLists,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    writeFileSync(join(repo, 'peek.ts'), 'const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');
    writeFileSync(join(repo, 'peek.ts'), 'const a = 2;\n');
    await readRepo(page, repo, 'repo');
    await catchClicks(page);
    await page.getByRole('button', { name: '切换 Git 列表' }).click();
    assert.equal(await gitRail(page).isVisible(), false, 'the toolbar toggle hides the list');
    await page.keyboard.press('Control+Shift+H');
    await until(() => gitRail(page).isVisible());
    await until(async () => (await heldKey(page)) === 'stage:unstaged');
    await page.keyboard.press('j');
    assert.equal(await heldKey(page), 'change:unstaged:peek.ts', 'the keys walk the list the press slid out');
    await page.keyboard.press('l');
    await page.locator('.git-diff-line.hunk').first().waitFor();
    await page.locator('.git-diff-line.hunk').first().click();
    await page.keyboard.type('gd');
    await until(async () => (await lastClick(page))?.path.endsWith('peek.ts@:index~:worktree'));
    assert.equal(await gitRail(page).isVisible(), false, 'the file the keys chose slides the list away again');
  }));

test('A Git tab that opens again draws the layout the last one was left at', { timeout: caseTimeout }, () => withGitApp('wangcai-git-layout',
  gitLists,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'layout');
    writeFileSync(join(repo, 'note.txt'), 'one\n');
    git('add', '.'); git('commit', '-qm', 'initial commit');
    writeFileSync(join(repo, 'note.txt'), 'long patch line '.repeat(40).trimEnd() + '\n');
    await readRepo(page, repo, 'layout');
    const divider = page.locator('.git-divider');
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    await sectionFiles(page, '未暂存').filter({ hasText: 'note.txt' }).click();
    const addedLine = page.locator('.git-diff-line.add');
    const measureLine = () => addedLine.evaluate(line => {
      const scroller = line.closest('.cm-scroller');
      return { height: line.getBoundingClientRect().height, overflows: scroller.scrollWidth > scroller.clientWidth };
    });
    const wrap = page.getByRole('button', { name: '长行折行' });
    const { height: unwrappedHeight } = await measureLine();
    assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
    await until(() => measureLine().then(({ overflows }) => overflows));
    await wrap.press('Enter');
    await until(() => measureLine().then(({ height, overflows }) => height > unwrappedHeight && !overflows));
    assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
    await wrap.click();
    await until(() => measureLine().then(({ height, overflows }) => height === unwrappedHeight && overflows));
    await wrap.click();
    await gitRail(page).locator('summary', { hasText: '未暂存' }).click();
    const railWidth = () => gitRail(page).evaluate((rail) => Math.round(rail.getBoundingClientRect().width));
    assert.equal(await railWidth(), 280, 'the divider steps the list 20px wider');
    // The layout is written for the window rather than for the tab that changed it, so the tab that opens next reads it.
    await until(async () => (await page.evaluate(() => JSON.parse(localStorage.getItem('git-layout'))?.folded ?? [])).includes('unstaged'));
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('git-layout'))),
      { railShown: true, railWidth: 280, folded: ['unstaged'], wrap: true });
    // Closing the workspace takes the tab with it; the workspace created next opens it again on the same layout.
    await page.locator('.workspace').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '关闭工作区', exact: true }).click();
    await page.locator('.workspace').waitFor({ state: 'detached' });
    await createWorkspace(page);
    await openGit(page);
    await readRepo(page, repo, 'layout');
    assert.equal(await railWidth(), 280, 'the width is the one the last tab was left at');
    assert.equal(await gitRail(page).locator('details[data-stage=unstaged]').evaluate((details) => details.open), false, 'the section folded before stays folded');
    assert.equal(await wrap.getAttribute('aria-pressed'), 'true', 'the new tab keeps the wrapping preference');
  }));

test('the preview patch answers vim motions', { timeout: caseTimeout }, async (t) => {
  const provider = mkdtempSync(join(tmpdir(), 'wangcai-git-vim-workspace-'));
  t.after(() => rmSync(provider, { recursive: true }));
  const lists = { workspaces: [{ id: 'patch-workspace', directory: provider }], tabs: gitLists.tabs };
  await withHome('wangcai-git-vim', lists, async ({ home, env, open }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    const file = join(repo, 'app.ts');
    const lines = Array.from({ length: 12 }, (_, at) => `const line${at} = ${at};`);
    writeFileSync(file, lines.join('\n') + '\n');
    git('add', '.'); git('commit', '-qm', 'initial');
    lines[1] = 'const line1 = 100;';
    lines[9] = 'const line9 = 900;';
    writeFileSync(file, lines.join('\n') + '\n');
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
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.locator('.workspaces').getByText('Patch test').waitFor();
    await openGit(page);
    await sectionFiles(page, '未暂存').filter({ hasText: 'app.ts' }).click();
    await page.locator('.git-diff-line.hunk').first().waitFor();
    await until(() => patchBuffer(page).evaluate(el => el === document.activeElement));
    await page.keyboard.type(':');
    const command = page.locator('.git-diff .cm-vim-panel input');
    await command.waitFor();
    assert.ok(await command.evaluate(input => {
      const panel = getComputedStyle(input.closest('.cm-panels-bottom'));
      const header = getComputedStyle(input.closest('.git-diff').querySelector('.git-diff-head'));
      return panel.backgroundColor === header.backgroundColor &&
        getComputedStyle(input).color === getComputedStyle(input.closest('.git-page')).color;
    }), 'the Vim command line uses the Git theme');
    await page.keyboard.press('Escape');
    await command.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.git-diff .cm-activeLine').count(), 0);
    const cursorAt = () => page.locator('.git-diff-line').evaluateAll(lines => lines.findIndex(line => line.contains(document.getSelection()?.focusNode)));
    const colOf = () => page.locator('.git-diff-line').evaluateAll(lines => {
      const selection = document.getSelection();
      if (!selection?.focusNode) return -1;
      const line = lines.find(line => line.contains(selection.focusNode));
      if (!line) return -1;
      const range = document.createRange();
      range.selectNodeContents(line);
      range.setEnd(selection.focusNode, selection.focusOffset);
      return range.toString().length;
    });
    await until(() => cursorAt().then(n => n === 0));
    await page.keyboard.type('j');
    await until(() => cursorAt().then(n => n === 1));
    await page.keyboard.type('gg');
    await until(() => cursorAt().then(n => n === 0));
    await page.keyboard.type('5j');
    await until(() => cursorAt().then(n => n === 5));
    await page.keyboard.type('k');
    await until(() => cursorAt().then(n => n === 4));
    await page.keyboard.type('gg');
    await until(() => colOf().then(c => c === 0));
    await page.keyboard.type('l');
    await until(() => colOf().then(c => c === 1));
    await page.keyboard.type('3l');
    await until(() => colOf().then(c => c === 4));
    await page.keyboard.type('h');
    await until(() => colOf().then(c => c === 3));
    await catchClicks(page);
    const delAt = await page.evaluate(() => [...document.querySelectorAll('.git-diff-line')].findIndex(el => el.classList.contains('del')));
    await page.locator('.git-diff-line.del').first().click();
    await until(() => cursorAt().then(n => n === delAt));
    assert.equal(await lastClick(page), undefined, 'clicking a line does not open another view');
    await page.keyboard.type('G');
    const last = (await page.locator('.git-diff-line').count()) - 1;
    await until(() => cursorAt().then(n => n === last));
    await page.keyboard.type('gd');
    await until(() => lastClick(page).then(click => click?.path?.startsWith('git://')));
    const opened = await lastClick(page);
    assert.equal(opened.path, `git://${repo}/app.ts@:index~:worktree`);
    assert.equal(opened.line, 12, 'gd opens the comparison at the cursor’s new-side line');
    assert.deepEqual(errors, []);
  });
});

test('l hands the keyboard to the patch view even when it is already shown', { timeout: caseTimeout }, () => withGitApp('wangcai-git-l-focus',
  gitLists,
  async ({ home, env, page }) => {
    const { repo, git } = repoIn(home, env, 'repo');
    const file = join(repo, 'app.ts');
    writeFileSync(file, 'const a = 1;\n');
    git('add', '.'); git('commit', '-qm', 'initial');
    writeFileSync(file, 'const a = 2;\n');
    await readRepo(page, repo, 'repo');
    await sectionFiles(page, '未暂存').filter({ hasText: 'app.ts' }).click();
    await until(() => page.locator('.git-diff-line').count().then(n => n > 0));
    // Click the same row again: the rail's onClick occupy hands the focus back to the list, so the preview is shown but unfocused.
    await sectionFiles(page, '未暂存').filter({ hasText: 'app.ts' }).click();
    await until(() => page.evaluate(() => document.activeElement?.closest('.git-rail') !== null));
    await page.keyboard.press('l');
    await until(() => patchBuffer(page).evaluate(el => el === document.activeElement));
  }));
