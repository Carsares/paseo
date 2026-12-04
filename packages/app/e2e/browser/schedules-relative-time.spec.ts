import { expect, test, type Page } from "../support/fixtures";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { buildSchedulesRoute } from "../../src/utils/host-routes";

interface ScheduleSeedClient {
  scheduleCreate(input: {
    prompt: string;
    name?: string;
    cadence: { type: "cron"; expression: string };
    target: {
      type: "new-agent";
      config: {
        provider: "mock";
        cwd: string;
        model: string;
        modeId: string;
        title: string;
        archiveOnFinish?: boolean;
      };
    };
    runOnCreate: boolean;
  }): Promise<{ schedule: { id: string; createdAt: string } | null; error: string | null }>;
  schedulePause(input: { id: string }): Promise<{ error: string | null }>;
  scheduleRunOnce(input: { id: string }): Promise<{ error: string | null }>;
  scheduleDelete(input: { id: string }): Promise<{ error: string | null }>;
  scheduleWorkbenchListPlans(): Promise<{
    plans: Array<{ id: string; lastRunAt: string | null }>;
  }>;
}

interface SeededSchedule {
  id: string;
  createdAt: number;
}

function schedulePlanRowTestId(serverId: string, scheduleId: string): string {
  return `schedule-workbench-plan-${encodeURIComponent(serverId)}::${encodeURIComponent(scheduleId)}`;
}

async function seedSchedule(
  workspace: SeededWorkspace,
  name: string,
  options: { model?: string; pause?: boolean } = {},
): Promise<SeededSchedule> {
  const client = workspace.client as unknown as ScheduleSeedClient;
  const result = await client.scheduleCreate({
    prompt: "Say hello from the scheduled agent.",
    name,
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: {
      type: "new-agent",
      config: {
        provider: "mock",
        cwd: workspace.repoPath,
        model: options.model ?? "ten-second-stream",
        modeId: "load-test",
        title: name,
        archiveOnFinish: true,
      },
    },
    runOnCreate: false,
  });
  if (!result.schedule) {
    throw new Error(result.error ?? "Failed to seed schedule");
  }
  const { id, createdAt } = result.schedule;
  if (options.pause !== false) {
    const paused = await client.schedulePause({ id });
    if (paused.error) {
      throw new Error(paused.error);
    }
  }
  return { id, createdAt: Date.parse(createdAt) };
}

async function runAndPauseSchedule(
  workspace: SeededWorkspace,
  scheduleId: string,
): Promise<number> {
  const client = workspace.client as unknown as ScheduleSeedClient;
  const runResult = await client.scheduleRunOnce({ id: scheduleId });
  if (runResult.error) {
    throw new Error(runResult.error);
  }
  let lastRunAt: string | null = null;
  await expect
    .poll(
      async () => {
        const list = await client.scheduleWorkbenchListPlans();
        lastRunAt = list.plans.find((plan) => plan.id === scheduleId)?.lastRunAt ?? null;
        return lastRunAt;
      },
      { timeout: 30_000 },
    )
    .not.toBeNull();
  const paused = await client.schedulePause({ id: scheduleId });
  if (paused.error) {
    throw new Error(paused.error);
  }
  return Date.parse(lastRunAt!);
}

async function routeLegacyHostWithoutWorkbench(page: Page): Promise<() => number> {
  let workbenchRequests = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      if (typeof frame === "string") {
        const envelope = JSON.parse(frame) as { message?: { type?: string }; type?: string };
        const messageType = envelope.message?.type ?? envelope.type;
        if (typeof messageType === "string" && messageType.startsWith("schedule.workbench.")) {
          workbenchRequests += 1;
        }
      }
      server.send(frame);
    });
    server.onMessage((frame) => {
      if (typeof frame === "string") {
        const envelope = JSON.parse(frame) as {
          message?: { payload?: { status?: string; features?: Record<string, unknown> } };
          payload?: { status?: string; features?: Record<string, unknown> };
        };
        const payload = envelope.message?.payload ?? envelope.payload;
        if (payload?.status === "server_info" && payload.features) {
          delete payload.features.scheduleWorkbench;
          browser.send(JSON.stringify(envelope));
          return;
        }
      }
      browser.send(frame);
    });
  });
  return () => workbenchRequests;
}

