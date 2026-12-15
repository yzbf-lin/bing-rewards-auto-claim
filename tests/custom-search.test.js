import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import vm from "node:vm";

import { normalizeCustomSearchCount } from "../src/shared/daily-search.js";
import { createChromeDriver } from "../src/background/chrome-driver.js";
import { createClaimRunner } from "../src/background/runner.js";
import { beginCustomSearchRun } from "../src/background/manual-run.js";
import { buildPopupModel } from "../src/popup/model.js";

const userscriptSource = readFileSync(new URL("../userscript/bing-rewards-auto-claim.user.js", import.meta.url), "utf8");
const popupHtml = await readFileAsync(new URL("../src/popup/popup.html", import.meta.url), "utf8");
const popupSource = await readFileAsync(new URL("../src/popup/popup.js", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("normalizeCustomSearchCount validates integer bounds 1..100", () => {
  assert.equal(normalizeCustomSearchCount(1), 1);
  assert.equal(normalizeCustomSearchCount("15"), 15);
  assert.equal(normalizeCustomSearchCount(" 100 "), 100);
  assert.equal(normalizeCustomSearchCount(0), null);
  assert.equal(normalizeCustomSearchCount(-3), null);
  assert.equal(normalizeCustomSearchCount(101), null);
  assert.equal(normalizeCustomSearchCount(2.5), null);
  assert.equal(normalizeCustomSearchCount(""), null);
  assert.equal(normalizeCustomSearchCount("abc"), null);
  assert.equal(normalizeCustomSearchCount(null), null);
});

test("chrome driver executes custom search count using daily search logic even when daily 20/20 is already completed", async () => {
  const dateKey = "2026-10-19";
  const now = () => new Date(Date.UTC(2026, 9, 19, 3, 0, 0));
  const tabs = new Map();
  let nextTabId = 10;
  const updatedListeners = new Set();
  const removedListeners = new Set();
  const submitted = [];
  const delays = [];

  const emitUpdated = (tab) => {
    for (const listener of [...updatedListeners]) listener(tab.id, { status: tab.status }, { ...tab });
  };

  const chromeApi = {
    tabs: {
      onCreated: { addListener() {}, removeListener() {} },
      onUpdated: {
        addListener: (fn) => updatedListeners.add(fn),
        removeListener: (fn) => updatedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn) => removedListeners.add(fn),
        removeListener: (fn) => removedListeners.delete(fn),
      },
      async create({ url, active = false } = {}) {
        const id = nextTabId++;
        const tab = { id, url, active, status: "complete" };
        tabs.set(id, tab);
        queueMicrotask(() => emitUpdated(tab));
        return { ...tab };
      },
      async get(tabId) {
        return { ...tabs.get(tabId) };
      },
      async update(tabId, { url, active } = {}) {
        const tab = tabs.get(tabId);
        tab.url = url ?? tab.url;
        if (active !== undefined) tab.active = active;
        tab.status = "complete";
        queueMicrotask(() => emitUpdated(tab));
        return { ...tab };
      },
      async remove(tabId) {
        tabs.delete(tabId);
        for (const listener of [...removedListeners]) listener(tabId);
      },
    },
    scripting: {
      async executeScript({ target, func, args = [] }) {
        const tab = tabs.get(target.tabId);
        if (!func) return [{ result: true }];
        if (func.name === "collectDailySearchTerms") {
          return [{
            result: [
              "already used term",
              "Autumn foliage guide",
              "Deep sea coral reef",
              "Mountain railway map",
              "Solar eclipse path",
              "Historic lighthouse tour",
            ],
          }];
        }
        if (func.name === "submitBingSearch") {
          const [query, options] = args;
          assert.equal(options?.forceFullNavigation, true);
          submitted.push(query);
          tab.url = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
          tab.status = "complete";
          queueMicrotask(() => emitUpdated(tab));
          return [{ result: { submitted: true } }];
        }
        if (func.name === "isBingSearchResultsReady") {
          return [{ result: true }];
        }
        throw new Error(`UNEXPECTED:${func.name}`);
      },
    },
  };

  const progressUpdates = [];
  const driver = createChromeDriver({
    chromeApi,
    now,
    settleDelayMs: 0,
    delay: async (ms) => { delays.push(ms); },
  });

  const result = await driver.runDailySearches({
    mode: "custom",
    targetCount: 4,
    dateKey,
    progress: { dateKey, completed: 20, queries: ["already used term"] },
    onProgress: async (state) => { progressUpdates.push(state); },
  });

  assert.deepEqual(result, {
    reason: "CUSTOM_SEARCH_COMPLETED",
    completedSearches: 4,
    targetSearches: 4,
    expectedPoints: 12,
    pointsVerified: false,
    rewardPoints: null,
  });
  assert.equal(submitted.length, 4);
  assert.equal(new Set(submitted).size, 4);
  assert.equal(submitted.includes("already used term"), false);
  assert.equal(progressUpdates.length, 4);
  assert.equal(progressUpdates[3].completed, 4);
  // 3 random delays (8..15s) between 4 searches + 1 final settleDelayMs (0).
  const pauses = delays.filter((ms) => ms >= 8000 && ms <= 15000);
  assert.equal(pauses.length, 3);
  assert.equal(tabs.size, 0);

  await assert.rejects(
    driver.runDailySearches({ mode: "custom", targetCount: 0, dateKey }),
    /CUSTOM_SEARCH_COUNT_INVALID/,
  );
});

test("runner.runCustomSearch preserves daily 20/20 counter, shares deduplicated queries, and does not alter lastAutomaticDate", async () => {
  const dateKey = "2026-10-19";
  const now = () => new Date(Date.UTC(2026, 9, 19, 3, 0, 0));
  const store = {
    lastAutomaticDate: "2026-10-18",
    dailySearchProgress: { dateKey, completed: 12, queries: ["existing query"] },
  };
  const storage = {
    async get(keys) {
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.map((key) => [key, structuredClone(store[key])]));
    },
    async set(patch) {
      Object.assign(store, structuredClone(patch));
    },
  };
  let restoredTab = null;
  const driver = {
    async showProgress() { return true; },
    async runDailySearches({ mode, targetCount, progress, onProgress }) {
      assert.equal(mode, "custom");
      assert.equal(targetCount, 3);
      assert.deepEqual(progress.queries, ["existing query"]);
      const queries = [...progress.queries];
      for (let i = 1; i <= 3; i += 1) {
        queries.push(`custom term ${i}`);
        await onProgress({ dateKey, completed: i, queries: [...queries] });
      }
      return {
        reason: "CUSTOM_SEARCH_COMPLETED",
        completedSearches: 3,
        targetSearches: 3,
        expectedPoints: 9,
        pointsVerified: false,
        rewardPoints: null,
      };
    },
    async restore({ targetTabId }) { restoredTab = targetTabId; },
    async cleanup() {},
  };

  const runner = createClaimRunner({ driver, storage, now, logger: { info() {}, warn() {} } });
  const run = await runner.runCustomSearch(3, { targetTabId: 77 });

  assert.equal(run.trigger, "custom_search");
  assert.equal(run.status, "completed");
  assert.equal(run.results[0].outcome, "COMPLETED");
  assert.equal(run.results[0].reason, "CUSTOM_SEARCH_COMPLETED");
  assert.equal(run.results[0].title, "主动搜索 3/3");
  assert.equal(restoredTab, 77);
  // Daily 20/20 progress stays at 12 while queries include the 3 new deduplicated terms.
  assert.equal(store.dailySearchProgress.completed, 12);
  assert.deepEqual(store.dailySearchProgress.queries, [
    "existing query",
    "custom term 1",
    "custom term 2",
    "custom term 3",
  ]);
  // Automatic run date is untouched.
  assert.equal(store.lastAutomaticDate, "2026-10-18");
});

