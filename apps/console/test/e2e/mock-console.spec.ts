import { expect, test } from '@playwright/test';
import { FORCE_CONSOLE_MOCK } from '../../src/mock/mode';
import { mockConsoleUrl } from './fixture';

test('opens and operates the demo without OAuth or a Control Plane', async ({ page, context }) => {
  test.skip(!FORCE_CONSOLE_MOCK);
  const relayCalls: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/control/')) relayCalls.push(request.url());
  });

  await page.goto(`${mockConsoleUrl}/login`);
  await expect(page).toHaveURL(`${mockConsoleUrl}/sessions`);
  await expect(page.getByText('デモモード', { exact: true })).toBeVisible();
  expect(await context.cookies()).toEqual([]);
  expect((await context.request.get(`${mockConsoleUrl}/api/control/sessions`)).status()).toBe(503);
  expect((await context.request.get(`${mockConsoleUrl}/api/auth/session`)).status()).toBe(404);

  await page.getByRole('link', { name: /Cloud OpenCode のデモ/ }).click();
  await expect(page.getByText(/クラウドで OpenCode のセッションを管理する/)).toBeVisible();
  await page.getByRole('button', { name: '＋ 新しいセッション', exact: true }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('デモで作ったセッション');
  await page.getByRole('button', { name: 'セッションを作成' }).click();
  await expect(page.getByRole('heading', { name: 'デモで作ったセッション' })).toBeVisible();

  const sampleReply = 'デモの応答です。指示を受け付け、会話履歴に保存しました。';
  const prompt = page.getByRole('textbox', { name: 'OpenCode への指示' });
  await prompt.fill('モックを確認する');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await expect(page.getByText(sampleReply, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'デモで作ったセッション' })).toBeVisible();
  await expect(page.getByText(sampleReply, { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: '会話履歴を取得' }).click();
  await expect(page.getByText(sampleReply, { exact: true })).toHaveCount(1);

  await prompt.fill('途中で中断する');
  await page.getByRole('button', { name: '送信 ↑', exact: true }).click();
  await page.getByRole('button', { name: 'Turn を中断' }).click();
  await expect(page.getByRole('status').filter({ hasText: /中断済み/ })).toBeVisible();
  expect(relayCalls).toEqual([]);
});