async function deleteSeededSchedule(workspace: SeededWorkspace, id: string): Promise<void> {
  const client = workspace.client as unknown as ScheduleSeedClient;
  const result = await client.scheduleDelete({ id });
  if (result.error) {
    throw new Error(result.error);
  }
}

/** Opens Schedules with the browser clock frozen at `time`, so the page cannot age it. */
async function openSchedulesAt(page: Page, time: number): Promise<void> {
  await page.clock.install({ time });
  await page.goto(buildSchedulesRoute());
}

async function letTimePass(page: Page, duration: string): Promise<void> {
  await page.clock.fastForward(duration);
}

async function expectLegacyRowText(page: Page, scheduleId: string, text: string): Promise<void> {
  await expect(page.getByTestId(`schedule-row-${scheduleId}`)).toContainText(text, {
    timeout: 30_000,
  });
}

async function expectModernPlanRowText(
  page: Page,
  serverId: string,
  scheduleId: string,
  text: string,
): Promise<void> {
  await expect(page.getByTestId(schedulePlanRowTestId(serverId, scheduleId))).toContainText(text, {
    timeout: 30_000,
  });
}

test.describe("Schedule relative timestamps", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  test.afterEach(async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanupTasks.toReversed()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    cleanupTasks.length = 0;
    if (failures.length > 0) {
      throw new AggregateError(failures, "Test cleanup failed");
    }
  });

  test("an idle legacy schedule row keeps its created age current", async ({ page }) => {
    const workspace = await seedWorkspace({
      repoPrefix: "schedule-relative-time-legacy-",
      git: false,
    });
    cleanupTasks.push(() => workspace.cleanup());
    const schedule = await seedSchedule(workspace, `Legacy relative time ${Date.now()}`);
    cleanupTasks.push(() => deleteSeededSchedule(workspace, schedule.id));

    const getWorkbenchRequests = await routeLegacyHostWithoutWorkbench(page);
    await openSchedulesAt(page, schedule.createdAt);
    await expect(page.getByTestId("schedules-legacy-view")).toBeVisible({ timeout: 30_000 });
    await expectLegacyRowText(page, schedule.id, "Created just now");

    await letTimePass(page, "03:00");

    await expectLegacyRowText(page, schedule.id, "Created 3m ago");
    expect(getWorkbenchRequests()).toBe(0);
  });

  test("a modern workbench plan row keeps its last-run relative time current", async ({ page }) => {
    const workspace = await seedWorkspace({
      repoPrefix: "schedule-relative-time-modern-",
      git: false,
    });
    cleanupTasks.push(() => workspace.cleanup());
    const serverId = getServerId();

    const neverRun = await seedSchedule(workspace, `Never run ${Date.now()}`);
    cleanupTasks.push(() => deleteSeededSchedule(workspace, neverRun.id));

    const ran = await seedSchedule(workspace, `Modern relative time ${Date.now()}`, {
      model: "e2e-fast-stream",
      pause: false,
    });
    cleanupTasks.push(() => deleteSeededSchedule(workspace, ran.id));
    const lastRunMs = await runAndPauseSchedule(workspace, ran.id);

    await openSchedulesAt(page, lastRunMs);
    await expectModernPlanRowText(page, serverId, neverRun.id, "Never run");
    await expectModernPlanRowText(page, serverId, ran.id, "Last just now");

    await letTimePass(page, "03:00");

    await expectModernPlanRowText(page, serverId, ran.id, "Last 3m ago");
  });
});
