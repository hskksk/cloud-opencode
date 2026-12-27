import { expect, test } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import { consoleUrl, fixtureBearer, fixtureSecret, fixtureUrl } from './fixture';

test('authenticates, creates, retries, reconnects, reads, edits, aborts and deletes', async ({
  page,
  context,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  function metrics() {
    return fetch(`${fixtureUrl}/metrics`).then((response) => response.json());
  }
  await page.goto('/sessions/ses_BROWSER1?turn=trn_BROWSER2');
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('button', { name: 'GitHub で続行' })).toBeVisible();
  expect((await request.get('/api/control/sessions')).status()).toBe(401);

  const name = 'authjs.session-token';
  async function authorize(githubId: string) {
    const value = await encode({
      secret: fixtureSecret,
      salt: name,
      maxAge: 600,
      token: { githubId, csrf: 'fixture-csrf', authorizedUntil: Date.now() + 600_000 },
    });
    await context.addCookies([{ name, value, url: consoleUrl, httpOnly: true, sameSite: 'Lax' }]);
  }
  await authorize('43');
  expect((await context.request.get('/api/control/sessions')).status()).toBe(401);
  await authorize('42');
  const health = await context.request.get('/api/control/health');
  expect(await health.json()).toEqual({ status: 'ok' });
  expect((await context.request.get('/api/control/sessions')).status()).toBe(200);
  expect((await context.request.post('/api/control/sessions', { data: {} })).status()).toBe(403);

  await page.goto('/sessions');
  await expect(page.getByText('セッションがありません。')).toBeVisible();
  expect(await page.content()).not.toContain(fixtureBearer);
  await page.getByRole('button', { name: '＋ 新しいセッション', exact: true }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('検証セッション');
  await page
    .getByLabel('GitHub リポジトリ', { exact: true })
    .fill('https://github.com/example/console');
  await page.getByRole('button', { name: 'セッションを作成' }).click();
  await expect(page.getByRole('heading', { name: '検証セッション' })).toBeVisible();
  expect((await metrics()).history).toBe(0);
  const details = page.getByRole('button', { name: '詳細', exact: true });
  const detailsPanel = page.getByRole('complementary', { name: '実行の詳細' });
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await details.click();
  await expect(detailsPanel).toBeVisible();
  await details.click();
  await expect(detailsPanel).toBeHidden();

  await page.getByLabel('状態で絞り込む').selectOption('busy');
  await expect(page.getByRole('link', { name: /検証セッション/ })).toHaveCount(0);
  await page.getByLabel('状態で絞り込む').selectOption('');
  await expect(page.getByRole('link', { name: /検証セッション/ })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'セッションを検索' });
  await search.fill('別のリポジトリ');
  await expect(page.getByText('検索に一致するセッションがありません。')).toBeVisible();
  await expect(page.getByRole('link', { name: /検証セッション/ })).toHaveCount(0);
  await search.fill('検証 EXAMPLE/CONSOLE');
  await expect(page.getByRole('link', { name: /検証セッション.*example\/console/ })).toBeVisible();
  await search.clear();

  const prompt = page.getByRole('textbox', { name: 'OpenCode への指示' });
  const settings = page.locator('.composer-options summary');
  await expect(settings).toContainText('モデル 既定');
  await settings.click();
  await page.getByRole('textbox', { name: 'モデル', exact: true }).fill('opencode-go/example');
  await expect(settings).toContainText('opencode-go/example');
  await page.getByRole('button', { name: 'セッションの既定値に戻す' }).click();
  await expect(settings).toContainText('モデル 既定');
  await settings.click();
  await prompt.fill('最初の指示');
  await prompt.press('Shift+Enter');
  await expect(prompt).toHaveValue('最初の指示\n');
  await prompt.fill('最初の指示');
  await prompt.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
    ),
  );
  expect((await metrics()).sends).toBe(0);
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('最初の指示');
  await page.getByRole('button', { name: '送信を再試行 ↑' }).click();
  await expect(page.getByText('日本語の応答です。', { exact: true })).toHaveCount(1);
  await expect(page.getByText('二件目の応答。', { exact: true })).toHaveCount(1);
  await expect(page.locator('pre code')).toHaveText('const answer = 42;\n');
  await expect(page.getByRole('img', { name: '画像の説明' })).toHaveCount(0);
  await expect(page.locator('[data-fixture-html]')).toHaveCount(0);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'コードをコピー' }).click();
  await expect(page.getByText('コピーしました', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const answer = 42;\n');
  await page.getByText('ツールの進捗（1）', { exact: true }).click();
  await page.getByText('src/index.ts', { exact: true }).click();
  await expect(page.getByText('ファイルが見つかりません。', { exact: true })).toBeVisible();
  expect(await metrics()).toMatchObject({ sends: 2, turnCount: 1, aborts: 0 });
  expect((await metrics()).cursors).toContain('1');
  await expect(prompt).toHaveValue('');

  await details.click();
  await page.getByRole('link', { name: /最初の指示/ }).click();
  await expect(page).toHaveURL(/\?turn=trn_BROWSER2$/);
  await page.reload();
  await expect(page.getByText('日本語の応答です。', { exact: true })).toHaveCount(1);
  await details.click();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByRole('button', { name: '起動して履歴を読む' })).toBeVisible();
  expect((await metrics()).history).toBe(0);
  await expect(page.getByText('vol_BROWSER')).toBeVisible();
  await page.getByRole('button', { name: '起動して履歴を読む' }).click();
  await expect(page.getByText('保存済みの応答。', { exact: true })).toHaveCount(1);
  await expect(page.getByText('日本語の応答です。', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '以前の会話を取得' }).click();
  await expect(page.getByRole('button', { name: '以前の会話を取得' })).toHaveCount(0);
  await expect(page.getByText('保存済みの応答。', { exact: true })).toHaveCount(1);

  await page.getByRole('button', { name: '設定を編集' }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('更新後の名前');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('heading', { name: '更新後の名前' })).toBeVisible();
  await prompt.fill('中断の競合');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeDisabled();
  await expect(page.locator('#trn_BROWSER3').getByText('日本語の', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Cloud OpenCode', exact: true }).click();
  await expect(page).toHaveURL(/\/sessions$/);
  await expect.poll(async () => (await metrics()).activeDisconnects).toBeGreaterThan(0);
  expect((await metrics()).aborts).toBe(0);
  await page.getByRole('link', { name: /更新後の名前/ }).click();
  await expect(page.locator('#trn_BROWSER3').getByText('日本語の', { exact: true })).toBeVisible();
  await page
    .locator('form.composer')
    .getByRole('button', { name: 'Turn を中断', exact: true })
    .click();
  await expect(
    page.getByText('中断リクエストを受け付けました。Turn の結果を確認しています。'),
  ).toBeVisible();
  await expect(
    page.locator('#trn_BROWSER3').getByRole('status').filter({ hasText: '完了' }),
  ).toBeVisible();
  expect(await metrics()).toMatchObject({ aborts: 1, stops: 1 });

  await page.getByRole('button', { name: '停止', exact: true }).click();
  const start = page.getByRole('button', { name: '起動', exact: true });
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page.getByText('Runtime の起動を受け付けました。')).toBeVisible();

  await prompt.fill('復旧要求');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'fixture_request' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '送信 ↑', exact: true })).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(details).toHaveAttribute('aria-haspopup', 'dialog');
  await details.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '実行の詳細' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).toBeFocused();
  expect(await page.locator('body').evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    390,
  );
  await details.click();
  await page.getByRole('button', { name: 'セッションを削除', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'セッションを削除しますか？' })).toContainText(
    '更新後の名前',
  );
  await page.getByRole('button', { name: '削除を実行' }).click();
  await expect(page.getByRole('button', { name: '設定を編集' })).toBeDisabled();
  await expect(page).toHaveURL(/\/sessions$/);
  await page.getByRole('button', { name: 'セッション', exact: true }).click();
  await expect(
    page
      .getByRole('dialog', { name: 'セッション', exact: true })
      .getByText('セッションがありません。'),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page).toHaveURL(/\/login/);
  expect((await context.request.get('/api/control/sessions')).status()).toBe(401);
  expect(errors).toEqual([]);
});

