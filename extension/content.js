(() => {
  "use strict";

  const CLICKABLE = "button, a, [role='button'], input[type='button'], input[type='submit']";
  const JOB_LINK_RE = /\/job_detail\/([^/?#]+)\.html/i;
  const BLOCK_TEXTS = ["验证码", "安全验证", "请登录", "扫码登录", "登录后", "异常访问", "访问过于频繁"];
  const BLOCK_PATH_RE = /\/(?:web\/passport|web\/user|safe|verify|security)/i;
  const DIALOGS = "[role='dialog'], [class*='dialog'], [class*='modal'], [class*='toast']";
  const ACTIVE_RE = /刚刚活跃|今日活跃|昨[日天]活跃|本周活跃|本月活跃|近?半年[前内]?活跃|(?:\d+|[一二三四五六七八九十两]+)\s*(?:日|天|周|个月|月|年)内活跃|(?:\d+|[一二三四五六七八九十两]+)\s*(?:分钟|小时|天|周|个月|月|年)前(?:在线|活跃)|(?<=先生|女士)在线|(?<=^|\s)在线(?![\u4e00-\u9fa5])/;

  // 有些岗位描述是从 PDF 贴过来的，汉字被换成了长得一样的部首字符
  const RADICALS = Object.fromEntries(Array.from("⺟母⺠民⻄西⻅见⻆角⻉贝⻋车⻓长⻔门⻘青⻚页⻛风⻜飞⻝食⻢马⻥鱼⻦鸟⻨麦⻩黄⻬齐⻰龙".matchAll(/(.)(.)/gu), (m) => [m[1], m[2]]));
  const fixRadicals = (text) => text.replace(/[\u2e80-\u2fdf]/g, (ch) => RADICALS[ch] || ch.normalize("NFKC"));

  // 只取肉眼能看到的字：页面里混着隐藏的「boss」「直聘」「kanzhun」和样式代码，textContent 会全部带出来。
  // 保留换行，行内空白合并
  function visibleText(el) {
    if (!el) return "";
    return fixRadicals(String(el.innerText || ""))
      .replace(/\u00a0/g, " ")
      .replace(/来自BOSS直聘/g, "")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  }

  const flatText = (el) => normalizeText(visibleText(el));

  function firstText(root, selectors) {
    for (const selector of selectors) {
      const text = flatText(root.querySelector(selector));
      if (text) return text;
    }
    return "";
  }

  const normalizeText = (value) => String(value || "")
    .replace(/\s+/g, " ")
    .replace(/\u00a0/g, " ")
    .trim();

  function visible(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  }

  function center(el) {
    const rect = el.getBoundingClientRect();
    return {
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom
      }
    };
  }

  function stableHash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function nearestCard(anchor) {
    const selectors = [
      ".job-card-wrapper",
      ".job-card-body",
      ".job-list-box li",
      ".search-job-result li",
      "[class*='job-card']",
      "li"
    ];
    for (const selector of selectors) {
      const found = anchor.closest(selector);
      if (found && visible(found)) return found;
    }
    let node = anchor.parentElement;
    while (node && node !== document.body) {
      const rect = node.getBoundingClientRect();
      const text = normalizeText(node.textContent);
      if (rect.width > 180 && rect.height > 45 && text.length > 12) return node;
      node = node.parentElement;
    }
    return anchor;
  }

  function parseCompanyFromCard(card) {
    const named = firstText(card, [".boss-name", ".company-name"]);
    if (named) return named;
    const link = Array.from(card.querySelectorAll("a[href*='/gongsi/']")).map(flatText).find(isCompanyName);
    return link || "";
  }

  // 公司链接里混着「查看所有职位」「公司」这样的导航文字
  function isCompanyName(text) {
    return text.length >= 2 && !/^公司$|查看|职位/.test(text);
  }

  function parseSalaryText(text) {
    const match = normalizeText(text).match(/(\d+(?:\.\d+)?\s*[-~至]\s*\d+(?:\.\d+)?\s*[Kk]|(\d+(?:\.\d+)?\s*[-~至]\s*\d+(?:\.\d+)?)\s*元\/(?:时|小时|天|日|月)|\d+(?:\.\d+)?\s*元\/(?:时|小时|天|日|月)|\d+\s*[Kk]\s*以上|\d+\s*[Kk])/);
    return match ? match[0].replace(/\s+/g, "") : "";
  }

  function parseCityText(text) {
    const raw = normalizeText(text);
    const addressIndex = raw.indexOf("工作地址");
    if (addressIndex >= 0) return raw.slice(addressIndex, addressIndex + 180);

    const cityLine = raw.match(/(?:北京|上海|天津|重庆|杭州|深圳|广州|成都|武汉|南京|苏州|西安|长沙|郑州|青岛|济南|厦门|福州|宁波|无锡|合肥|东莞|佛山|珠海|中山|惠州|常州|南通|嘉兴|绍兴|金华|台州|温州|昆明|贵阳|南宁|海口|三亚|南昌|太原|石家庄|沈阳|大连|长春|哈尔滨|呼和浩特|兰州|银川|西宁|乌鲁木齐|拉萨)(?:[·\-\s][\u4e00-\u9fa5A-Za-z0-9]+){0,3}/);
    return cityLine ? cityLine[0] : "";
  }

  function parseRecruiterActive(text) {
    const match = normalizeText(text).match(ACTIVE_RE);
    return match ? match[0].replace(/\s+/g, "") : null;
  }

  function collectJobCards() {
    const seen = new Set();
    const cards = [];
    const links = Array.from(document.querySelectorAll("a[href*='/job_detail/']"));

    for (const anchor of links) {
      if (!visible(anchor)) continue;
      const title = flatText(anchor);
      if (!title || title.includes("查看更多信息") || title.length < 2) continue;

      const href = anchor.href || anchor.getAttribute("href") || "";
      const idMatch = href.match(JOB_LINK_RE);
      if (!idMatch) continue; // 导航栏的「职位搜索」也指向 /job_detail/，但没有岗位编号
      const jobId = idMatch[1];
      const key = jobId;
      if (seen.has(key)) continue;

      const c = center(anchor);
      // BOSS 职位列表页通常左侧为职位列表，右侧为详情。排除右侧详情里的“查看更多信息”等 job_detail 链接。
      if (c.rect.left > window.innerWidth * 0.72) continue;

      const card = nearestCard(anchor);
      const cardText = flatText(card);
      const company = parseCompanyFromCard(card);
      const salaryRaw = parseSalaryText(cardText);
      const cityRaw = firstText(card, [".company-location", ".job-area"]) || parseCityText(cardText);

      seen.add(key);
      cards.push({
        jobId,
        key,
        title,
        company,
        salaryRaw,
        cityRaw,
        requirementsRaw: flatText(card.querySelector(".tag-list")),
        recruiterActiveRaw: parseRecruiterActive(cardText),
        rawText: cardText.slice(0, 500),
        detailUrl: href,
        index: cards.length,
        center: c
      });
    }

    cards.sort((a, b) => a.center.rect.top - b.center.rect.top);
    return cards.slice(0, 80);
  }

  function jobLinkAnchors() {
    return Array.from(document.querySelectorAll("a[href*='/job_detail/']")).filter((anchor) => {
      if (!visible(anchor) || !JOB_LINK_RE.test(anchor.href || "")) return false;
      const text = flatText(anchor);
      if (!text || text === "查看更多信息" || text.length < 2) return false;
      const rect = anchor.getBoundingClientRect();
      return rect.left < window.innerWidth * 0.72;
    });
  }

  function rankJobListScrollerCandidates(candidates, anchorCount) {
    const total = Math.max(1, Number(anchorCount) || 0);
    return [...candidates].sort((a, b) => {
      const score = (candidate) => {
        const coverage = Math.min(1, (candidate.matchedAnchors || 0) / total);
        const nativeScroller = /auto|scroll/i.test(candidate.overflowY || "");
        const fullCoverage = candidate.matchedAnchors >= total;
        return coverage * 1000
          + (fullCoverage ? 500 : 0)
          + (nativeScroller ? 200 : 0)
          + (candidate.isDocument ? 100 : 0);
      };
      const scoreDiff = score(b) - score(a);
      if (scoreDiff) return scoreDiff;
      return (b.scrollRange || 0) - (a.scrollRange || 0);
    });
  }

  function findJobListScroller(anchors = jobLinkAnchors()) {
    const candidateNodes = new Set();
    for (const anchor of anchors) {
      let node = anchor.parentElement;
      while (node && node !== document.body) {
        const canScroll = node.scrollHeight > node.clientHeight + 40;
        if (canScroll) candidateNodes.add(node);
        node = node.parentElement;
      }
    }

    const documentScroller = document.scrollingElement || document.documentElement;
    if (documentScroller) candidateNodes.add(documentScroller);

    const candidates = Array.from(candidateNodes).map((node) => {
      const isDocument = node === documentScroller;
      const style = getComputedStyle(node);
      return {
        node,
        matchedAnchors: isDocument ? anchors.length : anchors.filter((anchor) => node.contains(anchor)).length,
        overflowY: style.overflowY,
        isDocument,
        scrollRange: Math.max(0, node.scrollHeight - node.clientHeight)
      };
    });

    return rankJobListScrollerCandidates(candidates, anchors.length)[0]?.node || documentScroller;
  }

  function scrollJobList(direction = 1, amount = 760) {
    const anchors = jobLinkAnchors();
    const target = findJobListScroller(anchors);
    const before = target.scrollTop;
    target.scrollTop = before + (direction > 0 ? amount : -amount);
    const after = target.scrollTop;
    const scrollRange = Math.max(0, target.scrollHeight - target.clientHeight);
    const rect = target === (document.scrollingElement || document.documentElement)
      ? { left: 0, top: 0, width: innerWidth, height: innerHeight }
      : target.getBoundingClientRect();
    return {
      ok: true,
      before,
      after,
      moved: after !== before,
      atEnd: direction > 0 ? after >= scrollRange - 4 : after <= 4,
      scrollHeight: target.scrollHeight,
      clientHeight: target.clientHeight,
      target: target === (document.scrollingElement || document.documentElement)
        ? "document"
        : `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : ""}${target.className ? `.${String(target.className).trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`,
      wheelPoint: {
        cx: Math.round(rect.left + Math.min(rect.width / 2, Math.max(40, innerWidth * 0.3))),
        cy: Math.round(Math.max(80, Math.min(innerHeight - 80, rect.top + rect.height / 2)))
      }
    };
  }

  function findClickableByText(texts, root = document) {
    const targets = texts.map(normalizeText);
    const nodes = Array.from(root.querySelectorAll(CLICKABLE));
    return nodes.find((node) => {
      if (!visible(node)) return false;
      const text = normalizeText(node.textContent || node.value || node.getAttribute("aria-label") || node.title);
      return targets.some((target) => text === target || text.includes(target));
    }) || null;
  }

  function findTextElement(texts, root = document) {
    const targets = texts.map(normalizeText);
    const all = Array.from(root.querySelectorAll("h1,h2,h3,h4,div,span,p"));
    return all.find((node) => {
      if (!visible(node)) return false;
      const text = flatText(node);
      return targets.some((target) => text === target);
    }) || null;
  }

  function detailRootFrom(actionEl) {
    if (!actionEl) {
      const desc = findTextElement(["职位描述"]);
      return desc ? closestLargePanel(desc) : null;
    }
    let node = actionEl.parentElement;
    while (node && node !== document.body) {
      const rect = node.getBoundingClientRect();
      const text = flatText(node);
      if (rect.width >= 280 && rect.height >= 260 && text.includes("职位描述")) return node;
      node = node.parentElement;
    }
    return closestLargePanel(actionEl);
  }

  function closestLargePanel(el) {
    let node = el && el.parentElement;
    while (node && node !== document.body) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= 280 && rect.height >= 240) return node;
      node = node.parentElement;
    }
    return null;
  }

  function pickTitle(root) {
    if (!root) return "";
    const direct = root.querySelector("h1,h2,h3,[class*='job-name'],[class*='job-title'],[class*='name']");
    const text = flatText(direct);
    if (text && text.length <= 80) return text;

    const lines = flatText(root).split(" ").filter(Boolean);
    return lines.find((line) => line.length >= 2 && line.length <= 60 && !["职位描述", "收藏", "举报", "立即沟通", "立即网申", "继续沟通"].includes(line)) || "";
  }

  function extractDescriptionText(rawText) {
    const raw = normalizeText(rawText);
    const start = raw.indexOf("职位描述");
    if (start < 0) return raw.slice(0, 2500);

    const text = raw.slice(start);
    const markerIndexes = [
      "工作地址",
      "公司介绍",
      "工商信息",
      "看过该职位的人",
      "相似职位",
      "推荐职位",
      "竞争力分析",
      "去App",
      "与BOSS随时沟通",
      "BOSS直聘"
    ]
      .map((marker) => text.indexOf(marker))
      .filter((index) => index > 0);

    // 单独的「在线」要像招聘者状态才算，否则「负责在线教育平台」会把后面的职位描述截掉
    const activeMatch = text.match(ACTIVE_RE);
    if (activeMatch && activeMatch.index > 0) {
      const beforeActive = text.slice(0, activeMatch.index).trimEnd();
      const recruiterTitle = beforeActive.match(/[\u4e00-\u9fa5A-Za-z]{1,12}(?:先生|女士)\s*$/);
      if (recruiterTitle) {
        markerIndexes.push(recruiterTitle.index);
      } else {
        const sentenceEnd = Math.max(
          beforeActive.lastIndexOf("。"),
          beforeActive.lastIndexOf("；"),
          beforeActive.lastIndexOf(";")
        );
        markerIndexes.push(sentenceEnd >= 0 ? sentenceEnd + 1 : activeMatch.index);
      }
    }

    const end = markerIndexes.length ? Math.min(...markerIndexes) : 2500;
    return text.slice(0, Math.min(end, 2500)).trim();
  }

  // 详情页看网址；列表页看右侧面板的「查看更多信息」链接。拿不准就返回空
  function detailJobId(root) {
    const own = location.href.match(JOB_LINK_RE);
    if (own) return own[1];
    const more = root && Array.from(root.querySelectorAll("a[href*='/job_detail/']"))
      .find((link) => normalizeText(link.textContent).includes("查看更多信息"));
    const match = more && String(more.href).match(JOB_LINK_RE);
    return match ? match[1] : null;
  }

  // 列表页右侧面板和单独的详情页结构不同，但字段一一对应
  const FIELDS = {
    title: [".job-detail-info .job-name", ".info-primary h1"],
    salary: [".job-detail-info .job-salary", ".info-primary .salary"],
    description: [".job-detail-body .desc", ".job-sec-text"],
    company: [".sider-company .company-info", ".boss-info-attr"],
    address: [".job-address-desc", ".location-address"],
    requirements: [".job-header-info .tag-list", ".info-primary p"]
  };
  const TAGS = ".job-label-list li, .job-keyword-list li";

  function pickCompany(root) {
    // 「万图科技 · 经理」只要前半段
    const named = firstText(root, FIELDS.company).split(/\s*[·\n]\s*/)[0];
    if (isCompanyName(named)) return named;
    const link = Array.from(root.querySelectorAll("a[href*='/gongsi/']")).map(flatText).find(isCompanyName);
    if (link) return link;
    const fromTitle = document.title.match(/_(.+?)招聘-BOSS直聘/);
    return fromTitle ? fromTitle[1] : "";
  }

  function extractDetail() {
    const communicate = findClickableByText(["立即沟通"]);
    const webApply = findClickableByText(["立即网申"]);
    const cont = findClickableByText(["继续沟通"]);
    const actionEl = communicate || webApply || cont;
    const isDetailPage = JOB_LINK_RE.test(location.href);
    const panel = isDetailPage ? document.body : document.querySelector(".job-detail-box");
    const descriptionEl = panel && panel.querySelector(FIELDS.description.join(", "));
    // 认得页面结构就按字段读；BOSS 改版后认不出来，再按文字位置猜
    const root = descriptionEl ? panel : detailRootFrom(actionEl);
    const stay = findClickableByText(["留在此页"]);
    const raw = descriptionEl ? "" : flatText(root);

    const titleText = descriptionEl ? firstText(root, FIELDS.title) : pickTitle(root);
    const title = titleText.replace(/\s*\d+(?:\.\d+)?\s*[-~至]\s*\d+(?:\.\d+)?\s*[Kk](?:·\d+薪)?$/, "");
    const description = descriptionEl
      ? visibleText(descriptionEl)
      : extractDescriptionText(raw).replace(/^职位描述\s*/, "");
    const company = root ? pickCompany(root) : "";
    const bossInfo = root && root.querySelector(".job-boss-info");
    const bossStatus = bossInfo && flatText(bossInfo.querySelector(".boss-active-time, .boss-online-tag"));
    const recruiterActiveRaw = bossInfo
      ? parseRecruiterActive(bossStatus || flatText(bossInfo))
      : parseRecruiterActive(raw.replace(description, " "));

    let action = "unknown";
    if (communicate) action = "communicate";
    else if (webApply) action = "web_apply";
    else if (cont) action = "continue";
    else if (root) action = "unavailable";

    const address = descriptionEl
      ? firstText(root, FIELDS.address)
      : raw.includes("工作地址") ? raw.slice(raw.indexOf("工作地址") + 4).split(/查看更多信息|点击查看地图/)[0].trim().slice(0, 60) : "";
    return {
      present: !!root && !!description,
      key: stableHash(`${title}|${company}|${description.slice(0, 500)}`),
      jobId: detailJobId(root),
      title,
      company,
      salaryRaw: parseSalaryText(descriptionEl ? firstText(root, FIELDS.salary) : raw),
      cityRaw: parseCityText(address),
      requirements: descriptionEl ? firstText(root, FIELDS.requirements) : "",
      tags: root ? Array.from(root.querySelectorAll(TAGS)).map(flatText).filter(Boolean).slice(0, 20) : [],
      description: description.slice(0, 6000),
      recruiterActiveRaw,
      recruiterRole: bossInfo ? flatText(bossInfo.querySelector(".boss-info-attr")) : "",
      addressRaw: address || null,
      action,
      actionLabel: webApply ? "立即网申" : communicate ? "立即沟通" : cont ? "继续沟通" : "",
      actionCenter: actionEl ? center(actionEl) : null,
      stayOnPageCenter: stay ? center(stay) : null
    };
  }

  function visibleDialogTexts() {
    return Array.from(document.querySelectorAll(DIALOGS))
      .filter(visible)
      .map((el) => flatText(el).slice(0, 500))
      .filter(Boolean);
  }

  // blocked 表示需要人工处理（登录、验证），任务必须停；其余的 ok:false 只是这个页面不对
  function pageStatus(hasJob, dialogText) {
    const url = location.href;
    const path = location.pathname || "";
    if (BLOCK_PATH_RE.test(path) && !/^\/web\/geek\//.test(path)) {
      return { ok: false, blocked: true, reason: "BOSS 要求登录或安全验证，需要人工处理", url };
    }
    const isJobList = /zhipin\.com\/web\/geek\/jobs/.test(url);
    const isJobDetail = /zhipin\.com\/job_detail\//.test(url);
    if (!isJobList && !isJobDetail) {
      return { ok: false, blocked: false, reason: "当前页面不是 BOSS 求职者职位列表页或岗位详情页", url };
    }
    const login = Array.from(document.querySelectorAll("a, button")).some((el) => visible(el) && /^登录\s*\/\s*注册$/.test(flatText(el)));
    if (login) return { ok: false, blocked: true, reason: "BOSS 还没有登录，请先登录", url };
    // 岗位正常显示时只看弹窗，否则职位描述里写了「验证码」也会被当成安全验证
    const scope = hasJob ? dialogText : flatText(document.body).slice(0, 5000);
    const blockedText = BLOCK_TEXTS.find((text) => scope.includes(text));
    if (blockedText) return { ok: false, blocked: true, reason: `页面出现「${blockedText}」，需要人工处理`, url };
    return { ok: true, blocked: false, reason: "", url, pageKind: isJobDetail ? "detail" : "list" };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    try {
      if (message.type === "EXTRACT_STATE") {
        const jobs = collectJobCards();
        const detail = extractDetail();
        const dialogTexts = visibleDialogTexts();
        sendResponse({
          ok: true,
          status: pageStatus(jobs.length > 0 || detail.present, dialogTexts.join(" ")),
          jobs,
          detail,
          dialogTexts,
          viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio }
        });
        return true;
      }
      if (message.type === "SCROLL_JOB_LIST") {
        sendResponse(scrollJobList(message.direction, message.amount));
        return true;
      }
    } catch (error) {
      sendResponse({ ok: false, error: String(error && error.message || error) });
      return true;
    }
    return false;
  });
})();
