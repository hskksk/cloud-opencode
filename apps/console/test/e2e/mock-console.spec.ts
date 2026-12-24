import { expect, test } from '@playwright/test';
import { FORCE_CONSOLE_MOCK } from '../../src/mock/mode';
import { initialDemoData, mockSession, storageKey } from '../../src/mock/data';
import { mockConsoleUrl } from './fixture';

test('opens and operates the demo without OAuth or a Control Plane', async ({ page, context }) => {
  test.skip(!FORCE_CONSOLE_MOCK);
  const relayCalls: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/control/')) relayCalls.push(request.url());
  });
  const seed = initialDemoData();
  const target = mockSession(
    {
      title: '検索対象の過去セッション',
      source: { type: 'git', url: 'https://github.com/example/archive' },
    },
    'DEMOARCHIVE',
  );
  target.createdAt = '2026-01-01T00:00:00.000Z';
  target.updatedAt = target.createdAt;
  seed.sessions.push(
    ...Array.from({ length: 26 }, (_, i) =>
      mockSession({ title: `作業セッション ${i + 1}` }, `DEMOSEARCH${i + 1}`),
    ),
    target,
  );
  await page.addInitScript(
    ({ key, value }) => {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, value);
    },
    { key: storageKey, value: JSON.stringify(seed) },
  );

  await page.goto(`${mockConsoleUrl}/login`);
  await expect(page).toHaveURL(`${mockConsoleUrl}/sessions`);
  await expect(page.getByText('デモモード', { exact: true })).toBeVisible();
  expect(await context.cookies()).toEqual([]);
  expect((await context.request.get(`${mockConsoleUrl}/api/control/sessions`)).status()).toBe(503);
  expect((await context.request.get(`${mockConsoleUrl}/api/auth/session`)).status()).toBe(404);

  const search = page.getByRole('searchbox', { name: 'セッションを検索' });
  const archive = page.getByRole('link', { name: /検索対象の過去セッション/ });
  await expect(page.getByRole('button', { name: '次のセッションを表示' })).toBeVisible();
  await expect(archive).toHaveCount(0);
  await search.fill('過去 ＥＸＡＭＰＬＥ／ＡＲＣＨＩＶＥ');
  await expect(archive).toBeVisible();
  await page.getByLabel('状態で絞り込む').selectOption('busy');
  await expect(archive).toHaveCount(0);
  await expect(page.getByText('検索に一致するセッションがありません。')).toBeVisible();
  await page.getByLabel('状態で絞り込む').selectOption('');
  await search.clear();

  await page.getByRole('link', { name: /Cloud OpenCode のデモ/ }).click();
  await expect(page.getByText(/クラウドで OpenCode のセッションを管理する/)).toBeVisible();
  await expect(
    page.getByText('セッションを追加すると、プロジェクトごとの会話を管理できます。'),
  ).toBeVisible();
  await expect(page.locator('.chat-head').getByText('停止中', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '差分を表示' }).click();
  const changes = page.getByRole('region', { name: 'Turn の変更差分' });
  const patch = changes.getByLabel('README.md の差分');
  await expect(patch.locator('.change-added')).toHaveCount(2);
  await expect(patch.locator('.change-removed')).toHaveCount(1);
  expect(await patch.textContent()).toMatch(
    /^--- a\/README\.md\n\+\+\+ b\/README\.md[\s\S]*\n\+セッションを作成して会話を開始できます。$/,
  );
  await changes.getByRole('button', { name: /docs\/demo.png/ }).click();
  await expect(changes.getByText('バイナリファイルです。')).toBeVisible();
  await expect(page.locator('.chat-head').getByText('停止中', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '＋ 新しいセッション', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新しいセッション' });
  await dialog.getByLabel('タイトル', { exact: true }).fill('デモで作ったセッション');
  await dialog.getByRole('searchbox', { name: 'モデルを絞り込む' }).fill('fast');
  await expect(dialog.getByRole('option', { name: 'Reasoning' })).toHaveCount(0);
  await dialog
    .getByRole('combobox', { name: 'モデル', exact: true })
    .selectOption('opencode-go/fast');
  await dialog.getByRole('combobox', { name: 'エージェント' }).selectOption('plan');
  await dialog.getByRole('button', { name: 'セッションを作成' }).click();
  await expect(page.getByRole('heading', { name: 'デモで作ったセッション' })).toBeVisible();

  const sampleReply = 'デモの応答です。指示を受け付け、会話履歴に保存しました。';
  const prompt = page.getByRole('textbox', { name: 'OpenCode への指示' });
  const settings = page.locator('.composer-options summary');
  await expect(settings).toContainText('モデル Fast');
  await expect(settings).toContainText('エージェント Plan');
  await settings.click();
  await page.getByRole('combobox', { name: 'モデル', exact: true }).selectOption('local/reasoning');
  await expect(settings).toContainText('モデル Reasoning');
  await settings.click();
  await prompt.fill('モックを確認する');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await expect(page.getByText(sampleReply, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'デモで作ったセッション' })).toBeVisible();
  await expect(page.getByText(sampleReply, { exact: true })).toHaveCount(1);
  await settings.click();
  await page.getByRole('button', { name: 'セッションの既定値に戻す' }).click();
  await expect(settings).toContainText('モデル Fast');
  await settings.click();
  await page.getByRole('button', { name: '履歴を更新' }).click();
  await expect(page.getByText(sampleReply, { exact: true })).toHaveCount(1);

  await prompt.fill('途中で中断する');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await page.getByRole('button', { name: 'Turn を中断' }).click();
  await expect(page.getByRole('status').filter({ hasText: /中断済み/ })).toBeVisible();
  expect(relayCalls).toEqual([]);
});

