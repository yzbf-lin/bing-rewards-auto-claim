import test from "node:test";
import assert from "node:assert/strict";

import { extractExploreSearchQueries, isExploreSearchEntry } from "../src/shared/explore-search.js";
import { classifyEntry } from "../src/shared/task-policy.js";
import { activateExploreCard, collectRewardsEntries } from "../src/content/page-actions.js";
import { buildPopupModel } from "../src/popup/model.js";

const EXPLORE_URL = "https://www.bing.com/?form=ML2PCR&OCID=ML2PCR&PUBL=RewardsDO&CREA=ML2PCR&PC=ML2PCR&rwAutoFlyout=exb";

function exploreEntry(overrides = {}) {
  return {
    section: "在必应上浏览",
    title: "轻松停车",
    description: "在必应搜索以最优惠价格预订机场停车位",
    imageUrl: "https://bing.com/th?id=OMR.Airport_parking.png&pid=Rewards&qlt=100&r=0",
    text: "轻松停车 在必应搜索以最优惠价格预订机场停车位 +10",
    kind: "link",
    url: EXPLORE_URL,
    disabled: false,
    rewardPoints: 10,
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

test("extractExploreSearchQueries extracts actionable keywords from observed Chinese cards", () => {
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry()),
    ["预订机场停车位", "Airport parking"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "送上一份微笑",
      description: "在必应上搜索快速且新鲜的鲜花配送选项",
      imageUrl: "https://bing.com/th?id=OMR.Flower_Delivery.png&pid=Rewards&qlt=100&r=0",
    })),
    ["鲜花配送", "Flower Delivery"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "畅享你喜爱的内容",
      description: "在必应上搜索以找到最佳的流媒体平台和套餐",
      imageUrl: "https://bing.com/th?id=OMR.Streaming_services.png&pid=Rewards&qlt=100&r=0",
    })),
    ["流媒体平台和套餐", "Streaming services"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "了解您的信用评分",
      description: "在必应上搜索以查看您的信用报告并提升您的信用评分",
      imageUrl: "https://bing.com/th?id=OMR.Credit_report.png&pid=Rewards&qlt=100&r=0",
    })),
    ["信用报告", "Credit report"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "即将启程",
      description: "在必应搜索，预订实惠的航班，开启您的下一次旅行",
      imageUrl: "https://bing.com/th?id=OMR.Flights.png&pid=Rewards&qlt=100&r=0",
    })),
    ["预订实惠的航班", "Flights"],
  );
});

test("extractExploreSearchQueries uses concrete terms for generic placeholder cards and handles unseen cards", () => {
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "有症状吗？",
      description: "在必应上搜索某种健康状况，了解其症状",
      imageUrl: "https://bing.com/th?id=OMR.Health.png&pid=Rewards&qlt=100&r=0",
    })),
    ["感冒症状", "flu symptoms"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "学习一道新菜",
      description: "在必应上搜索新食谱",
      imageUrl: "https://bing.com/th?id=OMR.Recipe.png&pid=Rewards&qlt=100&r=0",
    })),
    ["家常菜食谱", "chicken recipe"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "探索电子游戏",
      description: "在必应上搜索以探索电子游戏",
      imageUrl: "https://bing.com/th?id=OMR.Video_games.png&pid=Rewards&qlt=100&r=0",
    })),
    ["电子游戏", "Minecraft"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "Park with ease",
      description: "Search on Bing to book airport parking at the best price",
      imageUrl: "https://bing.com/th?id=OMR.Airport_parking.png&pid=Rewards",
    })),
    ["book airport parking", "Airport parking"],
  );
  assert.deepEqual(
    extractExploreSearchQueries(exploreEntry({
      title: "轻松停车",
      description: null,
      imageUrl: null,
      text: "轻松停车 在必应搜索以最优惠价格预订机场停车位 +10",
    })),
    ["预订机场停车位", "机场停车位"],
  );
});

