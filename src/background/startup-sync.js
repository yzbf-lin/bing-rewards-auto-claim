function parseBingUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    if (url.hostname === "bing.com" || url.hostname.endsWith(".bing.com")) return url;
    return null;
  } catch {
    return null;
  }
}

export async function injectOverlayIntoExistingBingTabs({
  chromeApi,
  showProgress,
  logger = console,
}) {
  if (typeof chromeApi?.tabs?.query !== "function" || typeof showProgress !== "function") {
    return 0;
  }
  let tabs = [];
  try {
    tabs = await chromeApi.tabs.query({ url: ["https://*.bing.com/*"] });
  } catch (error) {
    logger.warn("[Rewards Auto Claim] QUERY_BING_TABS_FAILED", error?.message ?? String(error));
    return 0;
  }

  let injected = 0;
  for (const tab of tabs ?? []) {
    if (!tab?.id || tab.discarded || tab.status === "unloaded") continue;
    if (!parseBingUrl(tab.url)) continue;
    try {
      const ok = await showProgress({ targetTabId: tab.id });
      if (ok) injected += 1;
    } catch (error) {
      logger.warn("[Rewards Auto Claim] STARTUP_OVERLAY_FAILED", error?.message ?? String(error));
    }
  }
  return injected;
}

export async function handleBingTabUpdated({
  tabId,
  changeInfo,
  tab,
  showProgress,
  checkCatchUp,
  logger = console,
}) {
  if (changeInfo?.status !== "complete" || !tabId) return false;
  const parsed = parseBingUrl(tab?.url);
  if (!parsed) return false;

  if (typeof showProgress === "function") {
    try {
      await showProgress({ targetTabId: tabId });
    } catch (error) {
      logger.warn("[Rewards Auto Claim] TAB_OVERLAY_FAILED", error?.message ?? String(error));
    }
  }

  if (parsed.hostname === "rewards.bing.com" && typeof checkCatchUp === "function") {
    try {
      await checkCatchUp("tab_catch_up");
    } catch (error) {
      logger.warn("[Rewards Auto Claim] TAB_CATCH_UP_FAILED", error?.message ?? String(error));
    }
  }
  return true;
}