test('registers and reuses session settings in the demo', async ({ page }) => {
  test.skip(!FORCE_CONSOLE_MOCK);
  await page.goto(`${mockConsoleUrl}/sessions`);
  await page.getByRole('main').getByRole('button', { name: '新しいセッション' }).click();
  const create = page.getByRole('dialog', { name: '新しいセッション' });
  await create.getByLabel('タイトル').fill('プリセットから作成');
  await create.getByRole('button', { name: 'Environment・リポジトリを管理' }).click();
  const manager = page.getByRole('dialog', { name: 'セッションの登録設定' });
  await manager.getByRole('button', { name: 'Environment を追加' }).click();
  await manager.getByLabel('名前', { exact: true }).fill('Node 開発');
  await manager.getByLabel('追加で許可するドメイン').fill('registry.npmjs.org');
  await manager.getByLabel('環境変数', { exact: false }).fill('APP_ENV=development');
  await manager.getByLabel('vCPU 数').fill('2');
  await manager.getByLabel('Sandbox 実行時間（分）').fill('10');
  await manager.getByRole('button', { name: '保存', exact: true }).click();
  await expect(manager.getByText('Node 開発', { exact: true })).toBeVisible();

  await manager.getByRole('button', { name: 'リポジトリ', exact: true }).click();
  await manager.getByRole('button', { name: 'リポジトリを追加' }).click();
  await manager.getByLabel('名前', { exact: true }).fill('Cloud OpenCode');
  await manager.getByLabel('GitHub URL').fill('https://github.com/hskksk/cloud-opencode');
  await manager.getByLabel('ブランチ・タグ・コミット').fill('main');
  await manager.getByRole('button', { name: '保存', exact: true }).click();
  await expect(manager.getByText('Cloud OpenCode', { exact: true })).toBeVisible();
  await manager.getByRole('button', { name: '閉じる' }).click();

  await create.getByLabel('Environment', { exact: true }).selectOption({ label: 'Node 開発' });
  await create
    .getByLabel('GitHub リポジトリ')
    .selectOption({ label: 'Cloud OpenCode · hskksk/cloud-opencode · main' });
  await expect(create.getByLabel('GitHub URL')).toHaveCount(0);
  await create.getByRole('button', { name: 'セッションを作成' }).click();
  await expect(page.getByRole('heading', { name: 'プリセットから作成' })).toBeVisible();
  await expect(page.locator('.chat-head')).toContainText('Node 開発');
  await expect(page.locator('.chat-head')).toContainText(
    'https://github.com/hskksk/cloud-opencode · main',
  );

  await page.reload();
  await page.getByRole('button', { name: '登録設定', exact: true }).click();
  await manager.getByRole('button', { name: 'Node 開発を編集' }).click();
  await expect(manager.getByLabel('環境変数', { exact: false })).toHaveValue('APP_ENV=development');
  await expect(manager.getByLabel('vCPU 数')).toHaveValue('2');
  await manager.getByLabel('名前', { exact: true }).fill('Node 設定変更後');
  await manager.getByRole('button', { name: '保存', exact: true }).click();
  await manager.getByRole('button', { name: 'Node 設定変更後を削除' }).click();
  await manager.getByRole('button', { name: '登録を削除' }).click();
  await expect(manager.getByText('登録はまだありません。')).toBeVisible();
  await manager.getByRole('button', { name: '閉じる' }).click();
  await expect(page.locator('.chat-head')).toContainText('Node 開発');
});