test("classifyEntry routes unlocked Explore on Bing cards including gaming topics while skipping locked or completed ones", () => {
  assert.deepEqual(classifyEntry(exploreEntry()), {
    decision: "ELIGIBLE",
    reason: "EXPLORE_SEARCH",
    rewardPoints: 10,
  });

  // Gaming search cards inside Explore on Bing must not be misclassified as Xbox/gaming punchcards.
  assert.deepEqual(classifyEntry(exploreEntry({
    title: "探索电子游戏",
    description: "在必应上搜索以探索电子游戏",
    text: "探索电子游戏 在必应上搜索以探索电子游戏 +10",
  })), {
    decision: "ELIGIBLE",
    reason: "EXPLORE_SEARCH",
    rewardPoints: 10,
  });

  // Recognized by rwAutoFlyout=exb even under a renamed or English section header.
  assert.equal(isExploreSearchEntry(exploreEntry({ section: "Explore on Bing" })), true);
  assert.equal(isExploreSearchEntry(exploreEntry({ section: "其他分组" })), true);

  // Completed cards are skipped.
  assert.deepEqual(classifyEntry(exploreEntry({
    text: "即将启程 在必应搜索，预订实惠的航班，开启您的下一次旅行 10 已完成",
    signals: { hasRewardBadge: true, completed: true },
  })), {
    decision: "SKIPPED",
    reason: "COMPLETED",
    rewardPoints: 10,
  });

  // Locked ("明天解锁") cards are skipped as DISABLED even if rendered as a link.
  assert.deepEqual(classifyEntry(exploreEntry({
    title: "了解您的信用评分",
    description: "在必应上搜索以查看您的信用报告并提升您的信用评分",
    text: "了解您的信用评分 在必应上搜索以查看您的信用报告并提升您的信用评分 +10 明天解锁",
    disabled: false,
  })), {
    decision: "SKIPPED",
    reason: "DISABLED",
    rewardPoints: 10,
  });

  // Untrusted destinations are never recognized as explore search tasks.
  assert.equal(isExploreSearchEntry(exploreEntry({ url: "https://evil.example/?rwAutoFlyout=exb" })), false);
});

test("collectRewardsEntries collects optional Explore on Bing section without reporting it missing when absent", () => {
  const requiredNames = ["连续打卡任务", "升级活动", "任务", "日常任务"];
  const makeCard = ({ tagName = "A", title, description, badge, extra = "", href = EXPLORE_URL, imageUrl = null, dataDisabled = null }) => {
    const attrs = new Map();
    if (href) attrs.set("href", href);
    if (dataDisabled) attrs.set("data-disabled", dataDisabled);
    const fullText = [title, description, badge, extra].filter(Boolean).join(" ");
    const paragraphs = [title, description, badge].filter(Boolean).map((textContent) => ({ textContent }));
    return {
      tagName,
      href,
      innerText: fullText,
      textContent: fullText,
      disabled: false,
      parentElement: null,
      getAttribute: (name) => attrs.get(name) ?? null,
      hasAttribute: (name) => attrs.has(name),
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
      querySelector(selector) {
        if (selector === "img[alt]") return { getAttribute: () => title };
        if (selector === "img[src]" || selector === "img") return imageUrl ? { getAttribute: () => imageUrl } : null;
        if (selector === "p") return paragraphs[0] ?? null;
        return null;
      },
      querySelectorAll(selector) {
        return selector === "p" ? paragraphs : [];
      },
      matches: (selector) => selector.includes("a") ? tagName === "A" : tagName === "BUTTON",
    };
  };

  const unlockedCard = makeCard({
    title: "送上一份微笑",
    description: "在必应上搜索快速且新鲜的鲜花配送选项",
    badge: "+10",
    imageUrl: "https://bing.com/th?id=OMR.Flower_Delivery.png&pid=Rewards&qlt=100&r=0",
  });
  const lockedCard = makeCard({
    title: "了解您的信用评分",
    description: "在必应上搜索以查看您的信用报告并提升您的信用评分",
    badge: "+10",
    extra: "明天解锁",
    dataDisabled: "true",
  });
  const exploreGroup = {
    parentElement: null,
    getAttribute: (name) => name === "aria-label" ? "在必应上浏览" : null,
    querySelectorAll: () => [unlockedCard, lockedCard],
  };
  unlockedCard.parentElement = exploreGroup;
  lockedCard.parentElement = exploreGroup;

  const baseGroups = requiredNames.map((name) => ({
    parentElement: null,
    getAttribute: (attr) => attr === "aria-label" ? name : null,
    querySelectorAll: () => [],
  }));

  globalThis.document = {
    querySelectorAll(selector) {
      if (selector === "h2") return [...requiredNames, "在必应上浏览"].map((textContent) => ({ textContent }));
      if (selector === '[role="group"]') return [...baseGroups, exploreGroup];
      return [];
    },
    getElementById: () => null,
  };

  const withExplore = collectRewardsEntries();
  assert.deepEqual(withExplore.missingSections, []);
  assert.equal(withExplore.entries.length, 2);
  assert.equal(withExplore.entries[0].section, "在必应上浏览");
  assert.equal(withExplore.entries[0].description, "在必应上搜索快速且新鲜的鲜花配送选项");
  assert.equal(withExplore.entries[0].imageUrl, "https://bing.com/th?id=OMR.Flower_Delivery.png&pid=Rewards&qlt=100&r=0");
  assert.equal(withExplore.entries[0].disabled, false);
  assert.equal(withExplore.entries[1].disabled, true);

  // When absent, missingSections remains empty.
  globalThis.document = {
    querySelectorAll(selector) {
      if (selector === "h2") return requiredNames.map((textContent) => ({ textContent }));
      if (selector === '[role="group"]') return baseGroups;
      return [];
    },
    getElementById: () => null,
  };
  const withoutExplore = collectRewardsEntries();
  assert.deepEqual(withoutExplore.missingSections, []);
  assert.equal(withoutExplore.entries.length, 0);
});

