import { beijingDateKey } from "./scheduler.js";
import { summarizeResults } from "./results.js";
import { classifyEntry } from "../shared/task-policy.js";
import { rememberTask, taskMemoryKey } from "../shared/task-memory.js";
import { createRandomSearchQuery } from "../shared/search-query.js";
import { extractExploreSearchQueries } from "../shared/explore-search.js";
import { normalizeCustomSearchCount, normalizeDailySearchProgress } from "../shared/daily-search.js";

function serializeError(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    if (typeof error.message === "string") return error.message;
    if (typeof error.reason === "string") return error.reason;
    if (typeof error.code === "string") return error.code;
    try {
      return JSON.stringify(error);
    } catch {
      return "UNKNOWN_ERROR_OBJECT";
    }
  }
  return String(error);
}

export function createClaimRunner({
  driver,
  storage,
  logger = console,
  now = () => new Date(),
}) {
  let activeRun = null;

  const execute = async (trigger, context = {}) => {
    const startedAt = now();
    const run = {
      runId: `claim-${startedAt.getTime()}`,
      trigger,
      status: "running",
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      phase: "collecting",
      progress: null,
      currentStep: {
        title: "正在识别积分入口",
        section: "任务识别",
        status: "running",
      },
      results: [],
      summary: { total: 0, completed: 0, skipped: 0, failed: 0 },
    };

    await storage.set({ currentRun: run });
    if (typeof driver.showProgress === "function") {
      try {
        await driver.showProgress(context);
      } catch (error) {
        logger.warn("[Rewards Auto Claim] PROGRESS_PANEL_FAILED", serializeError(error));
      }
    }
    const stored = await storage.get(["taskMemory", "dailySearchProgress"]);
    let taskMemory = stored.taskMemory ?? {};
    const runDateKey = beijingDateKey(startedAt);
    let dailySearchProgress = normalizeDailySearchProgress(stored.dailySearchProgress, runDateKey);

    const recordTask = (entry, decision, outcome) => {
      taskMemory = rememberTask(taskMemory, {
        entry,
        decision,
        outcome,
        observedAt: now().toISOString(),
        dateKey: runDateKey,
      });
    };

    try {
      const catalog = await driver.loadCatalog(context);
      const canRefreshClaims = typeof driver.refreshDashboard === "function";
      if (canRefreshClaims) {
        catalog.entries = (catalog.entries ?? []).filter((entry) => entry.action !== "claim-points");
      }
      logger.info("[Rewards Auto Claim] CATALOG_LOADED", {
        entries: catalog.entries?.length ?? 0,
        missingSections: catalog.missingSections ?? [],
      });
      run.phase = "executing";
      run.progress = { current: 0, total: catalog.entries?.length ?? 0 };
      run.currentStep = {
        title: `已识别 ${run.progress.total} 个积分入口`,
        section: "任务识别",
        status: "completed",
        index: 0,
        total: run.progress.total,
      };

      for (const section of catalog.missingSections ?? []) {
        run.results.push({
          scope: "section",
          section,
          title: section,
          outcome: "FAILED",
          reason: "SECTION_NOT_FOUND",
          durationMs: 0,
        });
      }

      run.summary = summarizeResults(run.results);
      await storage.set({ currentRun: run });

      let claimsRefreshed = !canRefreshClaims;
      let searchStreakAttempted = false;
      for (let entryIndex = 0; entryIndex < (catalog.entries ?? []).length || !claimsRefreshed; entryIndex += 1) {
        if (entryIndex === catalog.entries.length && !claimsRefreshed) {
          claimsRefreshed = true;
          run.currentStep = { title: "正在检查本轮可领取积分", section: "待领取积分", status: "running" };
          await storage.set({ currentRun: run });
          try {
            const refreshed = await driver.refreshDashboard(context);
            catalog.entries.push(...refreshed.entries.filter((entry) => entry.action === "claim-points"));
            run.progress.total = catalog.entries.length;
          } catch (error) {
            run.results.push({ scope: "section", section: "待领取积分", title: "积分领取检查", outcome: "FAILED", reason: serializeError(error), durationMs: 0 });
          }
          if (entryIndex >= catalog.entries.length) break;
        }
        const entry = catalog.entries[entryIndex];
        run.currentStep = {
          title: entry.title || "未命名入口",
          section: entry.section || "积分任务",
          status: "running",
          index: entryIndex + 1,
          total: run.progress.total,
        };
        await storage.set({ currentRun: run });

        const recognition = classifyEntry(entry);
        const previous = taskMemory[taskMemoryKey(entry)];
        let decision =
          trigger !== "manual" &&
          entry.action !== "claim-points" &&
          recognition.decision === "ELIGIBLE" &&
          previous?.lastCompletedDate === runDateKey
            ? {
              decision: "SKIPPED",
              reason: "ALREADY_TRIGGERED_TODAY",
              rewardPoints: recognition.rewardPoints,
            }
            : recognition;
        if (decision.decision === "ELIGIBLE" && recognition.reason === "SEARCH_STREAK" && searchStreakAttempted) {
          decision = { ...recognition, decision: "SKIPPED", reason: "SEARCH_STREAK_ALREADY_ATTEMPTED" };
        }
        const itemStartedAt = now().getTime();

        if (decision.decision === "SKIPPED") {
          const result = {
            ...entry,
            scope: "entry",
            outcome: "SKIPPED",
            reason: decision.reason,
            rewardPoints: decision.rewardPoints,
            durationMs: 0,
          };
          run.results.push(result);
          recordTask(entry, recognition, result.outcome);
          logger.warn("[Rewards Auto Claim] SKIPPED", result);
          run.currentStep.status = "skipped";
          run.progress.current = entryIndex + 1;
          run.summary = summarizeResults(run.results);
          await storage.set({ currentRun: run, taskMemory });
          continue;
        }

        try {
          if (recognition.reason === "SEARCH_STREAK") searchStreakAttempted = true;
          let actionContext = context;
          if (recognition.reason === "SEARCH_STREAK") {
            actionContext = { ...context, searchQuery: createRandomSearchQuery() };
          } else if (recognition.reason === "EXPLORE_SEARCH") {
            const exploreQueries = extractExploreSearchQueries(entry);
            if (exploreQueries.length === 0) throw new Error("EXPLORE_SEARCH_QUERY_UNAVAILABLE");
            actionContext = { ...context, exploreQueries };
          }
          const actionResult = entry.kind === "link"
            ? await driver.executeLink(entry, actionContext)
            : await driver.executeButton(entry, actionContext);
          let outcome = "COMPLETED";
          let reason = actionResult?.reason ?? "ACTION_TRIGGERED";

          if (entry.source === "quest" && typeof driver.refreshQuest === "function") {
            try {
              const refreshed = await driver.refreshQuest(entry, context);
              const previousProgress = Number(entry.questProgress?.current);
              const refreshedProgress = Number(refreshed.progress?.current);
              if (
                Number.isFinite(previousProgress) &&
                Number.isFinite(refreshedProgress) &&
                refreshedProgress <= previousProgress
              ) {
                outcome = "SKIPPED";
                reason = entry.signals?.waits24Hours
                  ? "WAITING_24_HOURS"
                  : "PROGRESS_NOT_ADVANCED";
              }
              const knownKeys = new Set(catalog.entries.map((candidate) => taskMemoryKey(candidate)));
              const discovered = (refreshed.entries ?? []).filter((candidate) => {
                const key = taskMemoryKey(candidate);
                if (knownKeys.has(key)) return false;
                knownKeys.add(key);
                return true;
              });
              if (discovered.length > 0) {
                catalog.entries.splice(entryIndex + 1, 0, ...discovered);
                run.progress.total = catalog.entries.length;
              }
              logger.info("[Rewards Auto Claim] QUEST_RESCANNED", {
                parentTitle: entry.parentTitle,
                previousProgress: Number.isFinite(previousProgress) ? previousProgress : null,
                refreshedProgress: Number.isFinite(refreshedProgress) ? refreshedProgress : null,
                discovered: discovered.length,
                total: catalog.entries.length,
              });
            } catch (error) {
              logger.warn("[Rewards Auto Claim] QUEST_RESCAN_FAILED", serializeError(error));
            }
          }

          const result = {
            ...entry,
            ...actionResult,
            scope: "entry",
            outcome,
            reason,
            rewardPoints: decision.rewardPoints,
            durationMs: now().getTime() - itemStartedAt,
          };
          run.results.push(result);
          recordTask(entry, recognition, result.outcome);
          if (outcome === "COMPLETED") {
            logger.info("[Rewards Auto Claim] COMPLETED", result);
            run.currentStep.status = "completed";
          } else {
            logger.warn("[Rewards Auto Claim] TRIGGERED_WITHOUT_PROGRESS", result);
            run.currentStep.status = "skipped";
          }
        } catch (error) {
          const result = {
            ...entry,
            scope: "entry",
            outcome: "FAILED",
            reason: serializeError(error),
            rewardPoints: decision.rewardPoints,
            durationMs: now().getTime() - itemStartedAt,
          };
          run.results.push(result);
          recordTask(entry, recognition, result.outcome);
          logger.warn(`[Rewards Auto Claim] FAILED: ${result.reason}`);
          run.currentStep.status = "failed";
        }

        run.progress.current = entryIndex + 1;
        run.summary = summarizeResults(run.results);
        await storage.set({ currentRun: run, taskMemory });
      }

      if (typeof driver.runDailySearches === "function") {
        const searchStartedAt = now().getTime();
        run.phase = "daily-search";
        run.progress.total += 1;
        run.currentStep = {
          title: `每日搜索 ${dailySearchProgress.completed}/20`,
          section: "每日搜索",
          status: "running",
          index: run.progress.total,
          total: run.progress.total,
        };
        await storage.set({ currentRun: run });
        const result = {
          scope: "entry", section: "每日搜索", title: "每日搜索",
          completedSearches: dailySearchProgress.completed, pointsVerified: false, rewardPoints: null,
        };
        try {
          if (beijingDateKey(now()) !== runDateKey) throw new Error("DAILY_SEARCH_DATE_CHANGED");
          if (dailySearchProgress.completed >= 20) {
            Object.assign(result, { outcome: "SKIPPED", reason: "DAILY_SEARCH_ALREADY_COMPLETED" });
          } else {
            const searchResult = await driver.runDailySearches({
              ...context,
              dateKey: runDateKey,
              progress: dailySearchProgress,
              async onProgress(progress) {
                dailySearchProgress = normalizeDailySearchProgress(progress, runDateKey);
                run.currentStep.title = `每日搜索 ${dailySearchProgress.completed}/20`;
                await storage.set({ currentRun: run, dailySearchProgress });
              },
            });
            if (searchResult?.reason !== "DAILY_SEARCH_COMPLETED" || dailySearchProgress.completed !== 20) {
              throw new Error("DAILY_SEARCH_NOT_CONFIRMED");
            }
            Object.assign(result, searchResult, { outcome: "COMPLETED" });
          }
          run.currentStep.status = result.outcome === "SKIPPED" ? "skipped" : "completed";
          logger.info("[Rewards Auto Claim] DAILY_SEARCH_FINISHED", result);
        } catch (error) {
          Object.assign(result, {
            outcome: "FAILED",
            reason: serializeError(error),
            completedSearches: dailySearchProgress.completed,
          });
          run.currentStep.status = "failed";
          logger.warn(`[Rewards Auto Claim] DAILY_SEARCH_FAILED: ${result.reason}`);
        }
        result.title = `每日搜索 ${dailySearchProgress.completed}/20`;
        result.durationMs = now().getTime() - searchStartedAt;
        run.results.push(result);
        run.progress.current = run.progress.total;
        run.summary = summarizeResults(run.results);
        await storage.set({ currentRun: run, dailySearchProgress });
      }

      if (context.targetTabId && typeof driver.restore === "function") {
        run.phase = "returning";
        run.currentStep = {
          title: "正在返回积分页面",
          section: "运行状态",
          status: "running",
          index: run.progress.current,
          total: run.progress.total,
        };
        await storage.set({ currentRun: run, taskMemory });
        try {
          await driver.restore(context);
        } catch (error) {
          logger.warn("[Rewards Auto Claim] RESTORE_FAILED", serializeError(error));
        }
      }

      run.status = "completed";
    } catch (error) {
      run.status = "aborted";
      run.phase = "failed";
      run.currentStep = {
        title: "执行过程已中断",
        section: "运行状态",
        status: "failed",
      };
      const reason = serializeError(error);
      const result = {
        scope: "page",
        title: "积分页面",
        outcome: "FAILED",
        reason,
        durationMs: now().getTime() - startedAt.getTime(),
      };
      run.results.push(result);
      logger.warn(`[Rewards Auto Claim] ABORTED: ${reason}`);
      await storage.set({ currentRun: run, taskMemory });
    } finally {
      try {
        await driver.cleanup();
      } catch (error) {
        logger.warn("[Rewards Auto Claim] CLEANUP_FAILED", serializeError(error));
      }
    }

    run.finishedAt = now().toISOString();
    run.phase = "finished";
    const failureReason = run.results.findLast((result) => result.outcome === "FAILED")?.reason;
    run.currentStep = {
      title: run.status === "completed"
        ? "本轮任务检查完成"
        : `执行过程已中断：${failureReason || "未知原因"}`,
      section: "运行状态",
      status: run.status === "completed" ? "completed" : "failed",
    };
    run.summary = summarizeResults(run.results);
    const finalState = { currentRun: null, lastRun: run, taskMemory };
    if (trigger !== "manual") {
      finalState.lastAutomaticDate = beijingDateKey(now());
    }
    await storage.set(finalState);
    logger.info("[Rewards Auto Claim] RUN_FINISHED", run.summary);
    return run;
  };

  const executeCustomSearch = async (targetCount, context = {}) => {
    const startedAt = now();
    const runDateKey = beijingDateKey(startedAt);
    const run = {
      runId: `custom-search-${startedAt.getTime()}`,
      trigger: "custom_search",
      status: "running",
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      phase: "custom-search",
      progress: { current: 0, total: targetCount },
      currentStep: {
        title: `主动搜索 0/${targetCount}`,
        section: "主动搜索",
        status: "running",
        index: 0,
        total: targetCount,
      },
      results: [],
      summary: { total: 0, completed: 0, skipped: 0, failed: 0 },
    };

    await storage.set({ currentRun: run });
    if (typeof driver.showProgress === "function") {
      try {
        await driver.showProgress(context);
      } catch (error) {
        logger.warn("[Rewards Auto Claim] PROGRESS_PANEL_FAILED", serializeError(error));
      }
    }

    const stored = await storage.get(["dailySearchProgress"]);
    let dailySearchProgress = normalizeDailySearchProgress(stored.dailySearchProgress, runDateKey);
    let completedSearches = 0;
    const searchStartedAt = startedAt.getTime();
    const result = {
      scope: "entry",
      section: "主动搜索",
      title: `主动搜索 0/${targetCount}`,
      completedSearches: 0,
      targetSearches: targetCount,
      pointsVerified: false,
      rewardPoints: null,
    };

    try {
      if (typeof driver.runDailySearches !== "function") {
        throw new Error("SEARCH_SUBMIT_UNAVAILABLE");
      }
      if (beijingDateKey(now()) !== runDateKey) throw new Error("DAILY_SEARCH_DATE_CHANGED");

      const searchResult = await driver.runDailySearches({
        ...context,
        mode: "custom",
        targetCount,
        dateKey: runDateKey,
        progress: { dateKey: runDateKey, completed: 0, queries: dailySearchProgress.queries },
        async onProgress(progress) {
          const nextCompleted = Number.isInteger(progress?.completed) ? progress.completed : completedSearches;
          completedSearches = Math.max(completedSearches, Math.min(targetCount, nextCompleted));
          // Merge newly used terms for same-day deduplication without altering daily 20/20 count.
          dailySearchProgress = normalizeDailySearchProgress(
            { dateKey: runDateKey, completed: dailySearchProgress.completed, queries: progress?.queries ?? dailySearchProgress.queries },
            runDateKey,
          );
          run.progress.current = completedSearches;
          run.currentStep = {
            title: `主动搜索 ${completedSearches}/${targetCount}`,
            section: "主动搜索",
            status: "running",
            index: completedSearches,
            total: targetCount,
          };
          await storage.set({ currentRun: run, dailySearchProgress });
        },
      });
      if (searchResult?.reason !== "CUSTOM_SEARCH_COMPLETED" || completedSearches !== targetCount) {
        throw new Error("CUSTOM_SEARCH_NOT_CONFIRMED");
      }
      Object.assign(result, searchResult, { outcome: "COMPLETED" });
      run.currentStep.status = "completed";
      logger.info("[Rewards Auto Claim] CUSTOM_SEARCH_FINISHED", result);

      if (context.targetTabId && typeof driver.restore === "function") {
        run.phase = "returning";
        run.currentStep = {
          title: "正在返回积分页面",
          section: "运行状态",
          status: "running",
          index: completedSearches,
          total: targetCount,
        };
        await storage.set({ currentRun: run, dailySearchProgress });
        try {
          await driver.restore(context);
        } catch (error) {
          logger.warn("[Rewards Auto Claim] RESTORE_FAILED", serializeError(error));
        }
      }
      run.status = "completed";
    } catch (error) {
      Object.assign(result, {
        outcome: "FAILED",
        reason: serializeError(error),
        completedSearches,
      });
      run.currentStep.status = "failed";
      run.status = "completed";
      logger.warn(`[Rewards Auto Claim] CUSTOM_SEARCH_FAILED: ${result.reason}`);
    } finally {
      try {
        await driver.cleanup();
      } catch (error) {
        logger.warn("[Rewards Auto Claim] CLEANUP_FAILED", serializeError(error));
      }
    }

    result.title = `主动搜索 ${completedSearches}/${targetCount}`;
    result.durationMs = now().getTime() - searchStartedAt;
    run.results.push(result);
    run.progress.current = completedSearches;
    run.finishedAt = now().toISOString();
    run.phase = "finished";
    run.currentStep = {
      title: result.outcome === "COMPLETED"
        ? `主动搜索已完成（${completedSearches}/${targetCount}）`
        : `主动搜索已停止（${completedSearches}/${targetCount}）`,
      section: "主动搜索",
      status: result.outcome === "COMPLETED" ? "completed" : "failed",
    };
    run.summary = summarizeResults(run.results);
    await storage.set({ currentRun: null, lastRun: run, dailySearchProgress });
    logger.info("[Rewards Auto Claim] CUSTOM_SEARCH_RUN_FINISHED", run.summary);
    return run;
  };

  return {
    run(trigger = "manual", context = {}) {
      if (activeRun) return activeRun;
      activeRun = execute(trigger, context).finally(() => {
        activeRun = null;
      });
      return activeRun;
    },
    runCustomSearch(count, context = {}) {
      const targetCount = normalizeCustomSearchCount(count);
      if (!targetCount) return Promise.reject(new Error("CUSTOM_SEARCH_COUNT_INVALID"));
      if (activeRun) return activeRun;
      activeRun = executeCustomSearch(targetCount, context).finally(() => {
        activeRun = null;
      });
      return activeRun;
    },
    isRunning() {
      return activeRun !== null;
    },
  };
}