test("beginCustomSearchRun validates count and triggers consumePendingAutomaticRun on finish", async () => {
  const calls = [];
  const runner = {
    runCustomSearch(count, context) {
      calls.push(["runCustomSearch", count, context]);
      return Promise.resolve();
    },
  };

  const invalid = beginCustomSearchRun({
    runner,
    count: "0",
    targetTabId: 5,
    consumePendingAutomaticRun: async () => calls.push(["consume"]),
    logger: { warn() {} },
  });
  assert.deepEqual(invalid.response, { ok: false, error: "CUSTOM_SEARCH_COUNT_INVALID" });
  await invalid.completion;
  assert.deepEqual(calls, []);

  const valid = beginCustomSearchRun({
    runner,
    count: "7",
    targetTabId: 5,
    consumePendingAutomaticRun: async () => calls.push(["consume"]),
    logger: { warn() {} },
  });
  assert.deepEqual(valid.response, { ok: true, started: true, count: 7 });
  await valid.completion;
  assert.deepEqual(calls, [
    ["runCustomSearch", 7, { targetTabId: 5 }],
    ["consume"],
  ]);
});

test("popup displays custom search progress and dispatches RUN_CUSTOM_SEARCH with validated count", async () => {
  const runningModel = buildPopupModel({
    currentRun: {
      status: "running",
      phase: "custom-search",
      progress: { current: 2, total: 5 },
      currentStep: { title: "主动搜索 2/5", section: "主动搜索", index: 2, total: 5 },
      summary: { completed: 0, skipped: 0, failed: 0 },
      results: [],
    },
  });
  assert.equal(runningModel.statusLabel, "正在搜索 2/5");
  assert.equal(runningModel.actionDisabled, true);

  const doneModel = buildPopupModel({
    currentRun: null,
    lastRun: {
      status: "completed",
      trigger: "custom_search",
      summary: { completed: 1, skipped: 0, failed: 0 },
      results: [
        { section: "主动搜索", title: "主动搜索 5/5", outcome: "COMPLETED", reason: "CUSTOM_SEARCH_COMPLETED" },
      ],
    },
  });
  assert.equal(doneModel.statusLabel, "上次搜索已完成");
  assert.match(doneModel.groups[0].items[0].reasonLabel, /主动搜索/);

  // Simulate popup DOM interaction for starting custom search.
  const makeNode = () => {
    const listeners = new Map();
    const classes = new Set();
    return {
      value: "20", textContent: "", disabled: false, hidden: false, dataset: {},
      classList: { toggle(n, on) { if (on) classes.add(n); else classes.delete(n); }, contains: (n) => classes.has(n) },
      append() {}, replaceChildren() {},
      addEventListener(name, fn) { listeners.set(name, fn); },
      async fire(name) { await listeners.get(name)?.({ preventDefault() {} }); },
    };
  };
  const nodes = new Map([...popupHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => [`#${m[1]}`, makeNode()]));
  const messages = [];
  const writes = [];
  const context = vm.createContext({
    buildPopupModel,
    URLSearchParams,
    location: { search: "" },
    document: { body: makeNode(), querySelector: (s) => nodes.get(s), createElement: makeNode, addEventListener() {} },
    chrome: {
      runtime: {
        getManifest: () => ({ version: "0.5.1" }),
        async sendMessage(message) {
          messages.push(structuredClone(message));
          return { ok: message.type === "RUN_CUSTOM_SEARCH" };
        },
      },
      tabs: { async query() { return [{ id: 88 }]; } },
      storage: {
        local: {
          async get() { return { customSearchCount: 12 }; },
          async set(values) { writes.push(structuredClone(values)); },
        },
        onChanged: { addListener() {} },
      },
    },
    console,
  });
  vm.runInContext(popupSource.replace(/^import .*;\r?\n/, ""), context);
  await flush();
  assert.equal(nodes.get("#custom-search-count").value, "12");

  // Invalid count shows validation message and does not send message.
  nodes.get("#custom-search-count").value = "0";
  await nodes.get("#custom-search-button").fire("click");
  assert.match(nodes.get("#feedback").textContent, /1–100/);
  assert.equal(messages.filter((m) => m.type === "RUN_CUSTOM_SEARCH").length, 0);

  // Valid count saves preference and sends RUN_CUSTOM_SEARCH.
  nodes.get("#custom-search-count").value = "8";
  await nodes.get("#custom-search-button").fire("click");
  assert.deepEqual(writes.at(-1), { customSearchCount: 8 });
  assert.deepEqual(messages.filter((m) => m.type === "RUN_CUSTOM_SEARCH"), [
    { type: "RUN_CUSTOM_SEARCH", count: 8, targetTabId: 88 },
  ]);
  assert.match(nodes.get("#feedback").textContent, /8 次/);
});