test("activateExploreCard keeps target intact, prevents immediate navigation, and waits for activation toast", async () => {
  const attrs = new Map([
    ["data-rewards-auto-id", "reward-entry-4-1"],
    ["target", "_blank"],
  ]);
  const listeners = [];
  let prevented = false;
  let toastShown = false;
  const card = {
    tagName: "A",
    href: EXPLORE_URL,
    hidden: false,
    clicked: false,
    getAttribute: (name) => attrs.get(name) ?? null,
    hasAttribute: (name) => attrs.has(name),
    setAttribute: (name, value) => attrs.set(name, value),
    contains: (target) => target === card,
    click() {
      this.clicked = true;
      for (const listener of [...listeners]) {
        listener({ target: card, preventDefault() { prevented = true; } });
      }
      setTimeout(() => { toastShown = true; }, 5);
    },
  };
  globalThis.document = {
    body: { get innerText() { return toastShown ? "已激活! 在必应上搜索以完成此活动" : "在必应上浏览"; } },
    querySelector: (selector) => selector.includes("reward-entry-4-1") ? card : null,
    addEventListener: (_type, fn) => listeners.push(fn),
    removeEventListener: (_type, fn) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };

  const result = await activateExploreCard("reward-entry-4-1", { waitAttempts: 10, pollMs: 5 });
  assert.deepEqual(result, { activated: true, url: EXPLORE_URL, toastConfirmed: true });
  assert.equal(card.clicked, true);
  assert.equal(prevented, true);
  assert.equal(attrs.get("target"), "_blank");
  assert.equal(listeners.length, 0);

  // Rejects untrusted URLs.
  card.href = "https://untrusted.example/phish";
  assert.equal(await activateExploreCard("reward-entry-4-1", { waitAttempts: 2, pollMs: 1 }), null);
});

test("buildPopupModel maps Explore on Bing status reasons to Chinese labels", () => {
  const model = buildPopupModel({
    currentRun: null,
    lastRun: {
      status: "completed",
      summary: { total: 2, completed: 1, skipped: 0, failed: 1 },
      results: [
        { section: "在必应上浏览", title: "轻松停车", outcome: "COMPLETED", reason: "EXPLORE_SEARCH_COMPLETED" },
        { section: "在必应上浏览", title: "送上一份微笑", outcome: "FAILED", reason: "EXPLORE_SEARCH_NOT_CONFIRMED" },
      ],
    },
    taskMemory: {},
  });
  assert.equal(model.groups[0].items[0].reasonLabel, "浏览搜索任务已完成并确认");
  assert.equal(model.groups[0].items[1].reasonLabel, "已提交搜索，尚未确认任务卡完成");
});
