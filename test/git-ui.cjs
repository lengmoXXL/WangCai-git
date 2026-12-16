async function openGit(page) {
  await page.getByRole('tablist', { name: '侧栏标签页' }).getByRole('tab', { name: 'Git', exact: true }).click();
}

module.exports = { openGit };
