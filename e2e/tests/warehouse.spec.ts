import { expect, test } from '@playwright/test';

test.describe('Offline-First Warehouse Scanner & Ops Replay E2E', () => {
  test('1. fulfills both waves online via SSE and syncs Simple/Detailed views', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');
    await expect(page.getByTestId('bin-qty-B-01-1')).toHaveText('5');
    await expect(page.getByTestId('bin-qty-C-02-4')).toHaveText('4');

    const trigger = page.getByTestId('scan-trigger-btn');
    for (let i = 0; i < 7; i++) {
      await trigger.click();
    }

    await expect(page.getByTestId('all-waves-done')).toBeVisible();
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('0');
    await expect(page.getByTestId('bin-qty-B-01-1')).toHaveText('2');
    await expect(page.getByTestId('bin-qty-C-02-4')).toHaveText('2');
    await expect(page.getByTestId('sql-trace-COMMITTED').first()).toBeVisible();

    await page.getByTestId('ui-detailed-btn').click();
    await expect(page.getByTestId('wave-status-W-104')).toHaveText('completed');
    await expect(page.getByTestId('wave-status-W-105')).toHaveText('completed');
  });

  test('2. persists IndexedDB queue across offline reload and flushes on OS reconnect', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');

    await page.getByTestId('chaos-offline').click();
    await page.getByTestId('scan-trigger-btn').click();
    await page.getByTestId('scan-trigger-btn').click();

    await expect(page.getByTestId('active-bin-code')).toHaveText('B-01-1');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');

    await page.getByTestId('reload-page-btn').click();
    await expect(page.getByTestId('idb-queue-list')).toContainText('queued');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');

    await page.getByTestId('chaos-online').click();
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('0');

    await context.setOffline(true);
    await page.getByTestId('scan-trigger-btn').click();
    await expect(page.getByTestId('idb-queue-list')).toContainText('queued');
    await expect(page.getByTestId('bin-qty-B-01-1')).toHaveText('5');

    await context.setOffline(false);
    await expect(page.getByTestId('bin-qty-B-01-1')).toHaveText('4');
  });

  test('3. deduplicates Ack-Drop retries and prevents negative stock under 5x parallel race', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');

    await page.getByTestId('chaos-ack_drop').click();
    await page.getByTestId('scan-trigger-btn').click();

    await expect(page.getByTestId('sql-trace-IDEMPOTENT_HIT')).toBeVisible({
      timeout: 8_000,
    });
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('1');
    await expect(page.getByTestId('idb-queue-list')).toContainText('synced (dedup)');

    await page.getByTestId('chaos-online').click();
    await page.getByTestId('race-5x-btn').click();

    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('0');
    await expect(page.getByTestId('sql-trace-DLQ_ROUTED').first()).toBeVisible();
  });

  test('4. isolates offline stock conflict into DLQ without blocking subsequent bin scans, then replays', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('2');

    await page.getByTestId('chaos-offline').click();
    await page.getByTestId('scan-trigger-btn').click();
    await page.getByTestId('scan-trigger-btn').click();
    await expect(page.getByTestId('active-bin-code')).toHaveText('B-01-1');
    await page.getByTestId('scan-trigger-btn').click();

    await page.getByTestId('rival-picker-btn').click();
    await expect(page.getByTestId('bin-qty-A-04-2')).toHaveText('0');

    await page.getByTestId('chaos-online').click();

    await expect(page.getByTestId('bin-qty-B-01-1')).toHaveText('4');
    const replayButtons = page.locator('[data-testid^="dlq-restock-replay-"]');
    await expect(replayButtons.first()).toBeVisible();

    await replayButtons.first().click();
    await expect(page.getByTestId('sql-trace-REPLAYED').first()).toBeVisible();
  });
});
