import {
  activateExploreCard,
  activateRewardsLink,
  activateRewardsButton,
  collectDashboardEntries,
  collectQuestEntries,
  collectRewardsEntries,
} from "../content/page-actions.js";
import { solveImagePuzzle } from "../content/image-puzzle.js";
import { activateSearchStreakLink, submitBingSearch } from "../content/search-actions.js";
import { getSearchStreakProgress } from "../shared/search-streak.js";
import { extractExploreSearchQueries, isExploreSearchEntry } from "../shared/explore-search.js";
import { analyzeEntryFeatures } from "../shared/task-policy.js";
import { beijingDateKey } from "./scheduler.js";
import {
  normalizeCustomSearchCount,
  normalizeDailySearchProgress,
  createDailySearchDelay,
  selectDailySearchQuery,
  collectDailySearchTerms,
} from "../shared/daily-search.js";

const REWARDS_URL = "https://rewards.bing.com/earn";
const DASHBOARD_URL = "https://rewards.bing.com/dashboard";
const BING_HOME_URL = "https://www.bing.com/";
const CATALOG_SOURCES = [
  { key: "earn", url: REWARDS_URL, collector: collectRewardsEntries },
  { key: "dashboard", url: DASHBOARD_URL, collector: collectDashboardEntries },
];

function canScriptRewardsPage(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "bing.com" || url.hostname.endsWith(".bing.com"));
  } catch {
    return false;
  }
}

// Self-contained for chrome.scripting.executeScript.
function isBingSearchResultsReady() {
  return document.readyState === "complete" && Boolean(document.querySelector("#b_results"));
}

function catalogSignature(catalog) {
  return JSON.stringify({
    missingSections: catalog.missingSections,
    progress: catalog.progress ?? null,
    claimablePoints: catalog.claimablePoints ?? null,
    entries: catalog.entries.map(({ id, section, title, text, kind, url, disabled, action }) => ({
      id,
      section,
      title,
      text,
      kind,
      url,
      disabled,
      action,
    })),
  });
}

