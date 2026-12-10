import test from "node:test";
import assert from "node:assert/strict";

import { createClaimRunner } from "../src/background/runner.js";
import { createChromeDriver } from "../src/background/chrome-driver.js";

const REWARDS_URL = "https://rewards.bing.com/earn";
const EXPLORE_URL = "https://www.bing.com/?form=ML2PCR&OCID=ML2PCR&PUBL=RewardsDO&CREA=ML2PCR&PC=ML2PCR&rwAutoFlyout=exb";

function exploreCard(overrides = {}) {
  return {
    id: "reward-entry-4-1",
    section: "在必应上浏览",
    title: "轻松停车",
    description: "在必应搜索以最优惠价格预订机场停车位",
    imageUrl: "https://bing.com/th?id=OMR.Airport_parking.png&pid=Rewards&qlt=100&r=0",
    text: "轻松停车 在必应搜索以最优惠价格预订机场停车位 +10",
    kind: "link",
    url: EXPLORE_URL,
    disabled: false,
    rewardPoints: 10,
    source: "earn",
    sourceUrl: REWARDS_URL,
    signals: {
      opensNewTab: true,
      hasProgress: false,
      hasRewardBadge: true,
      clickOnlyCue: false,
      completed: false,
    },
    ...overrides,
  };
}

function createMockChrome({
  cardState,
  completeOnQuery = null,
  completeAfterReads = 0,
  activationResult = { activated: true, url: EXPLORE_URL, toastConfirmed: true },
  openExtraTabOnActivate = false,
  searchResultsReady = true,
  bingLandingUrl = null,
  submitFails = false,
} = {}) {
  let nextTabId = 100;
  const tabs = new Map();
  const createdListeners = new Set();
  const updatedListeners = new Set();
  const removedListeners = new Set();
  const log = {
    createdTabs: [],
    removedTabs: [],
    activations: 0,
    submittedQueries: [],
    navigations: [],
  };
  let completed = Boolean(cardState?.signals?.completed);
  let verifyReads = 0;

  const emitUpdated = (tab) => {
    for (const listener of [...updatedListeners]) {
      listener(tab.id, { status: tab.status }, { ...tab });
    }
  };
  const emitCreated = (tab) => {
    for (const listener of [...createdListeners]) {
      listener({ ...tab });
    }
  };

  const chromeApi = {
    tabs: {
      onCreated: {
        addListener: (fn) => createdListeners.add(fn),
        removeListener: (fn) => createdListeners.delete(fn),
      },
      onUpdated: {
        addListener: (fn) => updatedListeners.add(fn),
        removeListener: (fn) => updatedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn) => removedListeners.add(fn),
        removeListener: (fn) => removedListeners.delete(fn),
      },
      async create({ url, active = false, openerTabId } = {}) {
        const id = nextTabId++;
        const tab = { id, url, active, status: "complete", openerTabId };
        tabs.set(id, tab);
        log.createdTabs.push({ id, url, active });
        emitCreated(tab);
        queueMicrotask(() => emitUpdated(tab));
        return { ...tab };
      },
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("TAB_NOT_FOUND");
        return { ...tab };
      },
      async update(tabId, { url, active } = {}) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("TAB_NOT_FOUND");
        const nextUrl = url === EXPLORE_URL && bingLandingUrl ? bingLandingUrl : (url ?? tab.url);
        tab.url = nextUrl;
        if (active !== undefined) tab.active = active;
        tab.status = "complete";
        log.navigations.push(nextUrl);
        queueMicrotask(() => emitUpdated(tab));
        return { ...tab };
      },
      async remove(tabId) {
        tabs.delete(tabId);
        log.removedTabs.push(tabId);
        for (const listener of [...removedListeners]) listener(tabId);
      },
    },
    scripting: {
      async executeScript({ target, func, args = [] }) {
        const tab = tabs.get(target.tabId);
        if (!func) return [{ result: true }];
        if (func.name === "collectRewardsEntries") {
          const isCompleted = completed && (++verifyReads > completeAfterReads);
          const current = {
            ...cardState,
            text: isCompleted ? `${cardState.title} ${cardState.description} 10 已完成` : cardState.text,
            signals: { ...cardState.signals, completed: isCompleted },
          };
          return [{ result: { missingSections: [], entries: [current] } }];
        }
        if (func.name === "activateExploreCard") {
          log.activations += 1;
          if (openExtraTabOnActivate) {
            const extraId = nextTabId++;
            const extraTab = { id: extraId, url: EXPLORE_URL, status: "complete", openerTabId: tab.id };
            tabs.set(extraId, extraTab);
            log.createdTabs.push({ id: extraId, url: EXPLORE_URL, active: false });
            emitCreated(extraTab);
          }
          return [{ result: activationResult }];
        }
        if (func.name === "submitBingSearch") {
          const [query] = args;
          log.submittedQueries.push(query);
          if (submitFails) return [{ result: { submitted: false } }];
          if (completeOnQuery === null || completeOnQuery === query) {
            completed = true;
            verifyReads = 0;
          }
          tab.url = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
          tab.status = "complete";
          queueMicrotask(() => emitUpdated(tab));
          return [{ result: { submitted: true } }];
        }
        if (func.name === "isBingSearchResultsReady") {
          return [{ result: searchResultsReady }];
        }
        throw new Error(`UNEXPECTED_SCRIPT:${func.name}`);
      },
    },
  };

  return { chromeApi, tabs, log };
}

