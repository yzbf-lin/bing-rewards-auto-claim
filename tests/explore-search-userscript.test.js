import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { extractExploreSearchQueries, isExploreSearchEntry } from "../src/shared/explore-search.js";
import { activateExploreCard } from "../src/content/page-actions.js";

const source = readFileSync(new URL("../userscript/bing-rewards-auto-claim.user.js", import.meta.url), "utf8");
const REWARDS_URL = "https://rewards.bing.com/earn";
const EXPLORE_URL = "https://www.bing.com/?form=ML2PCR&OCID=ML2PCR&PUBL=RewardsDO&CREA=ML2PCR&PC=ML2PCR&rwAutoFlyout=exb";
const STATE_KEY = "bingRewardsAutoClaimState";

const candidate = {
  section: "在必应上浏览",
  title: "送上一份微笑",
  description: "在必应上搜索快速且新鲜的鲜花配送选项",
  imageUrl: "https://bing.com/th?id=OMR.Flower_Delivery.png&pid=Rewards&qlt=100&r=0",
  text: "送上一份微笑 在必应上搜索快速且新鲜的鲜花配送选项 +10",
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
};

function runtime({
  store = new Map(),
  tabData = {},
  href = REWARDS_URL,
  completed = false,
  disabled = false,
  hasResults = true,
  preventSubmit = false,
  unloadOnAssign = false,
  unloadOnSubmit = false,
  toastOnClick = true,
} = {}) {
  let unloaded = false;
  let toastShown = false;
  const location = {
    href,
    assign(value) {
      this.href = value;
      if (unloadOnAssign) unloaded = true;
    },
  };
  const counters = { clicks: 0, submissions: 0, submittedQueries: [], windowOpenCalls: 0 };
  const attrs = new Map([["target", "_blank"]]);
  const docListeners = [];
  const card = {
    tagName: "A",
    href: EXPLORE_URL,
    disabled,
    get innerText() {
      return completed
        ? `${candidate.title} ${candidate.description} 10 已完成`
        : `${candidate.title} ${candidate.description} +10`;
    },
    get textContent() {
      return this.innerText;
    },
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
    hasAttribute: (name) => attrs.has(name),
    contains: (target) => target === card,
    querySelector(selector) {
      if (selector === "img[alt]") return { getAttribute: () => candidate.title };
      if (selector === "img[src]" || selector === "img") return { getAttribute: () => candidate.imageUrl };
      if (selector === "p") return { textContent: candidate.title };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "p") {
        return [
          { textContent: candidate.title },
          { textContent: candidate.description },
          { textContent: completed ? "10" : "+10" },
        ];
      }
      return [];
    },
    matches: (selector) => selector.includes("a"),
    click() {
      counters.clicks += 1;
      for (const listener of [...docListeners]) {
        listener({ target: card, preventDefault() {} });
      }
      if (toastOnClick) toastShown = true;
    },
  };

  const sectionNames = ["连续打卡任务", "升级活动", "任务", "日常任务", "在必应上浏览"];
  const groups = sectionNames.map((name) => ({
    parentElement: null,
    getAttribute: (key) => key === "aria-label" ? name : null,
    querySelectorAll: () => name === "在必应上浏览" ? [card] : [],
  }));
  card.parentElement = groups[4];

  class FakeEvent {
    constructor(type, options) {
      this.type = type;
      Object.assign(this, options);
    }
  }
  class Input {
    constructor() { this.name = "q"; }
    set value(value) { this.content = value; }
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
      counters.submittedQueries.push(field.value);
      const saved = store.get(STATE_KEY);
      assert.equal(saved.phase, "explore-search-wait", "state must persist before navigation");
      assert.equal(saved.pending.searchSubmitted, true);
      if (!preventSubmit) {
        location.href = `https://www.bing.com/search?q=${encodeURIComponent(field.value)}`;
        if (unloadOnSubmit) unloaded = true;
      }
    }
  }
  const field = new Input();
  field.form = new Form();

  const document = {
    readyState: "complete",
    body: {
      get innerText() { return toastShown ? "已激活! 在必应上搜索以完成此活动" : ""; },
    },
    defaultView: {
      HTMLInputElement: Input,
      HTMLTextAreaElement: class {},
      HTMLFormElement: Form,
      Event: FakeEvent,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    },
    addEventListener: (_type, fn) => docListeners.push(fn),
    removeEventListener: (_type, fn) => {
      const idx = docListeners.indexOf(fn);
      if (idx >= 0) docListeners.splice(idx, 1);
    },
    getElementById: () => null,
    querySelector(selector) {
      if (selector === "#b_results") return hasResults ? {} : null;
      if (selector.includes("data-rewards-auto-id")) return card;
      return null;
    },
    querySelectorAll(selector) {
      if (selector.includes("sb_form_q")) return [field];
      if (selector === "h2") return sectionNames.map((textContent) => ({ textContent }));
      if (selector === '[role="group"]') return groups;
      return [];
    },
  };

  const context = vm.createContext({
    __BING_REWARDS_USERSCRIPT_TEST__: true,
    URL,
    document,
    location,
    window: { location, open() { counters.windowOpenCalls += 1; } },
    GM_getValue(key, fallback) {
      return store.has(key) ? structuredClone(store.get(key)) : fallback;
    },
    GM_setValue(key, value) {
      store.set(key, structuredClone(value));
    },
    GM_getTab(callback) { callback(structuredClone(tabData)); },
    GM_saveTab(value) { Object.assign(tabData, structuredClone(value)); },
    GM_getTabs(callback) { callback(structuredClone({ current: tabData })); },
    setTimeout(callback) {
      if (unloaded) throw new Error("DOCUMENT_UNLOADED");
      callback();
      return 1;
    },
    console: { info() {}, warn() {} },
  });
  vm.runInContext(source, context);
  const api = context.__BING_REWARDS_USERSCRIPT_API__;
  return { api, store, tabData, location, counters, field };
}