test("userscript embeds identical normalizeCustomSearchCount and completes custom search count across navigations", async () => {
  const stateKey = "bingRewardsAutoClaimState";
  const progressKey = "bingRewardsAutoClaimDailySearchProgress";
  const autoDateKey = "bingRewardsAutoClaimLastAutomaticDate";
  const homepage = "https://www.bing.com/";
  const earn = "https://rewards.bing.com/earn";
  const dateKey = "2026-10-19";
  let idSeq = 0;

  function createRuntime({ store = new Map(), tabData = {}, clock = { now: Date.UTC(2026, 9, 19, 3) }, href = earn } = {}) {
    let unloaded = false;
    const location = { href, hostname: new URL(href).hostname, assign(value) { this.href = value; } };
    const counters = { submissions: 0, queries: [] };
    class ClockDate extends Date {
      constructor(...args) { super(...(args.length ? args : [clock.now])); }
      static now() { return clock.now; }
    }
    class FakeEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } }
    class Input {
      constructor() { this.name = "q"; }
      set value(v) { this.content = v; }
      get value() { return this.content; }
      matches() { return false; }
      hasAttribute() { return false; }
      getAttribute() { return null; }
      closest() { return null; }
      getClientRects() { return [{}]; }
      dispatchEvent() { return true; }
    }
    class Form {
      constructor() { this.action = "https://www.bing.com/search"; this.method = "get"; }
      checkValidity() { return true; }
      setAttribute() {}
      submit() {
        counters.submissions += 1;
        counters.queries.push(field.value);
        location.href = `https://www.bing.com/search?q=${encodeURIComponent(field.value)}`;
        location.hostname = "www.bing.com";
        unloaded = true;
      }
    }
    const field = new Input();
    field.form = new Form();
    const terms = ["already searched", "Aurora borealis", "Botanical garden", "Classical guitar", "Pacific railway"];
    const elements = terms.map((textContent) => ({
      textContent,
      getClientRects: () => [{}],
      closest: () => null,
      getAttribute: () => null,
    }));
    const document = {
      readyState: "complete",
      defaultView: {
        HTMLInputElement: Input,
        HTMLTextAreaElement: class {},
        HTMLFormElement: Form,
        Event: FakeEvent,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      },
      getElementById: (id) => id === "bing-rewards-userscript-panel"
        ? { __rewardsFloatingWidget: { ensureVisible() {}, setStatus() {} } }
        : null,
      querySelector: (selector) => selector === "#b_results" ? {} : null,
      querySelectorAll(selector) {
        if (selector.includes("sb_form_q")) return [field];
        if (selector === "h1, h2" || selector === "#b_results h2 a, #b_results h2") return elements;
        return [];
      },
    };
    const context = vm.createContext({
      __BING_REWARDS_USERSCRIPT_TEST__: true,
      URL,
      document,
      location,
      window: { location, open() {} },
      Date: ClockDate,
      Math: Object.assign(Object.create(Math), { random: () => 0.25 }),
      crypto: { randomUUID: () => `custom-search-test-${++idSeq}` },
      GM_getValue: (key, fallback) => store.has(key) ? structuredClone(store.get(key)) : fallback,
      GM_setValue: (key, value) => store.set(key, structuredClone(value)),
      GM_getTab: (cb) => cb(structuredClone(tabData)),
      GM_saveTab: (v) => Object.assign(tabData, structuredClone(v)),
      GM_getTabs: (cb) => cb({ current: structuredClone(tabData) }),
      setTimeout(cb, ms) {
        if (unloaded) throw new Error("DOCUMENT_UNLOADED");
        clock.now += ms;
        cb();
        return 1;
      },
      clearTimeout() {},
      console: { info() {}, warn() {} },
    });
    vm.runInContext(userscriptSource, context);
    return { api: context.__BING_REWARDS_USERSCRIPT_API__, store, tabData, clock, location, counters };
  }

  const initialStore = new Map([
    [progressKey, { dateKey, completed: 20, queries: ["already searched"] }],
    [autoDateKey, "2026-10-18"],
  ]);
  const first = createRuntime({ store: initialStore, href: earn });
  assert.equal(
    first.api.normalizeCustomSearchCount.toString().replace(/\s+/g, " "),
    normalizeCustomSearchCount.toString().replace(/\s+/g, " "),
  );

  // Invalid count rejected.
  assert.equal(await first.api.startCustomSearch(0), false);

  // Start custom search for 3 queries directly from Rewards page.
  const started = await first.api.startCustomSearch(3);
  assert.equal(started, true);
  assert.equal(first.location.href, homepage);

  let rt = first;
  const submittedAll = [];
  for (let i = 0; i < 3; i += 1) {
    rt = createRuntime({ store: rt.store, tabData: rt.tabData, clock: rt.clock, href: rt.location.href });
    await rt.api.initializeTabIdentity();
    await assert.rejects(rt.api.resumePhase(rt.store.get(stateKey)), /DOCUMENT_UNLOADED/);
    assert.equal(rt.counters.submissions, 1);
    submittedAll.push(...rt.counters.queries);
  }

  // Final result page confirms 3rd search and navigates back to /earn.
  const lastResult = createRuntime({ store: rt.store, tabData: rt.tabData, clock: rt.clock, href: rt.location.href });
  await lastResult.api.initializeTabIdentity();
  await lastResult.api.resumePhase(lastResult.store.get(stateKey));
  assert.equal(lastResult.location.href, earn);
  const done = lastResult.store.get(stateKey);
  assert.equal(done.results[0].outcome, "COMPLETED");
  assert.equal(done.results[0].reason, "CUSTOM_SEARCH_COMPLETED");
  assert.equal(done.results[0].title, "主动搜索 3/3");
  assert.equal(submittedAll.length, 3);
  assert.equal(submittedAll.includes("already searched"), false);
  // Daily 20/20 completed counter remains 20, while new terms are merged for deduplication.
  assert.equal(lastResult.store.get(progressKey).completed, 20);
  assert.equal(lastResult.store.get(progressKey).queries.length, 4);
  // Automatic run date is untouched after custom search finishes.
  const returnPage = createRuntime({ store: lastResult.store, tabData: lastResult.tabData, clock: lastResult.clock, href: earn });
  await returnPage.api.initializeTabIdentity();
  await returnPage.api.resumePhase(returnPage.store.get(stateKey));
  assert.equal(returnPage.store.get(stateKey).status, "completed");
  assert.equal(returnPage.store.get(autoDateKey), "2026-10-18");
});