test("runner passes extracted Explore on Bing queries to driver.executeLink", async () => {
  const entry = exploreCard();
  const received = [];
  const driver = {
    async loadCatalog() {
      return { missingSections: [], entries: [entry] };
    },
    async executeLink(target, context) {
      received.push({ target, context });
      return { finalUrl: REWARDS_URL, reason: "EXPLORE_SEARCH_COMPLETED" };
    },
    async cleanup() {},
  };
  const state = {};
  const storage = {
    async get(keys) {
      return Object.fromEntries(keys.map((key) => [key, state[key]]));
    },
    async set(patch) {
      Object.assign(state, patch);
    },
  };
  const runner = createClaimRunner({ driver, storage, logger: { info() {}, warn() {} } });
  const run = await runner.run("manual");

  assert.equal(run.results.length, 1);
  assert.equal(run.results[0].outcome, "COMPLETED");
  assert.equal(run.results[0].reason, "EXPLORE_SEARCH_COMPLETED");
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].context.exploreQueries, ["预订机场停车位", "Airport parking"]);
});

test("chrome driver activates Explore card, submits keyword search, confirms completion, and closes extra popup tab", async () => {
  const entry = exploreCard();
  const mock = createMockChrome({ cardState: entry, openExtraTabOnActivate: true, completeAfterReads: 1 });
  const driver = createChromeDriver({
    chromeApi: mock.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 5,
    delay: async () => {},
  });

  const result = await driver.executeLink(entry, { exploreQueries: ["预订机场停车位", "Airport parking"] });
  assert.deepEqual(result, { finalUrl: REWARDS_URL, reason: "EXPLORE_SEARCH_COMPLETED" });
  assert.equal(mock.log.activations, 1);
  assert.deepEqual(mock.log.submittedQueries, ["预订机场停车位"]);
  // Source tab + extra popup tab both cleaned up.
  assert.equal(mock.tabs.size, 0);
  assert.equal(mock.log.removedTabs.length, 2);
});

test("chrome driver retries with fallback query when first search does not complete the card", async () => {
  const entry = exploreCard({
    title: "送上一份微笑",
    description: "在必应上搜索快速且新鲜的鲜花配送选项",
    imageUrl: "https://bing.com/th?id=OMR.Flower_Delivery.png&pid=Rewards",
  });
  const mock = createMockChrome({ cardState: entry, completeOnQuery: "Flower Delivery" });
  const driver = createChromeDriver({
    chromeApi: mock.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 4,
    delay: async () => {},
  });

  const result = await driver.executeLink(entry, { exploreQueries: ["鲜花配送", "Flower Delivery"] });
  assert.deepEqual(result, { finalUrl: REWARDS_URL, reason: "EXPLORE_SEARCH_COMPLETED" });
  assert.equal(mock.log.activations, 2);
  assert.deepEqual(mock.log.submittedQueries, ["鲜花配送", "Flower Delivery"]);
});