test("userscript embeds identical Explore on Bing helpers", () => {
  const { api } = runtime();
  const normalized = (fn) => fn.toString().replace(/\s+/g, " ").trim();
  for (const helper of [extractExploreSearchQueries, isExploreSearchEntry, activateExploreCard]) {
    assert.equal(normalized(api[helper.name]), normalized(helper));
  }
  assert.equal(api.classifyEntry(candidate).reason, "EXPLORE_SEARCH");
});

test("userscript completes Explore on Bing card across activate, submit, wait, and verify phases", async () => {
  // Phase 1: Activate card on /earn and navigate to Bing landing URL.
  const first = runtime({ unloadOnAssign: true });
  await first.api.initializeTabIdentity();
  const state = first.api.createRun("manual");
  state.catalog = [candidate];
  state.claimsRefreshed = true;
  await first.api.executeCatalog(state);
  assert.equal(first.counters.clicks, 1);
  assert.equal(first.location.href, EXPLORE_URL);
  const afterActivate = first.store.get(STATE_KEY);
  assert.equal(afterActivate.phase, "explore-search-submit");
  assert.equal(afterActivate.pending.searchQuery, "鲜花配送");

  // Phase 2: Submit keyword search on Bing page.
  const second = runtime({
    store: first.store,
    tabData: first.tabData,
    href: EXPLORE_URL,
    unloadOnSubmit: true,
  });
  await second.api.initializeTabIdentity();
  await assert.rejects(second.api.resumePhase(second.store.get(STATE_KEY)), /DOCUMENT_UNLOADED/);
  assert.deepEqual(second.counters.submittedQueries, ["鲜花配送"]);
  assert.equal(second.store.get(STATE_KEY).phase, "explore-search-wait");

  // Phase 3: Confirm search results page and navigate back to /earn.
  const third = runtime({
    store: first.store,
    tabData: first.tabData,
    href: second.location.href,
    unloadOnAssign: true,
  });
  await third.api.initializeTabIdentity();
  await third.api.resumePhase(third.store.get(STATE_KEY));
  assert.equal(third.location.href, REWARDS_URL);
  assert.equal(third.store.get(STATE_KEY).phase, "explore-search-verify");
  assert.equal(third.counters.submissions, 0);

  // Phase 4: Verify completed card on /earn.
  const fourth = runtime({
    store: first.store,
    tabData: first.tabData,
    href: REWARDS_URL,
    completed: true,
  });
  await fourth.api.initializeTabIdentity();
  const restored = fourth.store.get(STATE_KEY);
  await fourth.api.resumePhase(restored);
  assert.equal(restored.results[0].outcome, "COMPLETED");
  assert.equal(restored.results[0].reason, "EXPLORE_SEARCH_COMPLETED");
  assert.equal(fourth.counters.submissions, 0);
});