test('scoped history failure leaves stopped Sessions ready for a new Turn', async ({
  page,
  context,
}) => {
  const name = 'authjs.session-token';
  const value = await encode({
    secret: fixtureSecret,
    salt: name,
    maxAge: 600,
    token: { githubId: '42', csrf: 'fixture-csrf', authorizedUntil: Date.now() + 600_000 },
  });
  await context.addCookies([{ name, value, url: consoleUrl, httpOnly: true, sameSite: 'Lax' }]);
  const id = 'ses_SCOPEDbrowser';
  let phase = 'stopping';
  const session = {
    id,
    ownerId: 'own_fixture',
    title: 'Scoped browser Session',
    opencodeSessionId: 'ses_opencode',
    activeTurnId: null,
    agent: null,
    model: null,
    source: null,
    network: { domains: [] },
    volume: { id: 'vol_fixture', provider: 'vercel_drive', expiresAt: null, lastPersistedAt: null },
    metadata: {},
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    lastActivityAt: null,
  };
  await page.route(new RegExp(`/api/control/sessions/${id}(?:/|[?]|$)`), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/turns')) return route.fulfill({ json: { items: [], nextCursor: null } });
    if (path.endsWith('/messages'))
      return route.fulfill({
        status: 503,
        json: {
          type: 'about:blank',
          title: 'HISTORY_UNAVAILABLE',
          status: 503,
          code: 'HISTORY_UNAVAILABLE',
          requestId: 'req_history',
        },
      });
    return route.fulfill({ json: { ...session, phase } });
  });
  await page.goto(`/sessions/${id}`);
  await expect(page.getByRole('heading', { name: session.title })).toBeVisible();
  const prompt = page.getByRole('textbox', { name: 'OpenCode への指示' });
  const send = page.getByRole('button', { name: '送信 ↑', exact: true });
  await prompt.fill('次の Turn');
  await expect(send).toBeDisabled();
  phase = 'stopped';
  await page.reload();
  await expect(prompt).toBeVisible();
  await prompt.fill('次の Turn');
  await expect(send).toBeEnabled();
  await expect(page.getByRole('button', { name: '起動して履歴を読む' })).toHaveCount(0);
  await page.getByRole('button', { name: '会話履歴を取得' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: '会話履歴を取得できません' }),
  ).toBeVisible();
  await expect(send).toBeEnabled();
});
