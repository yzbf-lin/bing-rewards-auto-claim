// Keep each helper self-contained so the userscript can embed them verbatim.
export function extractExploreSearchQueries(entry) {
  if (!entry || typeof entry !== "object") return [];
  const normalizeSpace = (value) => String(value ?? "").replace(/[\t\r\n]+/gu, " ").replace(/\s+/gu, " ").trim();
  const sanitize = (value) => {
    const query = normalizeSpace(value)
      .replace(/^[，,。！？!?.:：、;；"“”'‘’()（）[\]【】\-—]+/u, "")
      .replace(/[，,。！？!?.:：、;；"“”'‘’()（）[\]【】\-—]+$/u, "")
      .slice(0, 80)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trim();
    if (query.length < 2 || /[\u0000-\u001f\u007f-\u009f]/u.test(query) || !/\p{L}/u.test(query)) return null;
    if (/(?:[a-z][a-z\d+.-]*:\/\/|\bwww\.)/iu.test(query) ||
        /^(?:(?:javascript|data|mailto|file|about):|\/\/|[^\s]+\.\p{L}{2,}(?:[/?#][^\s]*)?$)/iu.test(query)) {
      return null;
    }
    if (/^(?:必[应應]|bing|microsoft\s+rewards|rewards|在(?:必[应應]|bing)上?[浏瀏][览覽]|explore\s+on\s+bing)$/iu.test(query)) {
      return null;
    }
    return query;
  };

  const title = normalizeSpace(entry.title);
  let description = normalizeSpace(entry.description);
  if (!description) {
    let raw = normalizeSpace(entry.text);
    if (title && raw.startsWith(title)) raw = raw.slice(title.length).trim();
    raw = raw
      .replace(/\s*(?:已完成|已[领領]取|completed|claimed|明天解[锁鎖]|明日解[鎖锁]|unlocks?\s+tomorrow)\s*$/iu, "")
      .replace(/\s*\+?\s*[\d,]{1,9}(?:\s*(?:[积積]分|[点點]|points?))?\s*$/iu, "")
      .trim();
    description = raw;
  }

  const queries = [];
  const seen = new Set();
  const add = (value) => {
    const query = sanitize(value);
    if (!query) return;
    const key = query.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(query);
  };

  const combined = `${title} ${description}`;
  const concretePresets = [
    { pattern: /某种健康状况|某種健康狀況|健康状况.*症状|健康狀況.*症狀|symptoms?\s+of\s+a\s+health\s+condition/iu, terms: ["感冒症状", "flu symptoms"] },
    { pattern: /新食[谱譜]|食[谱譜]|new\s+recipes?|\brecipe\b/iu, terms: ["家常菜食谱", "chicken recipe"] },
    { pattern: /某个[单單][词詞].*(?:含[义義]|意思)|[扩擴]展[词詞][汇彙]|meaning\s+of\s+a\s+word|expand\s+your\s+vocabulary/iu, terms: ["serendipity 意思", "meaning of serendipity"] },
    { pattern: /喜欢的歌曲.*歌词|喜歡的歌曲.*歌詞|song\s+lyrics/iu, terms: ["稻香 歌词", "song lyrics"] },
    { pattern: /下一个目的地的天气|下一個目的地的天氣|weather\s+(?:at|in|for)\s+your\s+next\s+destination/iu, terms: ["北京天气", "Tokyo weather"] },
    { pattern: /电子游[戏戲]|電子遊[戲戏]|video\s*games?/iu, terms: ["电子游戏", "Minecraft"] },
    { pattern: /[汇匯]率[换換]算|currency\s+converter/iu, terms: ["美元人民币汇率", "USD to CNY"] },
    { pattern: /翻[译譯]|translate/iu, terms: ["英语翻译", "English to Chinese translate"] },
    { pattern: /股票行情|stock\s+(?:market|price|quote)/iu, terms: ["微软股票", "MSFT stock"] },
  ];
  for (const preset of concretePresets) {
    if (preset.pattern.test(combined)) {
      for (const term of preset.terms) add(term);
      break;
    }
  }

  let secondaryCandidates = [];
  if (description) {
    const cleaned = description
      .replace(/^(?:在\s*(?:必[应應]|bing)\s*上?\s*(?:搜索|搜尋)|使用\s*(?:必[应應]|bing)\s*(?:搜索|搜尋)|(?:搜索|搜尋))(?:一下|[关關]于|[關关]於)?\s*[，,：:、]?\s*/iu, "")
      .replace(/^(?:search(?:\s+on\s+bing)?\s+(?:for|to)\s+|use\s+bing\s+to\s+search\s+(?:for|to)\s+)/iu, "")
      .trim();

    const firstClause = cleaned.split(/[，,。；;！!？?]/u)[0]?.trim() || cleaned;
    const stripChineseLead = (value) => value
      .replace(/^(?:以|来|來|去|[并並])?\s*(?:找到|查找|[寻尋]找|探索|查看|了解|[获獲]取|[发發][现現]|[浏瀏][览覽]|比[较較])?\s*/u, "")
      .replace(/^(?:最[优優]惠价格|最[优優]惠價格|最佳的?|最好的?|快速且新[鲜鮮]的?|新[鲜鮮]的?|[实實]惠的?|最新的?|[热熱][门門]的?|您的?|你的?|各[种種]|更多)\s*/u, "")
      .trim();
    const stripEnglishLead = (value) => value
      .replace(/^(?:find|discover|explore|check|view|learn(?:\s+about)?|get|compare)\s+/iu, "")
      .replace(/^(?:the\s+)?(?:best|top|fast\s+and\s+fresh|fresh|cheap|affordable|latest|your|a|an)\s+/iu, "")
      .replace(/\s+(?:at\s+the\s+best\s+prices?|near\s+you|online|today)$/iu, "")
      .trim();

    const clauseBase = stripEnglishLead(stripChineseLead(firstClause));
    const beforeAnd = clauseBase.split(/\s*(?:并|並|以提升|来提升|來提升|了解其|开启|開啟)\s*/u)[0]?.trim() || clauseBase;
    const concise = beforeAnd
      .replace(/(?:[选選][项項]|推荐|推薦)$/u, "")
      .trim();
    const tighter = concise
      .replace(/^(?:[预預][订訂]|[购購][买買]|查看|了解|查找|找到)\s*/u, "")
      .trim();

    add(concise);
    secondaryCandidates = [tighter, beforeAnd, clauseBase];
  }

  if (typeof entry.imageUrl === "string") {
    const omrMatch = entry.imageUrl.match(/[?&]id=OMR\.([A-Za-z][A-Za-z0-9_-]{2,40})\.(?:png|jpe?g|webp)/i);
    if (omrMatch) {
      add(omrMatch[1].replace(/[_-]+/g, " "));
    }
  }

  for (const candidate of secondaryCandidates) add(candidate);
  if (queries.length === 0 && title) add(title);
  return queries.slice(0, 2);
}

export function isExploreSearchEntry(entry) {
  if (!entry || entry.kind !== "link") return false;
  let parsedUrl;
  try {
    parsedUrl = new URL(entry.url);
    if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password || parsedUrl.port ||
        !(parsedUrl.hostname === "bing.com" || parsedUrl.hostname.endsWith(".bing.com"))) return false;
  } catch {
    return false;
  }

  const section = String(entry.section ?? "").replace(/\s+/g, " ").trim();
  const isExploreSection = /^(?:在(?:必[应應]|bing)上[浏瀏][览覽]|explore\s+on\s+bing)$/i.test(section);
  const isExploreFlyout = /^exb$/i.test(parsedUrl.searchParams.get("rwAutoFlyout") ?? "");
  if (!isExploreSection && !isExploreFlyout) return false;

  const text = `${String(entry.title ?? "")} ${String(entry.description ?? "")} ${String(entry.text ?? "")}`;
  if (/明天解[锁鎖]|明日解[鎖锁]|unlocks?\s+tomorrow|将于.+解[锁鎖]|將於.+解[鎖锁]|即将解[锁鎖]|即將解[鎖锁]/i.test(text)) {
    return false;
  }
  if (/答[题題]|[测測][验驗]|trivia|\bquiz\b|拼[图圖]|puzzle|投票|poll|下[载載]|安[装裝]|download|install|邀[请請]|invite|refer|默[认認]搜索引擎|default\s+search/i.test(text)) {
    return false;
  }

  return extractExploreSearchQueries(entry).length > 0;
}
