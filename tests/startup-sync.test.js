import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

import {
  handleBingTabUpdated,
  injectOverlayIntoExistingBingTabs,
} from "../src/background/startup-sync.js";

const widgetSource = await readFile(new URL("../src/content/floating-widget.js", import.meta.url), "utf8");
const userscriptSource = await readFile(new URL("../userscript/bing-rewards-auto-claim.user.js", import.meta.url), "utf8");

test("injectOverlayIntoExistingBingTabs injects into active Bing tabs and skips discarded or non-Bing tabs", async () => {
  const injected = [];
  const chromeApi = {
    tabs: {
      async query() {
        return [
          { id: 1, url: "https://rewards.bing.com/earn", status: "complete" },
          { id: 2, url: "https://www.bing.com/", status: "complete" },
          { id: 3, url: "https://rewards.bing.com/dashboard", status: "unloaded" },
          { id: 4, url: "https://www.bing.com/search?q=test", status: "complete", discarded: true },
          { id: 5, url: "https://example.com/", status: "complete" },
        ];
      },
    },
  };

  const count = await injectOverlayIntoExistingBingTabs({
    chromeApi,
    showProgress: async ({ targetTabId }) => {
      injected.push(targetTabId);
      return true;
    },
    logger: { warn() {} },
  });

  assert.equal(count, 2);
  assert.deepEqual(injected, [1, 2]);
});

test("handleBingTabUpdated ensures overlay on Bing pages and triggers catch-up only on Rewards pages", async () => {
  const overlays = [];
  const catchUps = [];
  const showProgress = async ({ targetTabId }) => overlays.push(targetTabId);
  const checkCatchUp = async (trigger) => catchUps.push(trigger);

  assert.equal(await handleBingTabUpdated({
    tabId: 10,
    changeInfo: { status: "loading" },
    tab: { url: "https://rewards.bing.com/earn" },
    showProgress,
    checkCatchUp,
  }), false);

  assert.equal(await handleBingTabUpdated({
    tabId: 11,
    changeInfo: { status: "complete" },
    tab: { url: "https://www.bing.com/" },
    showProgress,
    checkCatchUp,
  }), true);
  assert.deepEqual(overlays, [11]);
  assert.deepEqual(catchUps, []);

  assert.equal(await handleBingTabUpdated({
    tabId: 12,
    changeInfo: { status: "complete" },
    tab: { url: "https://rewards.bing.com/earn" },
    showProgress,
    checkCatchUp,
  }), true);
  assert.deepEqual(overlays, [11, 12]);
  assert.deepEqual(catchUps, ["tab_catch_up"]);
});

test("floating widget reattaches when hydration removes it and recovers from a 0x0 cold-start viewport", () => {
  class Element {
    constructor() {
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.parts = new Map();
      this.isConnected = false;
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    removeEventListener(name) { this.listeners.delete(name); }
    dispatch(name) { this.listeners.get(name)?.({}); }
    attachShadow() { return this.shadowRoot = new Element(); }
    querySelector(selector) {
      if (!this.parts.has(selector)) this.parts.set(selector, new Element());
      return this.parts.get(selector);
    }
    append(child) { child.isConnected = true; }
    remove() { this.isConnected = false; }
  }

  let observerCallback = null;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(callback) { observerCallback = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  }

  const win = new Element();
  win.innerWidth = 0;
  win.innerHeight = 0;
  const doc = new Element();
  doc.visibilityState = "visible";
  doc.documentElement = new Element();
  doc.createElement = () => new Element();

  const context = vm.createContext({
    window: win,
    document: doc,
    MutationObserver: FakeMutationObserver,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(widgetSource, context);
  const widget = context.createRewardsFloatingWidget({ hostId: "cold-start-orb" });

  // Simulate Next.js hydration detaching the host element.
  widget.host.isConnected = false;
  observerCallback();
  assert.equal(widget.host.isConnected, true);

  // Simulate window becoming visible with real dimensions after cold start.
  win.innerWidth = 1280;
  win.innerHeight = 800;
  win.dispatch("pageshow");
  assert.equal(parseFloat(widget.host.style.left), 1280 - 56 - 24);
  assert.equal(parseFloat(widget.host.style.top), 96);

  widget.destroy();
  assert.equal(disconnected, true);
});

test("userscript retries after transient GM_getTab timeout and replaces stale closed-tab automatic runs", async () => {
  const store = new Map();
  const staleRun = {
    runId: "old-run",
    ownerTabId: "closed-tab-id",
    revision: 3,
    trigger: "automatic",
    status: "running",
    startedAt: "2026-08-04T01:00:00.000Z",
    phase: "scan-earn",
    results: [],
  };
  store.set("bingRewardsAutoClaimState", staleRun);
  store.set("bingRewardsAutoClaimLastAutomaticDate", "2026-08-04");

  let getTabCalls = 0;
  const tabData = {};
  const listeners = new Map();
  const context = vm.createContext({
    __BING_REWARDS_USERSCRIPT_TEST__: true,
    URL,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 7, 5, 1, 0, 0)])); }
      static now() { return Date.UTC(2026, 7, 5, 1, 0, 0); }
    },
    location: { href: "https://rewards.bing.com/earn", hostname: "rewards.bing.com", assign() {} },
    document: {
      visibilityState: "visible",
      getElementById: (id) => id === "bing-rewards-userscript-panel"
        ? { __rewardsFloatingWidget: { ensureVisible() {}, setStatus() {} } }
        : null,
      addEventListener: (name, fn) => listeners.set(name, fn),
      querySelectorAll: () => [],
    },
    window: {
      location: { href: "https://rewards.bing.com/earn", hostname: "rewards.bing.com" },
      addEventListener: (name, fn) => listeners.set(`win:${name}`, fn),
    },
    GM_getValue: (key, fallback) => store.has(key) ? structuredClone(store.get(key)) : fallback,
    GM_setValue: (key, value) => store.set(key, structuredClone(value)),
    GM_getTab(callback) {
      getTabCalls += 1;
      if (getTabCalls === 1) return; // Simulate hung cold-start GM_getTab callback.
      callback(structuredClone(tabData));
    },
    GM_saveTab: (value) => Object.assign(tabData, structuredClone(value)),
    GM_getTabs: (callback) => callback({ current: tabData }), // Old owner tab is gone.
    setTimeout(callback, ms) {
      if (ms === 4000) callback(); // Fire only the GM_getTab timeout synchronously.
      return 1;
    },
    clearTimeout() {},
    console: { info() {}, warn() {} },
  });
  vm.runInContext(userscriptSource, context);
  const api = context.__BING_REWARDS_USERSCRIPT_API__;

  // First call times out, clears cached promise, and second call succeeds cleanly.
  await assert.rejects(api.initializeTabIdentity(), /TAB_IDENTITY_TIMEOUT/);
  const tabId = await api.initializeTabIdentity();
  assert.ok(tabId);
  assert.equal(getTabCalls, 2);

  // Stale running state from a closed tab can be taken over by automatic startRun.
  assert.equal(await api.canRestartRun(staleRun), true);
  await api.startRun("automatic");
  const next = store.get("bingRewardsAutoClaimState");
  assert.notEqual(next.runId, "old-run");
  assert.equal(next.ownerTabId, tabId);
  assert.equal(next.trigger, "automatic");
});