test("userscript falls back to second keyword when first search leaves card incomplete, then fails if still unconfirmed", async () => {
  const first = runtime({ href: REWARDS_URL, completed: false, unloadOnAssign: true });
  await first.api.initializeTabIdentity();
  const state = first.api.createRun("manual");
  state.catalog = [candidate];
  state.claimsRefreshed = true;
  state.pending = {
    entry: candidate,
    recognition: { decision: "ELIGIBLE", reason: "EXPLORE_SEARCH", rewardPoints: 10 },
    startedAt: Date.now(),
    exploreQueries: ["鲜花配送", "Flower Delivery"],
    exploreQueryIndex: 0,
    searchQuery: "鲜花配送",
    searchSubmitted: true,
  };
  state.phase = "explore-search-verify";
  first.store.set(STATE_KEY, structuredClone(state));

  // Verify fails for query 0 -> transitions to query 1 activation & navigates to Bing.
  await first.api.resumePhase(first.store.get(STATE_KEY));
  const afterFallback = first.store.get(STATE_KEY);
  assert.equal(afterFallback.pending.exploreQueryIndex, 1);
  assert.equal(afterFallback.pending.searchQuery, "Flower Delivery");
  assert.equal(afterFallback.phase, "explore-search-submit");
  assert.equal(first.counters.clicks, 1);

  // If query 1 also leaves card incomplete, fail explicitly with EXPLORE_SEARCH_NOT_CONFIRMED.
  const finalVerify = runtime({ store: first.store, tabData: first.tabData, href: REWARDS_URL, completed: false });
  await finalVerify.api.initializeTabIdentity();
  const finalState = finalVerify.store.get(STATE_KEY);
  finalState.phase = "explore-search-verify";
  finalState.pending.searchSubmitted = true;
  finalVerify.store.set(STATE_KEY, structuredClone(finalState));
  await finalVerify.api.resumePhase(finalVerify.store.get(STATE_KEY));
  const doneState = finalVerify.store.get(STATE_KEY);
  assert.equal(doneState.results[0].outcome, "FAILED");
  assert.equal(doneState.results[0].reason, "EXPLORE_SEARCH_NOT_CONFIRMED");
});

test("userscript does not resubmit when reloading a completed Explore search results page", async () => {
  const rt = runtime({
    href: `https://www.bing.com/search?q=${encodeURIComponent("鲜花配送")}`,
    completed: true,
    unloadOnAssign: true,
  });
  await rt.api.initializeTabIdentity();
  const state = rt.api.createRun("manual");
  state.catalog = [candidate];
  state.claimsRefreshed = true;
  state.pending = {
    entry: candidate,
    recognition: { decision: "ELIGIBLE", reason: "EXPLORE_SEARCH", rewardPoints: 10 },
    startedAt: Date.now(),
    exploreQueries: ["鲜花配送"],
    exploreQueryIndex: 0,
    searchQuery: "鲜花配送",
    searchSubmitted: true,
    searchDocumentId: "previous-document",
  };
  state.phase = "explore-search-wait";
  rt.store.set(STATE_KEY, structuredClone(state));

  await rt.api.resumePhase(rt.store.get(STATE_KEY));
  assert.equal(rt.counters.submissions, 0);
  assert.equal(rt.store.get(STATE_KEY).phase, "explore-search-verify");
});