test("chrome driver fails explicitly when Explore card never becomes completed after all queries", async () => {
  const entry = exploreCard();
  const mock = createMockChrome({ cardState: entry, completeOnQuery: "__never__" });
  const driver = createChromeDriver({
    chromeApi: mock.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 3,
    delay: async () => {},
  });

  await assert.rejects(
    driver.executeLink(entry, { exploreQueries: ["预订机场停车位", "Airport parking"] }),
    /EXPLORE_SEARCH_NOT_CONFIRMED/,
  );
  assert.deepEqual(mock.log.submittedQueries, ["预订机场停车位", "Airport parking"]);
  assert.equal(mock.tabs.size, 0);
});

test("chrome driver skips activation and search when refreshed Explore card is already completed or disabled", async () => {
  const completedEntry = exploreCard({ signals: { completed: true, hasRewardBadge: true } });
  const mockDone = createMockChrome({ cardState: completedEntry });
  const driverDone = createChromeDriver({ chromeApi: mockDone.chromeApi, settleDelayMs: 0, delay: async () => {} });
  const doneResult = await driverDone.executeLink(completedEntry, { exploreQueries: ["预订机场停车位"] });
  assert.equal(doneResult.reason, "EXPLORE_SEARCH_COMPLETED");
  assert.equal(mockDone.log.activations, 0);
  assert.deepEqual(mockDone.log.submittedQueries, []);

  const disabledEntry = exploreCard({ disabled: true });
  const mockDisabled = createMockChrome({ cardState: disabledEntry });
  const driverDisabled = createChromeDriver({ chromeApi: mockDisabled.chromeApi, settleDelayMs: 0, delay: async () => {} });
  await assert.rejects(
    driverDisabled.executeLink(disabledEntry, { exploreQueries: ["预订机场停车位"] }),
    /EXPLORE_SEARCH_UNAVAILABLE/,
  );
  assert.equal(mockDisabled.log.activations, 0);
});

test("chrome driver reuses the manual target tab without creating temporary tabs", async () => {
  const entry = exploreCard();
  const mock = createMockChrome({ cardState: entry });
  const manualTab = await mock.chromeApi.tabs.create({ url: REWARDS_URL, active: true });
  mock.log.createdTabs.length = 0;
  const driver = createChromeDriver({
    chromeApi: mock.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 4,
    delay: async () => {},
  });

  const result = await driver.executeLink(entry, {
    targetTabId: manualTab.id,
    exploreQueries: ["预订机场停车位"],
  });
  assert.equal(result.reason, "EXPLORE_SEARCH_COMPLETED");
  assert.equal(mock.log.createdTabs.length, 0);
  assert.equal(mock.tabs.has(manualTab.id), true);
});

test("chrome driver rejects untrusted redirect or unready search results page", async () => {
  const entry = exploreCard();
  const mockRedirect = createMockChrome({
    cardState: entry,
    bingLandingUrl: "https://login.microsoftonline.com/",
  });
  const driverRedirect = createChromeDriver({
    chromeApi: mockRedirect.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 3,
    delay: async () => {},
  });
  await assert.rejects(
    driverRedirect.executeLink(entry, { exploreQueries: ["预订机场停车位"] }),
    /SCRIPTING_PAGE_UNSUPPORTED|EXPLORE_SEARCH_NAVIGATION_NOT_CONFIRMED/,
  );

  const mockUnready = createMockChrome({ cardState: entry, searchResultsReady: false });
  const driverUnready = createChromeDriver({
    chromeApi: mockUnready.chromeApi,
    settleDelayMs: 0,
    catalogAttempts: 2,
    delay: async () => {},
  });
  await assert.rejects(
    driverUnready.executeLink(entry, { exploreQueries: ["预订机场停车位"] }),
    /SEARCH_SUBMIT_NOT_CONFIRMED/,
  );
});