export function createChromeDriver({
  chromeApi,
  timeoutMs = 20_000,
  settleDelayMs = 1_500,
  catalogAttempts = 40,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now = () => new Date(),
}) {
  const createdTabs = new Set();

  const executeRewardsScript = async (options) => {
    const tab = await chromeApi.tabs.get(options.target.tabId);
    if (!canScriptRewardsPage(tab.url) ||
        (tab.pendingUrl && !canScriptRewardsPage(tab.pendingUrl))) {
      throw new Error("SCRIPTING_PAGE_UNSUPPORTED");
    }
    try {
      return await chromeApi.scripting.executeScript(options);
    } catch (error) {
      // The user can navigate away between the URL check and browser injection.
      if (error?.message?.includes("The extensions gallery cannot be scripted")) {
        throw new Error("SCRIPTING_PAGE_UNSUPPORTED");
      }
      throw error;
    }
  };

  const ensureProgressOverlay = async (tabId) => {
    try {
      await executeRewardsScript({
        target: { tabId },
        files: ["src/content/floating-widget.js", "src/content/progress-overlay.js"],
      });
      return true;
    } catch {
      // The target may have closed or navigated to a browser-internal page.
      return false;
    }
  };

  const removeTab = async (tabId) => {
    if (!createdTabs.has(tabId)) return;
    createdTabs.delete(tabId);
    try {
      await chromeApi.tabs.remove(tabId);
    } catch {
      // The user may have already closed the temporary tab.
    }
  };

  const createTab = async (url) => {
    const tab = await chromeApi.tabs.create({ url, active: false });
    createdTabs.add(tab.id);
    return tab;
  };

  const waitForTabLoaded = (tabId, { previousUrl, navigate } = {}) => new Promise((resolve, reject) => {
    let settled = false;
    let navigationComplete = !navigate;
    let completedTab = null;
    const timeoutId = setTimeout(() => finish(reject, new Error("TAB_LOAD_TIMEOUT")), timeoutMs);

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      chromeApi.tabs.onUpdated.removeListener(onUpdated);
      chromeApi.tabs.onRemoved.removeListener(onRemoved);
      callback(value);
    };
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId || changeInfo.status !== "complete" || tab.pendingUrl) return;
      if (navigationComplete) finish(resolve, tab);
      else completedTab = tab;
    };
    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) finish(reject, new Error("TAB_CLOSED"));
    };

    chromeApi.tabs.onUpdated.addListener(onUpdated);
    chromeApi.tabs.onRemoved.addListener(onRemoved);
    Promise.resolve()
      .then(async () => {
        // Listen before navigating so a fast redirect cannot complete unnoticed.
        if (navigate) await navigate();
        navigationComplete = true;
        if (settled) return;
        if (completedTab) return finish(resolve, completedTab);
        const tab = await chromeApi.tabs.get(tabId);
        // tabs.update can resolve while tabs.get still describes the old document.
        if (tab.status === "complete" && !tab.pendingUrl &&
            (!previousUrl || tab.url !== previousUrl)) finish(resolve, tab);
      })
      .catch((error) => finish(reject, error));
  });

  const navigateExistingTab = async (tabId, url, active = true) => {
    const currentTab = await chromeApi.tabs.get(tabId);
    if (currentTab.url === url && !currentTab.pendingUrl) {
      const loadedTab = currentTab.status === "complete"
        ? currentTab
        : waitForTabLoaded(tabId);
      const result = await loadedTab;
      if (active) await ensureProgressOverlay(tabId);
      return result;
    }

    const loadedTab = await waitForTabLoaded(tabId, {
      previousUrl: currentTab.url === url ? undefined : currentTab.url,
      navigate: () => chromeApi.tabs.update(tabId, { url, active }),
    });
    if (active) await ensureProgressOverlay(tabId);
    return loadedTab;
  };

  const collectOnce = async (tabId, collector, args = []) => {
    const results = await executeRewardsScript({
      target: { tabId },
      func: collector,
      args,
    });
    const catalog = results?.[0]?.result;
    if (!catalog || !Array.isArray(catalog.entries)) throw new Error("CATALOG_UNAVAILABLE");
    return catalog;
  };

  const collectStableCatalog = async (tabId, collector, args = [], requireClaimBalance = false) => {
    let previousSignature = null;
    let latest = null;

    for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
      latest = await collectOnce(tabId, collector, args);
      const signature = catalogSignature(latest);
      const ready = !requireClaimBalance || typeof latest.claimablePoints === "number";
      if (ready && latest.missingSections.length === 0 && signature === previousSignature) return latest;
      previousSignature = signature;
      if (attempt < catalogAttempts - 1) await delay(500);
    }

    if (!latest) throw new Error("CATALOG_UNAVAILABLE");
    if (requireClaimBalance && typeof latest.claimablePoints !== "number") {
      throw new Error("CLAIM_BALANCE_UNAVAILABLE");
    }
    return latest;
  };

  const completeSearchStreak = async (entry, { resultTab, sourceUrl, collector, collectorArgs = [], searchQuery, targetTabId }) => {
    // The helper waits for the hydrated form and submits once. Register the
    // navigation listener first so a fast native submission is observed.
    const searchResultTab = await waitForTabLoaded(resultTab.id, {
      previousUrl: resultTab.url,
      navigate: async () => {
        const results = await executeRewardsScript({
          target: { tabId: resultTab.id },
          func: submitBingSearch,
          args: [searchQuery],
        });
        if (!results?.[0]?.result?.submitted) throw new Error("SEARCH_SUBMIT_FAILED");
      },
    });
    if (!canScriptRewardsPage(searchResultTab.url) ||
        (searchResultTab.pendingUrl && !canScriptRewardsPage(searchResultTab.pendingUrl))) {
      throw new Error("SCRIPTING_PAGE_UNSUPPORTED");
    }
    const searchResultUrl = new URL(searchResultTab.url);
    const resultQueries = searchResultUrl.searchParams.getAll("q");
    if (!/^\/search\/?$/i.test(searchResultUrl.pathname) ||
        resultQueries.length !== 1 || resultQueries[0] !== searchQuery.trim()) {
      throw new Error("SEARCH_SUBMIT_NOT_CONFIRMED");
    }
    await delay(settleDelayMs);
    await navigateExistingTab(resultTab.id, sourceUrl, Boolean(targetTabId));
    for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
      const refreshed = await collectOnce(resultTab.id, collector, collectorArgs);
      const candidates = refreshed.entries.filter(candidate =>
        candidate.section === entry.section && candidate.title === entry.title,
      );
      const progress = candidates.length === 1 ? getSearchStreakProgress(candidates[0]) : null;
      if (progress && progress.current >= progress.total) {
        return { finalUrl: sourceUrl, reason: "SEARCH_STREAK_COMPLETED" };
      }
      if (attempt < catalogAttempts - 1) await delay(500);
    }
    throw new Error("SEARCH_STREAK_NOT_CONFIRMED");
  };

  const completeExploreSearch = async (entry, {
    sourceTab,
    sourceUrl,
    collector,
    collectorArgs = [],
    queries,
    targetTabId,
    consumeOpenedTab,
  }) => {
    const findCard = async () => {
      const refreshed = await collectOnce(sourceTab.id, collector, collectorArgs);
      const candidates = refreshed.entries.filter((candidate) =>
        candidate.section === entry.section &&
        candidate.title === entry.title &&
        candidate.kind === "link",
      );
      return candidates.length === 1 ? candidates[0] : null;
    };

    let currentCard = await findCard();
    if (!currentCard) throw new Error("LINK_NOT_UNIQUE");
    if (currentCard.disabled) throw new Error("EXPLORE_SEARCH_UNAVAILABLE");
    if (currentCard.signals?.completed === true) {
      return { finalUrl: sourceUrl, reason: "EXPLORE_SEARCH_COMPLETED" };
    }

    for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
      const query = queries[queryIndex];
      if (queryIndex > 0) {
        currentCard = await findCard();
        if (!currentCard) throw new Error("EXPLORE_SEARCH_NOT_CONFIRMED");
        if (currentCard.disabled) throw new Error("EXPLORE_SEARCH_UNAVAILABLE");
        if (currentCard.signals?.completed === true) {
          return { finalUrl: sourceUrl, reason: "EXPLORE_SEARCH_COMPLETED" };
        }
      }

      const activation = await executeRewardsScript({
        target: { tabId: sourceTab.id },
        func: activateExploreCard,
        args: [currentCard.id],
      });
      const activationResult = activation?.[0]?.result;
      if (!activationResult?.activated) throw new Error("EXPLORE_SEARCH_ACTIVATION_FAILED");
      await delay(settleDelayMs);

      const extraTabId = consumeOpenedTab();
      if (extraTabId) await removeTab(extraTabId);

      const destinationUrl = activationResult.url ?? currentCard.url ?? entry.url;
      const bingTab = await navigateExistingTab(sourceTab.id, destinationUrl, Boolean(targetTabId));
      if (!canScriptRewardsPage(bingTab.url) ||
          (bingTab.pendingUrl && !canScriptRewardsPage(bingTab.pendingUrl)) ||
          new URL(bingTab.url).hostname === "rewards.bing.com") {
        throw new Error("EXPLORE_SEARCH_NAVIGATION_NOT_CONFIRMED");
      }

      const searchResultTab = await waitForTabLoaded(sourceTab.id, {
        previousUrl: bingTab.url,
        navigate: async () => {
          const results = await executeRewardsScript({
            target: { tabId: sourceTab.id },
            func: submitBingSearch,
            args: [query, { forceFullNavigation: true }],
          });
          if (!results?.[0]?.result?.submitted) throw new Error("SEARCH_SUBMIT_FAILED");
        },
      });
      if (!canScriptRewardsPage(searchResultTab.url) ||
          (searchResultTab.pendingUrl && !canScriptRewardsPage(searchResultTab.pendingUrl))) {
        throw new Error("SCRIPTING_PAGE_UNSUPPORTED");
      }
      const searchResultUrl = new URL(searchResultTab.url);
      const resultQueries = searchResultUrl.searchParams.getAll("q");
      if (!/^\/search\/?$/i.test(searchResultUrl.pathname) ||
          resultQueries.length !== 1 || resultQueries[0] !== query.trim()) {
        throw new Error("SEARCH_SUBMIT_NOT_CONFIRMED");
      }
      let resultsReady = false;
      for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
        const readiness = await executeRewardsScript({
          target: { tabId: sourceTab.id },
          func: isBingSearchResultsReady,
        });
        if (readiness?.[0]?.result === true) {
          resultsReady = true;
          break;
        }
        if (attempt < catalogAttempts - 1) await delay(500);
      }
      if (!resultsReady) throw new Error("SEARCH_SUBMIT_NOT_CONFIRMED");

      await delay(settleDelayMs);
      await navigateExistingTab(sourceTab.id, sourceUrl, Boolean(targetTabId));
      let observedIncomplete = 0;
      const hasFallback = queryIndex < queries.length - 1;
      for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
        const matched = await findCard();
        if (matched?.signals?.completed === true) {
          return { finalUrl: sourceUrl, reason: "EXPLORE_SEARCH_COMPLETED" };
        }
        if (matched) {
          observedIncomplete += 1;
          if (hasFallback && observedIncomplete >= 6) break;
        }
        if (attempt < catalogAttempts - 1) await delay(500);
      }
    }

    throw new Error("EXPLORE_SEARCH_NOT_CONFIRMED");
  };

  return {
    async showProgress({ targetTabId } = {}) {
      if (!targetTabId) return false;
      return ensureProgressOverlay(targetTabId);
    },

    async runDailySearches({
      targetTabId,
      dateKey,
      progress,
      onProgress,
      targetCount = 20,
      mode = "daily",
    } = {}) {
      const customMode = mode === "custom";
      const limit = customMode ? normalizeCustomSearchCount(targetCount) : 20;
      if (!limit) throw new Error("CUSTOM_SEARCH_COUNT_INVALID");
      const baseProgress = normalizeDailySearchProgress(progress, dateKey);
      let state = customMode
        ? { dateKey, completed: 0, queries: [...baseProgress.queries] }
        : baseProgress;
      let searchTab = null;
      let candidates = [];
      const assertCurrentDate = () => {
        if (beijingDateKey(now()) !== dateKey) throw new Error("DAILY_SEARCH_DATE_CHANGED");
      };
      const collectTerms = async (tabId, waitForTerms = false) => {
        for (let attempt = 0; attempt < (waitForTerms ? catalogAttempts : 1); attempt += 1) {
          const results = await executeRewardsScript({ target: { tabId }, func: collectDailySearchTerms });
          const terms = results?.[0]?.result;
          if (!Array.isArray(terms)) throw new Error("DAILY_SEARCH_TERMS_UNAVAILABLE");
          candidates.push(...terms);
          if (selectDailySearchQuery(candidates, state.queries)) return;
          if (waitForTerms && attempt < catalogAttempts - 1) await delay(500);
          assertCurrentDate();
        }
      };

      try {
        assertCurrentDate();
        if (!customMode && state.completed >= limit) {
          return { reason: "DAILY_SEARCH_ALREADY_COMPLETED", completedSearches: limit };
        }
        if (targetTabId) {
          searchTab = await chromeApi.tabs.get(targetTabId);
          if (searchTab.status !== "complete" || searchTab.pendingUrl) searchTab = await waitForTabLoaded(targetTabId);
          await collectTerms(targetTabId);
          searchTab = await navigateExistingTab(targetTabId, BING_HOME_URL);
        } else {
          searchTab = await createTab(BING_HOME_URL);
          await waitForTabLoaded(searchTab.id);
        }
        await collectTerms(searchTab.id, candidates.length === 0);

        while (state.completed < limit) {
          // Also pause before resuming a partially completed same-day batch.
          if (state.completed > 0) await delay(createDailySearchDelay());
          assertCurrentDate();
          let query = selectDailySearchQuery(candidates, state.queries);
          if (!query) {
            searchTab = await navigateExistingTab(searchTab.id, BING_HOME_URL, Boolean(targetTabId));
            await collectTerms(searchTab.id, true);
            query = selectDailySearchQuery(candidates, state.queries);
          }
          if (!query) throw new Error("DAILY_SEARCH_TERMS_UNAVAILABLE");
          assertCurrentDate();
          const currentTab = await chromeApi.tabs.get(searchTab.id);
          searchTab = await waitForTabLoaded(searchTab.id, {
            previousUrl: currentTab.url,
            navigate: async () => {
              const results = await executeRewardsScript({
                target: { tabId: searchTab.id }, func: submitBingSearch,
                args: [query, { forceFullNavigation: true }],
              });
              if (!results?.[0]?.result?.submitted) throw new Error("SEARCH_SUBMIT_FAILED");
            },
          });
          if (!canScriptRewardsPage(searchTab.url) ||
              (searchTab.pendingUrl && !canScriptRewardsPage(searchTab.pendingUrl))) {
            throw new Error("SCRIPTING_PAGE_UNSUPPORTED");
          }
          const resultUrl = new URL(searchTab.url);
          const resultQueries = resultUrl.searchParams.getAll("q");
          if (!/^\/search\/?$/i.test(resultUrl.pathname) ||
              resultQueries.length !== 1 || resultQueries[0] !== query.trim()) {
            throw new Error("SEARCH_SUBMIT_NOT_CONFIRMED");
          }
          let resultsReady = false;
          for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
            assertCurrentDate();
            const readiness = await executeRewardsScript({
              target: { tabId: searchTab.id }, func: isBingSearchResultsReady,
            });
            if (readiness?.[0]?.result === true) {
              resultsReady = true;
              break;
            }
            if (attempt < catalogAttempts - 1) await delay(500);
          }
          if (!resultsReady) throw new Error("SEARCH_SUBMIT_NOT_CONFIRMED");
          assertCurrentDate();
          state = { dateKey, completed: state.completed + 1, queries: [...state.queries, query] };
          // Persist confirmed submissions before any further navigation or collection.
          if (typeof onProgress === "function") await onProgress(structuredClone(state));
          if (targetTabId) await ensureProgressOverlay(targetTabId);
          if (state.completed < limit) await collectTerms(searchTab.id);
        }
        // Let the last result page finish its native requests before cleanup or restore.
        await delay(settleDelayMs);
        return {
          reason: customMode ? "CUSTOM_SEARCH_COMPLETED" : "DAILY_SEARCH_COMPLETED",
          completedSearches: limit,
          ...(customMode ? { targetSearches: limit } : {}),
          expectedPoints: limit * 3,
          pointsVerified: false,
          rewardPoints: null,
        };
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        failure.completedSearches = state.completed;
        throw failure;
      } finally {
        if (!targetTabId && searchTab) await removeTab(searchTab.id);
      }
    },

    async loadCatalog({ targetTabId } = {}) {
      const combined = { entries: [], missingSections: [] };

      for (const source of CATALOG_SOURCES) {
        const sourceTab = targetTabId
          ? await navigateExistingTab(targetTabId, source.url)
          : await createTab(source.url);
        try {
          if (!targetTabId) await waitForTabLoaded(sourceTab.id);
          const catalog = await collectStableCatalog(sourceTab.id, source.collector);
          combined.entries.push(
            ...catalog.entries.map((entry) => ({
              ...entry,
              source: source.key,
              sourceUrl: source.url,
            })),
          );
          combined.missingSections.push(...catalog.missingSections);

          if (source.key === "earn") {
            const questParents = catalog.entries.filter((entry) =>
              entry.kind === "link" && /\/earn\/quest\//i.test(entry.url ?? ""),
            );
            for (const quest of questParents) {
              try {
                await navigateExistingTab(sourceTab.id, quest.url, Boolean(targetTabId));
                const questCatalog = await collectStableCatalog(
                  sourceTab.id,
                  collectQuestEntries,
                  [quest.title],
                );
                combined.entries.push(
                  ...questCatalog.entries.map((entry) => ({
                    ...entry,
                    source: "quest",
                    sourceUrl: quest.url,
                    questProgress: questCatalog.progress ?? null,
                  })),
                );
                combined.missingSections.push(...questCatalog.missingSections);
              } catch {
                combined.missingSections.push(`任务子步骤：${quest.title}`);
              }
            }
          }
        } finally {
          if (!targetTabId) await removeTab(sourceTab.id);
        }
      }

      return combined;
    },

    async refreshQuest(entry, { targetTabId } = {}) {
      if (!entry.sourceUrl || !entry.parentTitle) {
        return { entries: [], missingSections: [] };
      }
      const sourceTab = targetTabId
        ? await navigateExistingTab(targetTabId, entry.sourceUrl)
        : await createTab(entry.sourceUrl);
      try {
        if (!targetTabId) await waitForTabLoaded(sourceTab.id);
        const catalog = await collectStableCatalog(
          sourceTab.id,
          collectQuestEntries,
          [entry.parentTitle],
        );
        return {
          entries: catalog.entries.map((candidate) => ({
            ...candidate,
            source: "quest",
            sourceUrl: entry.sourceUrl,
            questProgress: catalog.progress ?? null,
          })),
          missingSections: catalog.missingSections,
          progress: catalog.progress ?? null,
        };
      } finally {
        if (!targetTabId) await removeTab(sourceTab.id);
      }
    },

    async refreshDashboard({ targetTabId } = {}) {
      const tab = targetTabId
        ? await navigateExistingTab(targetTabId, DASHBOARD_URL)
        : await createTab(DASHBOARD_URL);
      try {
        if (!targetTabId) await waitForTabLoaded(tab.id);
        await delay(settleDelayMs);
        const catalog = await collectStableCatalog(tab.id, collectDashboardEntries, [], true);
        return {
          ...catalog,
          entries: catalog.entries.map((entry) => ({ ...entry, source: "dashboard", sourceUrl: DASHBOARD_URL })),
        };
      } finally {
        if (!targetTabId) await removeTab(tab.id);
      }
    },

    async executeLink(entry, { targetTabId, searchQuery, exploreQueries } = {}) {
      const searchStreak = getSearchStreakProgress(entry);
      if (searchStreak && (typeof searchQuery !== "string" || !searchQuery.trim())) {
        throw new Error("SEARCH_QUERY_REQUIRED");
      }
      const exploreSearch = !searchStreak && isExploreSearchEntry(entry);
      let normalizedExploreQueries = [];
      if (exploreSearch) {
        const rawQueries = exploreQueries === undefined
          ? extractExploreSearchQueries(entry)
          : exploreQueries;
        if (Array.isArray(rawQueries)) {
          const seen = new Set();
          for (const item of rawQueries) {
            if (typeof item !== "string") continue;
            const trimmed = item.trim();
            if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
            const key = trimmed.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            normalizedExploreQueries.push(trimmed);
            if (normalizedExploreQueries.length >= 2) break;
          }
        }
        if (normalizedExploreQueries.length === 0) {
          throw new Error("EXPLORE_SEARCH_QUERY_UNAVAILABLE");
        }
      }
      const sourceUrl = entry.sourceUrl ?? REWARDS_URL;
      const collector = entry.source === "dashboard"
        ? collectDashboardEntries
        : entry.source === "quest"
          ? collectQuestEntries
          : collectRewardsEntries;
      const collectorArgs = entry.source === "quest" ? [entry.parentTitle] : [];
      const sourceTab = targetTabId
        ? await navigateExistingTab(targetTabId, sourceUrl)
        : await createTab(sourceUrl);
      let openedTabId = null;
      const onCreated = (tab) => {
        if (tab.openerTabId !== sourceTab.id) return;
        openedTabId = tab.id;
        createdTabs.add(tab.id);
      };
      chromeApi.tabs.onCreated.addListener(onCreated);

      try {
        if (!targetTabId) await waitForTabLoaded(sourceTab.id);
        await delay(settleDelayMs);
        if (exploreSearch) {
          return await completeExploreSearch(entry, {
            sourceTab,
            sourceUrl,
            collector,
            collectorArgs,
            queries: normalizedExploreQueries,
            targetTabId,
            consumeOpenedTab: () => {
              const id = openedTabId;
              openedTabId = null;
              return id;
            },
          });
        }
        const catalog = await collectOnce(sourceTab.id, collector, collectorArgs);
        let matches = catalog.entries.filter((candidate) =>
          candidate.section === entry.section &&
          candidate.title === entry.title &&
          (searchStreak || candidate.text === entry.text) &&
          candidate.kind === "link",
        );
        if (matches.length === 0) {
          matches = catalog.entries.filter((candidate) =>
            candidate.section === entry.section &&
            candidate.title === entry.title &&
            candidate.kind === "link",
          );
        }
        if (matches.length !== 1) throw new Error("LINK_NOT_UNIQUE");
        if (searchStreak) {
          const currentEntry = matches[0];
          if (currentEntry.disabled) throw new Error("SEARCH_STREAK_UNAVAILABLE");
          const currentProgress = getSearchStreakProgress(currentEntry);
          if (!currentProgress) throw new Error("SEARCH_STREAK_NOT_CONFIRMED");
          if (currentProgress.current >= currentProgress.total) {
            return { finalUrl: sourceUrl, reason: "SEARCH_STREAK_COMPLETED" };
          }
          if (currentEntry.signals?.completed === true) throw new Error("SEARCH_STREAK_NOT_CONFIRMED");
        }

        const activationSource = await chromeApi.tabs.get(sourceTab.id);
        const activation = await executeRewardsScript({
          target: { tabId: sourceTab.id },
          func: activateRewardsLink,
          args: [matches[0].id],
        });
        const activationResult = activation?.[0]?.result;
        if (!activationResult?.activated) throw new Error("LINK_ACTIVATION_FAILED");
        await delay(settleDelayMs);

        let resultTab;
        if (openedTabId) {
          resultTab = await waitForTabLoaded(openedTabId);
          if (targetTabId) {
            resultTab = await navigateExistingTab(targetTabId, resultTab.url ?? activationResult.url);
          }
        } else {
          const currentTab = await chromeApi.tabs.get(sourceTab.id);
          if (currentTab.status !== "complete") {
            resultTab = await waitForTabLoaded(sourceTab.id);
          } else if (currentTab.url !== activationSource.url) {
            resultTab = currentTab;
          } else {
            resultTab = await navigateExistingTab(
              sourceTab.id,
              activationResult.url ?? entry.url,
              Boolean(targetTabId),
            );
          }
        }
        const finalUrl = resultTab.url ?? activationResult.url ?? entry.url;
        if (searchStreak) {
          return await completeSearchStreak(entry, {
            resultTab, sourceUrl, collector, collectorArgs, searchQuery, targetTabId,
          });
        }
        if (analyzeEntryFeatures(entry).imagePuzzle) {
          if (!analyzeEntryFeatures({ kind: "link", url: finalUrl }).imagePuzzle) {
            throw new Error("PUZZLE_PAGE_UNAVAILABLE");
          }
          const results = await executeRewardsScript({
            target: { tabId: resultTab.id },
            func: solveImagePuzzle,
          });
          const solved = results?.[0]?.result;
          if (!solved?.solved) throw new Error("PUZZLE_NOT_CONFIRMED");
          // Allow the page's native completion request to finish before closing it.
          await delay(settleDelayMs);
          return { finalUrl, reason: "PUZZLE_COMPLETED", puzzleMoves: solved.moves };
        }
        return { finalUrl };
      } finally {
        chromeApi.tabs.onCreated.removeListener(onCreated);
        if (openedTabId) await removeTab(openedTabId);
        if (!targetTabId) await removeTab(sourceTab.id);
      }
    },

    async executeButton(entry, { targetTabId, searchQuery } = {}) {
      const searchStreak = getSearchStreakProgress(entry);
      if (searchStreak && (typeof searchQuery !== "string" || !searchQuery.trim())) {
        throw new Error("SEARCH_QUERY_REQUIRED");
      }
      const sourceUrl = entry.sourceUrl ?? REWARDS_URL;
      const collector = entry.source === "dashboard"
        ? collectDashboardEntries
        : collectRewardsEntries;
      const sourceTab = targetTabId
        ? await navigateExistingTab(targetTabId, sourceUrl)
        : await createTab(sourceUrl);
      let openedTabId = null;
      const onCreated = (tab) => {
        if (tab.openerTabId !== sourceTab.id) return;
        openedTabId = tab.id;
        createdTabs.add(tab.id);
      };
      chromeApi.tabs.onCreated.addListener(onCreated);

      try {
        if (!targetTabId) await waitForTabLoaded(sourceTab.id);
        await delay(settleDelayMs);
        const catalog = await collectOnce(sourceTab.id, collector);
        let matches = catalog.entries.filter((candidate) =>
          candidate.section === entry.section &&
          candidate.title === entry.title &&
          (searchStreak || candidate.text === entry.text) &&
          candidate.kind === "button",
        );
        if (matches.length === 0) {
          matches = catalog.entries.filter((candidate) =>
            candidate.section === entry.section &&
            candidate.title === entry.title &&
            candidate.kind === "button",
          );
        }
        if (matches.length !== 1) throw new Error("BUTTON_NOT_UNIQUE");
        if (matches[0].disabled) throw new Error("BUTTON_DISABLED");
        if (searchStreak) {
          const progress = getSearchStreakProgress(matches[0]);
          if (!progress) throw new Error("SEARCH_STREAK_NOT_CONFIRMED");
          if (progress.current >= progress.total) {
            return { finalUrl: sourceUrl, reason: "SEARCH_STREAK_COMPLETED" };
          }
          if (matches[0].signals?.completed === true) throw new Error("SEARCH_STREAK_NOT_CONFIRMED");
        }

        const activation = await executeRewardsScript({
          target: { tabId: sourceTab.id },
          func: activateRewardsButton,
          args: [matches[0].id],
        });
        if (activation?.[0]?.result !== true) throw new Error("BUTTON_ACTIVATION_FAILED");
        await delay(settleDelayMs);

        if (searchStreak) {
          let modalLink = null;
          for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
            const results = await executeRewardsScript({
              target: { tabId: sourceTab.id }, func: activateSearchStreakLink, args: [false],
            });
            modalLink = results?.[0]?.result;
            if (modalLink) break;
            if (attempt < catalogAttempts - 1) await delay(500);
          }
          if (!modalLink) throw new Error("SEARCH_STREAK_LINK_UNAVAILABLE");
          const activationSource = await chromeApi.tabs.get(sourceTab.id);
          const results = await executeRewardsScript({
            target: { tabId: sourceTab.id }, func: activateSearchStreakLink, args: [true],
          });
          const activatedLink = results?.[0]?.result;
          if (!activatedLink?.activated) throw new Error("SEARCH_STREAK_LINK_UNAVAILABLE");
          await delay(settleDelayMs);

          let resultTab;
          if (openedTabId) {
            resultTab = await waitForTabLoaded(openedTabId);
            if (targetTabId) resultTab = await navigateExistingTab(targetTabId, resultTab.url ?? activatedLink.url);
          } else {
            const currentTab = await chromeApi.tabs.get(sourceTab.id);
            if (currentTab.status !== "complete") resultTab = await waitForTabLoaded(sourceTab.id);
            else if (currentTab.url !== activationSource.url) resultTab = currentTab;
            else resultTab = await navigateExistingTab(sourceTab.id, activatedLink.url, Boolean(targetTabId));
          }
          return await completeSearchStreak(entry, { resultTab, sourceUrl, collector, searchQuery, targetTabId });
        }

        if (entry.action === "claim-points") {
          const before = matches[0].rewardPoints;
          for (let attempt = 0; attempt < catalogAttempts; attempt += 1) {
            const after = await collectOnce(sourceTab.id, collectDashboardEntries);
            if (typeof after.claimablePoints === "number" && after.claimablePoints >= 0 &&
                after.claimablePoints < before) {
              return { finalUrl: sourceUrl, reason: "POINTS_CLAIMED", claimedPoints: before - after.claimablePoints };
            }
            if (attempt < catalogAttempts - 1) await delay(500);
          }
          throw new Error("CLAIM_NOT_CONFIRMED");
        }

        const resultTab = openedTabId
          ? await waitForTabLoaded(openedTabId)
          : await chromeApi.tabs.get(sourceTab.id);
        const finalUrl = resultTab.url ?? sourceUrl;
        if (targetTabId && openedTabId) {
          await navigateExistingTab(targetTabId, finalUrl);
        }
        return { finalUrl };
      } finally {
        chromeApi.tabs.onCreated.removeListener(onCreated);
        if (openedTabId) await removeTab(openedTabId);
        if (!targetTabId) await removeTab(sourceTab.id);
      }
    },

    async restore({ targetTabId } = {}) {
      if (!targetTabId) return null;
      return navigateExistingTab(targetTabId, REWARDS_URL);
    },

    async cleanup() {
      const tabIds = [...createdTabs];
      await Promise.all(tabIds.map((tabId) => removeTab(tabId)));
    },
  };
}
