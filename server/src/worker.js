/**
 * 活动任务进程：转码、转写、生成文案。
 * 与 HTTP API 分开启动，避免视频和模型调用拖住名片、合同接口。
 */
import { pool, ensureSchema, waitForDb } from './db.js';
import { startCrmScheduler } from './crm/scheduler.js';
import { createActivityWorker, recoverStuckJobs } from './activities/worker.js';

(async () => {
  try {
    await waitForDb();
    await ensureSchema();
    const recovered = await recoverStuckJobs(pool);
    if (recovered.requeued || recovered.failed) {
      console.log(
        `[activity-worker] 回收中断任务：重新排队 ${recovered.requeued}，标失败 ${recovered.failed}`
      );
    }
    const worker = createActivityWorker(pool, {
      filesDir: process.env.FILES_DIR || '/data/files',
      intervalMs: Number(process.env.ACTIVITY_WORKER_INTERVAL_MS || 3000),
    });
    worker.start();
    const stopCrm = startCrmScheduler(pool);
    console.log('[activity-worker] 已启动');

    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.on(sig, async () => {
        console.log(`[activity-worker] ${sig} 收到，正在退出`);
        worker.stop();
        stopCrm();
        await pool.end().catch(() => {});
        process.exit(0);
      });
    }
  } catch (err) {
    console.error('[activity-worker] 启动失败：', err.message);
    process.exit(1);
  }
})();
