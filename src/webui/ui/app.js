const CSRF_TOKEN =
  document.querySelector('meta[name="botagy-csrf"]')?.getAttribute("content") || "";

const state = {
  activeTab: "overview",
  liveEvents: [],
  chats: [],
  selectedScope: "",
  chatScopeFilter: "all",
  chatSelfOnly: false,
  chatHasMore: false,
  chatOldestId: 0,
  chatMessages: [],
  chatMsgSig: "",
  configSeed: null,
  configDraft: null,
  rawTomlSeed: "",
  groupNames: {},
  availableModels: [],
  codexModels: [],
  codexModelError: "",
  runningBackend: "agy",
  runningCodexBin: null,
  configMode: "visual",
  memCategory: "all",
  memSelectedPath: "",
  stickerPage: 1,
  stickerTotalPages: 1,
  selectedSticker: null,
  instanceId: "",
  canRestart: false,
  inFlightWork: null,
  restartBusy: false,
};

function toast(msg, isError = false) {
  const box = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast${isError ? " err" : ""}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function api(path, opts = {}) {
  const headers = {
    "X-BotAgy-Token": CSRF_TOKEN,
    ...(opts.body ? { "Content-Type": "application/json" } : {}),
    ...(opts.headers || {}),
  };
  const resp = await fetch(path, { ...opts, headers });
  if (resp.status === 403) {
    window.location.reload();
    throw new Error("控制台令牌已更新，正在自动刷新页面...");
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function fmtTime(ms) {
  if (!ms) return "--";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function fmtUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function setPill(id, label, ok) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = label;
  el.className = `status-pill ${ok ? "ok" : "bad"}`;
}

// ---------------------------------------------------------------------------
// Navigation & Theme
// ---------------------------------------------------------------------------
if (localStorage.getItem("botagy_theme") === "light") {
  document.body.classList.add("light-theme");
}
document.getElementById("btnToggleTheme").addEventListener("click", () => {
  document.body.classList.toggle("light-theme");
  localStorage.setItem(
    "botagy_theme",
    document.body.classList.contains("light-theme") ? "light" : "dark",
  );
});

document.querySelectorAll("#mainNav .nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    switchTab(tab);
  });
});

function switchTab(tab) {
  state.activeTab = tab;
  if (tab === "reviews" || location.hash === "#reviews") {
    history.replaceState(null, "", location.pathname + location.search + (tab === "reviews" ? "#reviews" : ""));
  }
  document.querySelectorAll("#mainNav .nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tab}`);
  });
  refreshCurrentTab();
}

document.getElementById("btnGlobalRefresh").addEventListener("click", () => {
  if (!document.getElementById("sseDot").classList.contains("online")) {
    window.location.reload();
    return;
  }
  refreshCurrentTab(true);
});

async function refreshCurrentTab(manual = false) {
  try {
    if (state.activeTab === "reviews") {
      await Promise.all([loadOverview(), loadReviews()]);
      return;
    }
    await loadOverview();
    if (state.activeTab === "chats") await loadChats(manual);
    if (state.activeTab === "config") await loadConfig(manual);
    if (state.activeTab === "persona") await loadPersona();
    if (state.activeTab === "memory") await loadMemoryList();
    if (state.activeTab === "stickers") await loadStickers();
    if (state.activeTab === "drawings") await loadDrawings();
    if (state.activeTab === "ops") await loadOps();
    if (manual) toast("已刷新最新状态");
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// SSE Live Activity & Reasoning Stream
// ---------------------------------------------------------------------------
function connectSse() {
  const es = new EventSource(`/api/webui/events?csrf=${encodeURIComponent(CSRF_TOKEN)}`);
  const dot = document.getElementById("sseDot");
  const txt = document.getElementById("sseStatusText");

  es.onopen = () => {
    dot.classList.add("online");
    txt.textContent = "实时事件流在线";
  };

  es.addEventListener("history", (e) => {
    try {
      state.liveEvents = JSON.parse(e.data) || [];
      renderLiveFeed();
    } catch {}
  });

  es.onmessage = (e) => {
    try {
      const evt = JSON.parse(e.data);
      state.liveEvents.push(evt);
      if (state.liveEvents.length > 300) state.liveEvents.shift();
      renderLiveFeed();
      if (state.activeTab === "chats") {
        if (evt.kind === "inbound" || evt.kind === "outbound" || evt.kind === "turn_done" || evt.kind === "system") {
          scheduleQuietChatSidebarRefresh();
        }
        if (evt.scopeKey && evt.scopeKey === state.selectedScope) {
          void loadScopeMessages(state.selectedScope, { preserveScrollIfUp: true });
        }
      }
    } catch {}
  };

  es.onerror = () => {
    dot.classList.remove("online");
    txt.textContent = "实时流重连中...";
  };
}

function formatTurnRecord(detail) {
  const label = detail.backend === "codex" ? "动作记录" : detail.backend === "agy" ? "💭 内心思考" : "轮次记录";
  return `${label} · ${detail.monologueText}`;
}

function renderLiveFeed() {
  const box = document.getElementById("overviewLiveFeed");
  const filter = document.getElementById("selLiveFilter").value;
  const list = state.liveEvents
    .filter((e) => filter === "all" || e.kind === filter)
    .slice(-80)
    .reverse();

  if (list.length === 0) {
    box.innerHTML = `<div class="text-muted text-sm">暂无实时事件，收到新消息后会显示 4B 门控打分和对话轮次。</div>`;
    return;
  }

  box.innerHTML = "";
  for (const evt of list) {
    const row = document.createElement("div");
    row.className = `feed-item kind-${evt.kind}`;
    const timeStr = new Date(evt.tsMs).toLocaleTimeString("zh-CN", { hour12: false });
    const head = document.createElement("div");
    head.textContent = `[${timeStr}] ${evt.scopeKey ? `(${evt.scopeKey}) ` : ""}${evt.summary}`;
    row.appendChild(head);

    if (evt.detail && evt.detail.monologueText) {
      const mono = document.createElement("div");
      mono.className = "feed-monologue";
      mono.textContent = formatTurnRecord(evt.detail);
      row.appendChild(mono);
    }
    box.appendChild(row);
  }
}

document.getElementById("selLiveFilter").addEventListener("change", renderLiveFeed);
document.getElementById("btnClearLive").addEventListener("click", () => {
  state.liveEvents = [];
  renderLiveFeed();
});

// ---------------------------------------------------------------------------
// TAB 1: Overview & Global Switches
// ---------------------------------------------------------------------------
function backendName(backend) {
  return backend === "codex" ? "Codex" : "Antigravity";
}

function remainingPercent(fraction) {
  return Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
    ? `${(fraction * 100).toFixed(1)}%`
    : null;
}

function renderModelStatus(d) {
  const isCodex = d.backend === "codex";
  const status = d.codexStatus;
  const loggedIn = status?.login === "chatgpt";
  const checking = status?.login === "checking";
  document.getElementById("topActiveModel").textContent =
    `${backendName(d.backend)} · ${d.activeChatModel || "默认模型"}`;
  const availability = document.getElementById("topCodexAvailability");
  const canRun = loggedIn && status?.available === true;
  availability.className = !isCodex ? "tag hidden" : canRun ? "tag tag-ok" : "tag tag-warn";
  availability.textContent = canRun ? "推理可用" : status?.available === false ? "推理暂停" : "推理状态待确认";
  availability.title = status?.message || "";
  const pending = document.getElementById("topRestartNotice");
  pending.classList.toggle("hidden", !d.restartRequired);
  pending.textContent = d.configuredBackend !== d.backend
    ? `重启守护进程后切换到 ${backendName(d.configuredBackend)}`
    : "Codex 启动命令已变更，重启守护进程后生效";

  const accountTitle = document.getElementById("ovAccountTitle");
  const accountValue = document.getElementById("ovAccountValue");
  const accountDetail = document.getElementById("ovAccountDetail");
  const q = d.quota;
  let windows;
  if (isCodex) {
    accountTitle.textContent = "ChatGPT 登录状态";
    accountValue.textContent = loggedIn ? "已登录" : checking ? "检查中" : "不可用";
    accountDetail.textContent = [
      loggedIn && status.plan ? `方案 · ${status.plan}` : "",
      status?.message || (!status ? "未获取到登录状态" : ""),
    ].filter(Boolean).join(" · ");
    windows = loggedIn && status.windows?.length
      ? status.windows
      : [{ label: "订阅额度", hint: checking ? "正在查询额度…" : "暂未获取到额度信息" }];
  } else {
    accountTitle.textContent = "3P Claude 周配额";
    accountValue.textContent = remainingPercent(q?.claudeWeekly) ?? "--";
    accountDetail.textContent = "已硬锁隔离";
    windows = [
      { label: "5 小时", remainingFraction: q?.gemini5h, resetAtMs: Date.parse(q?.gemini5hResetTime), hint: "5 小时滚动窗口" },
      { label: "周配额", remainingFraction: q?.geminiWeekly, resetAtMs: Date.parse(q?.geminiWeeklyResetTime), hint: "周滚动窗口" },
    ];
  }

  const template = document.getElementById("quotaWindowTemplate");
  const cards = windows.map((windowInfo, index) => {
    const card = template.content.firstElementChild.cloneNode(true);
    card.querySelector(".card-title").textContent =
      `${isCodex ? "Codex" : "Gemini 4"} · ${windowInfo.label}剩余`;
    if (index === 0 && !isCodex && q?.mode) {
      const tag = card.querySelector(".tag");
      tag.classList.remove("hidden");
      tag.textContent = q.mode;
    }
    const pct = remainingPercent(windowInfo.remainingFraction);
    card.querySelector(".big-num").textContent = pct ?? "--";
    card.querySelector(".progress-bar").classList.toggle("hidden", !pct);
    card.querySelector(".progress-fill").style.width = pct || "0%";
    card.querySelector(".card-foot").textContent = windowInfo.resetAtMs > 0
      ? `重置时间 ${fmtTime(windowInfo.resetAtMs)}`
      : windowInfo.hint || "未提供重置时间";
    return card;
  });
  document.getElementById("ovQuotaWindows").replaceChildren(...cards);
}

async function loadOverview() {
  const d = await api("/api/webui/overview");
  document.getElementById("sidebarBotName").textContent = `${d.bot.primary_name} WebUI`;
  renderModelStatus(d);

  const gs = d.attention?.gateStats;
  const hotCnt = d.attention?.hotGroups?.length || 0;
  const gateExtra = gs && gs.evaluated > 0
    ? ` (放行${gs.woke}/延后${gs.deferred}/拦${gs.suppressed}${hotCnt > 0 ? ` · 🔥热群${hotCnt}` : ""})`
    : hotCnt > 0
      ? ` (🔥热群${hotCnt})`
      : "";
  setPill("pillSnowluma", `SnowLuma WS: ${d.services.snowlumaWs ? "在线" : "断开"}`, d.services.snowlumaWs);
  setPill("pillGate4b", `4B 三态门控: ${d.services.gate4b ? "在线" : "离线"}${gateExtra}`, d.services.gate4b);
  if (d.services.grokMode === "local_cli") {
    setPill("pillGrok", `Grok 早报: 本机 CLI (${d.services.grokBriefTime || "08:00"})`, true);
  } else if (d.services.grokMode === "disabled") {
    setPill("pillGrok", "Grok 早报: 未启用", true);
  } else {
    setPill("pillGrok", `Grok 桥接: ${d.services.grokBridge ? "在线" : "离线"}`, d.services.grokBridge);
  }

  const qw = d.services.quotaWatch || {
    enabled: Boolean(d.quotaResetWatchEnabled),
    intervalMin: d.quotaResetWatchIntervalMin || 20,
    broadcastGroups: [],
  };
  if (document.getElementById("pillQuotaWatch")) {
    const grpCount = Array.isArray(qw.broadcastGroups) ? qw.broadcastGroups.length : 0;
    const targetDesc = grpCount > 0 ? `${grpCount}群` : qw.dmOwner !== false ? "仅私聊" : "未选目标";
    const schedLabel =
      qw.peakEnabled !== false
        ? `${qw.peakIntervalMin || 3}m/${qw.offPeakIntervalMin || 10}m${qw.inPeakWindow ? "·高峰" : ""}`
        : `每${qw.intervalMin || 10}m`;
    setPill(
      "pillQuotaWatch",
      qw.enabled ? `重置盯梢: ${schedLabel} (${targetDesc})` : "重置盯梢: 已关闭",
      Boolean(qw.enabled),
    );
  }

  const chk = document.getElementById("chkGlobalOutbound");
  chk.checked = Boolean(d.outboundEnabled);
  document.getElementById("lblGlobalOutbound").textContent = d.outboundEnabled
    ? "全局发言已开启"
    : "全局静默旁听中";

  const tasks = d.queue?.tasks;
  document.getElementById("ovUptimeInfo").textContent =
    `已运行 ${fmtUptime(d.uptimeSec)} | 配置 v${d.configVersion}` +
    (tasks ? ` | 分身 排队 ${tasks.pending} · 执行 ${tasks.running} · 回送 ${tasks.delivering}` : "");

  state.instanceId = d.instanceId || "";
  state.canRestart = Boolean(d.canRestart);
  state.inFlightWork = d.inFlightWork || null;
  const restartBtn = document.getElementById("btnOpenRestartModal");
  if (restartBtn) {
    restartBtn.classList.toggle("hidden", !state.canRestart);
  }

  const memTotal = Object.values(d.stats.memoryCounts || {}).reduce((a, b) => a + b, 0);
  document.getElementById("stMsgs").textContent = `${d.stats.msgs24h} / ${d.stats.totalMsgs}`;
  document.getElementById("stSelfSent").textContent = String(d.stats.selfSent24h);
  document.getElementById("stSessionsMem").textContent = `${d.stats.activeSessions} / ${memTotal}`;
  document.getElementById("stStickers").textContent =
    `${d.stats.stickerTotal} (${d.stats.stickerSafe} / ${d.stats.stickerNsfw})`;
}

document.getElementById("btnPollQuota").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "正在刷新…";
  try {
    const d = await api("/api/webui/actions/poll-quota", { method: "POST" });
    if (d.backend) renderModelStatus(d);
    else await loadOverview(); // 正在运行的旧版守护进程仅返回 quota。
    const available = d.backend === "codex"
      ? d.codexStatus?.login === "chatgpt" && d.codexStatus.windows.some(w => remainingPercent(w.remainingFraction))
      : Boolean(d.quota);
    toast(available ? "已刷新额度" : "暂未获取到额度信息", !available);
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "刷新额度";
  }
});

document.getElementById("chkGlobalOutbound").addEventListener("change", async (e) => {
  const enabled = e.target.checked;
  try {
    await api("/api/webui/actions/toggle-outbound", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    });
    await loadOverview();
    toast(enabled ? "已开启全局发言" : "已切换为全局静默旁听模式");
  } catch (err) {
    e.target.checked = !enabled;
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// TAB 2: Chats, Context & Reasoning (QQ-Style Rich Media View)
// ---------------------------------------------------------------------------
let chatSidebarRefreshTimer = null;

function withCsrfUrl(rawUrl) {
  if (!rawUrl || !rawUrl.startsWith("/api/webui/")) return rawUrl;
  const sep = rawUrl.includes("?") ? "&" : "?";
  return `${rawUrl}${sep}csrf=${encodeURIComponent(CSRF_TOKEN)}`;
}

function openImageLightbox(src, caption = "") {
  const modal = document.getElementById("imgLightboxModal");
  const img = document.getElementById("imgLightboxTarget");
  const cap = document.getElementById("imgLightboxCaption");
  if (!modal || !img) return;
  img.src = src;
  if (cap) cap.textContent = caption || "";
  modal.classList.remove("hidden");
}

function closeImageLightbox() {
  const modal = document.getElementById("imgLightboxModal");
  const img = document.getElementById("imgLightboxTarget");
  if (!modal) return;
  modal.classList.add("hidden");
  if (img) img.src = "";
}

document.getElementById("btnCloseLightbox")?.addEventListener("click", closeImageLightbox);
document.getElementById("imgLightboxModal")?.addEventListener("click", (e) => {
  if (e.target.id === "imgLightboxModal") closeImageLightbox();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeImageLightbox();
});

function createAvatarBadge(kind, idStr, fallbackLabel) {
  const wrap = document.createElement("span");
  wrap.className = kind === "scope" ? "scope-avatar" : "msg-avatar";
  const initial = [...String(fallbackLabel || idStr || "?")][0] || "?";
  const digits = String(idStr || "").trim();
  const isNumericId = /^\d{4,20}$/.test(digits);
  if (!isNumericId) {
    wrap.textContent = initial;
    return wrap;
  }
  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = "";
  img.style.width = "100%";
  img.style.height = "100%";
  img.style.objectFit = "cover";
  img.src =
    kind === "scope" && fallbackLabel?.startsWith("GROUP:")
      ? `https://p.qlogo.cn/gh/${digits}/${digits}/100`
      : `https://q1.qlogo.cn/g?b=qq&nk=${digits}&s=100`;
  img.addEventListener("error", () => {
    img.remove();
    wrap.textContent = initial.replace(/^G$/, "群");
  });
  wrap.appendChild(img);
  return wrap;
}

function scheduleQuietChatSidebarRefresh() {
  if (chatSidebarRefreshTimer) return;
  chatSidebarRefreshTimer = setTimeout(async () => {
    chatSidebarRefreshTimer = null;
    if (state.activeTab !== "chats") return;
    try {
      const d = await api("/api/webui/chats");
      state.chats = d.chats || [];
      renderChatScopeList();
    } catch {}
  }, 900);
}

async function loadChats(forceRefresh = false) {
  const d = await api(forceRefresh ? "/api/webui/chats?refresh=1" : "/api/webui/chats");
  state.chats = d.chats || [];
  renderChatScopeList();
  if (!state.selectedScope && state.chats.length > 0) {
    await selectChatScope(state.chats[0].scopeKey);
  } else if (state.selectedScope) {
    await loadScopeMessages(state.selectedScope, { forceRender: forceRefresh });
  }
}

function renderChatScopeList() {
  const q = document.getElementById("inpChatSearch").value.trim().toLowerCase();
  const box = document.getElementById("chatScopeList");
  box.replaceChildren();
  const policyLabels = {
    active: "活跃",
    at_only: "仅@",
    silent: "静默",
    blocked: "屏蔽",
    private: "私聊",
  };

  for (const c of state.chats) {
    if (state.chatScopeFilter === "group" && !c.isGroup) continue;
    if (state.chatScopeFilter === "private" && c.isGroup) continue;
    if (q && !c.title.toLowerCase().includes(q) && !c.scopeKey.toLowerCase().includes(q)) continue;

    const card = document.createElement("div");
    card.className = `scope-card${c.scopeKey === state.selectedScope ? " active" : ""}`;

    const row = document.createElement("div");
    row.className = "scope-card-row";
    const avatar = createAvatarBadge(
      "scope",
      c.targetId,
      c.isGroup ? `GROUP:${c.title}` : c.title.replace(/^私聊\s*/, ""),
    );

    const main = document.createElement("div");
    main.className = "scope-card-main";

    const titleRow = document.createElement("div");
    titleRow.className = "scope-card-title";
    const spanT = document.createElement("span");
    spanT.textContent = c.title;
    spanT.style.overflow = "hidden";
    spanT.style.textOverflow = "ellipsis";
    spanT.style.whiteSpace = "nowrap";

    const tag = document.createElement("span");
    tag.className = "tag";
    tag.style.flexShrink = "0";
    const hotBadge = c.hotStatus?.isHot
      ? ` · 🔥${c.hotStatus.remainingSec}s`
      : c.hotStatus?.coldCooldownRemainingSec > 0
        ? ` · 冷${c.hotStatus.coldCooldownRemainingSec}s`
        : "";
    tag.textContent = c.isGroup
      ? `${policyLabels[c.groupPolicy] || c.groupPolicy}${c.groupPolicy === "active" ? ` ${c.threshold}` : ""}${hotBadge}`
      : "私聊";
    titleRow.append(spanT, tag);

    const sub = document.createElement("div");
    sub.className = "scope-card-sub";
    const botLabel = state.overview?.bot?.primary_name || state.overview?.bot || "机器人";
    const selfNote = c.selfMsgCount ? ` · ${botLabel}${c.selfMsgCount}条` : "";
    const ctxTok = c.session?.last_context_tokens
      ? ` · ${(c.session.last_context_tokens / 1000).toFixed(1)}k`
      : "";
    sub.textContent = `[${c.msgCount}条${selfNote}${ctxTok}] ${c.lastPreview}`;

    main.append(titleRow, sub);
    row.append(avatar, main);
    card.appendChild(row);
    card.addEventListener("click", () => selectChatScope(c.scopeKey));
    box.appendChild(card);
  }
}

document.getElementById("inpChatSearch").addEventListener("input", renderChatScopeList);

document.querySelectorAll("#chatScopeFilterTabs [data-scope-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.chatScopeFilter = btn.dataset.scopeFilter || "all";
    document.querySelectorAll("#chatScopeFilterTabs [data-scope-filter]").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    renderChatScopeList();
  });
});

document.getElementById("chkChatSelfOnly")?.addEventListener("change", (e) => {
  state.chatSelfOnly = Boolean(e.target.checked);
  state.chatMsgSig = "";
  if (state.selectedScope) {
    void loadScopeMessages(state.selectedScope, { forceRender: true });
  }
});

let chatSearchDebounceTimer = null;
document.getElementById("inpChatMsgSearch")?.addEventListener("input", (e) => {
  const val = String(e.target.value || "").trim();
  document.getElementById("btnClearChatMsgSearch")?.classList.toggle("hidden", !val);
  if (chatSearchDebounceTimer) clearTimeout(chatSearchDebounceTimer);
  chatSearchDebounceTimer = setTimeout(() => {
    state.chatMsgQuery = val;
    state.chatMessages = [];
    state.chatMsgSig = "";
    state.chatHasMore = false;
    state.chatOldestId = 0;
    if (state.selectedScope) {
      void loadScopeMessages(state.selectedScope, { forceRender: true });
    }
  }, 240);
});

document.getElementById("btnClearChatMsgSearch")?.addEventListener("click", () => {
  const inp = document.getElementById("inpChatMsgSearch");
  if (inp) inp.value = "";
  document.getElementById("btnClearChatMsgSearch")?.classList.add("hidden");
  state.chatMsgQuery = "";
  state.chatMessages = [];
  state.chatMsgSig = "";
  state.chatHasMore = false;
  state.chatOldestId = 0;
  if (state.selectedScope) {
    void loadScopeMessages(state.selectedScope, { forceRender: true });
  }
});

async function selectChatScope(scopeKey) {
  const changed = state.selectedScope !== scopeKey;
  state.selectedScope = scopeKey;
  if (changed) {
    state.chatMessages = [];
    state.chatMsgSig = "";
    state.chatHasMore = false;
    state.chatOldestId = 0;
    state.chatMsgQuery = "";
    const inp = document.getElementById("inpChatMsgSearch");
    if (inp) inp.value = "";
    document.getElementById("btnClearChatMsgSearch")?.classList.add("hidden");
  }
  renderChatScopeList();
  await loadScopeMessages(scopeKey, { forceRender: true });
}

function computeMessagesSig(scopeKey, messages, hasMore, selfOnly, query = "") {
  const tail = (messages || [])
    .map(
      (m) =>
        `${m.id}:${m.is_recalled}:${m.webui_preserved_recall ? 1 : 0}:${(m.rendered_text || "").length}`,
    )
    .join(",");
  return `${scopeKey}|${selfOnly ? 1 : 0}|${query}|${hasMore ? 1 : 0}|${tail}`;
}

function jumpToQuotedMessage(msgId) {
  if (!msgId) return;
  const box = document.getElementById("chatMessagesBox");
  if (!box) return;
  const target = [...box.querySelectorAll("[data-platform-msg-id]")].find(
    (el) => el.dataset.platformMsgId === String(msgId),
  );
  if (!target) {
    toast(`被引用的早期消息 (ID: ${msgId}) 不在当前加载页，可点击顶部“加载更早消息”查看`);
    return;
  }
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("msg-highlight");
  setTimeout(() => target.classList.remove("msg-highlight"), 1600);
}

function buildRichMessageItem(scopeKey, m) {
  const isSelf = Number(m.is_self) === 1;
  const isRecalled = Number(m.is_recalled) !== 0;
  const isPreservedRecall = isRecalled && Boolean(m.webui_preserved_recall);
  const ui = m.ui || { cleanText: m.rendered_text || "", media: [] };

  const item = document.createElement("div");
  item.className = `msg-item${isSelf ? " self" : ""}${isRecalled ? " recalled" : ""}${isPreservedRecall ? " preserved-recall" : ""}`;
  if (m.platform_msg_id) {
    item.dataset.platformMsgId = String(m.platform_msg_id);
  }

  const avatar = createAvatarBadge("msg", m.sender_id, m.sender_name || m.sender_id);

  const row = document.createElement("div");
  row.className = `msg-row${isSelf ? " self" : ""}${isRecalled ? " recalled" : ""}${isPreservedRecall ? " preserved-recall" : ""}`;

  const meta = document.createElement("div");
  meta.className = "msg-meta";
  const dObj = new Date(m.ts_ms);
  const now = new Date();
  const sameDay =
    dObj.getFullYear() === now.getFullYear() &&
    dObj.getMonth() === now.getMonth() &&
    dObj.getDate() === now.getDate();
  const tStr = sameDay
    ? dObj.toLocaleTimeString("zh-CN", { hour12: false })
    : dObj.toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });

  const nameSpan = document.createElement("span");
  nameSpan.textContent = `${m.sender_name} (${m.sender_id}) · ${tStr}`;
  if (m.platform_msg_id) {
    nameSpan.title = `msg_id=${m.platform_msg_id}`;
  }
  meta.appendChild(nameSpan);

  if (isRecalled) {
    const recallBadge = document.createElement("span");
    recallBadge.className = "tag tag-warn";
    recallBadge.textContent = isPreservedRecall ? "已撤回 · 后台留档" : "已撤回";
    recallBadge.title = isPreservedRecall
      ? "原消息已在 QQ 撤回；原文与图片仅本机 WebUI 可见，AI 模型与记忆已物理屏蔽"
      : "原消息已撤回";
    meta.appendChild(recallBadge);
  }

  if (isSelf) {
    const selfBadge = document.createElement("span");
    selfBadge.className = "tag tag-ok";
    selfBadge.textContent = state.overview?.bot?.primary_name || state.overview?.bot || "自身";
    meta.appendChild(selfBadge);
  } else if (Number(m.is_bot) === 1) {
    const botBadge = document.createElement("span");
    botBadge.className = "tag";
    botBadge.textContent = "Bot";
    meta.appendChild(botBadge);
  }

  if (!isSelf && (!isRecalled || isPreservedRecall) && m.platform_msg_id) {
    const review = document.createElement("button");
    review.type = "button";
    review.className = "pill ml-8";
    review.textContent = "复盘";
    review.addEventListener("click", () => openMessageReview(scopeKey, m.platform_msg_id));
    meta.appendChild(review);
  }

  const mediaList = Array.isArray(ui.media) ? ui.media : [];
  const isStickerOnly =
    !ui.cleanText &&
    !ui.quote &&
    !ui.musicCard &&
    !ui.shareCard &&
    mediaList.length === 1 &&
    mediaList[0].kind === "sticker";

  const bub = document.createElement("div");
  bub.className = `msg-bubble${isStickerOnly ? " sticker-only" : ""}`;

  // 1. 引用回复块
  if (ui.quote) {
    const qBox = document.createElement("div");
    qBox.className = "msg-quote";
    qBox.title = `点击定位被引用消息 (msg_id=${ui.quote.msgId})`;
    const qSender = document.createElement("span");
    qSender.className = "msg-quote-sender";
    qSender.textContent = `@${ui.quote.senderName}:`;
    const qSnip = document.createElement("span");
    qSnip.textContent = ui.quote.snippet || `(消息 ID ${ui.quote.msgId})`;
    qBox.append(qSender, qSnip);
    qBox.addEventListener("click", () => jumpToQuotedMessage(ui.quote.msgId));
    bub.appendChild(qBox);
  }

  // 2. 正文文本
  if (ui.cleanText) {
    const txt = document.createElement("div");
    txt.textContent = ui.cleanText;
    bub.appendChild(txt);
  }

  // 3. 图片 / 表情包 / AI绘画 / 脚本图表 / 语音 / 视频
  if (mediaList.length > 0) {
    const mWrap = document.createElement("div");
    mWrap.className = "msg-media-list";
    for (const med of mediaList) {
      const authedUrl = withCsrfUrl(med.url);
      if (med.kind === "voice") {
        const audio = document.createElement("audio");
        audio.className = "msg-audio";
        audio.controls = true;
        audio.preload = "none";
        audio.src = authedUrl;
        mWrap.appendChild(audio);
        continue;
      }
      if (med.kind === "video") {
        const video = document.createElement("video");
        video.className = "msg-video";
        video.controls = true;
        video.preload = "none";
        video.src = authedUrl;
        mWrap.appendChild(video);
        continue;
      }

      const cell = document.createElement("div");
      cell.className = "msg-img-wrap";
      const img = document.createElement("img");
      img.loading = "lazy";
      img.className = med.kind === "sticker" ? "msg-sticker-img" : "msg-img-thumb";
      const captionStr = [
        med.label,
        med.provider ? `(${med.provider})` : "",
        med.tags,
        med.prompt,
      ]
        .filter(Boolean)
        .join(" ");
      img.alt = captionStr || med.id;
      if (captionStr) img.title = captionStr;
      img.src = authedUrl;
      img.addEventListener("click", () => openImageLightbox(authedUrl, captionStr));
      img.addEventListener("error", () => {
        const fb = document.createElement("div");
        fb.className = "msg-media-fallback";
        fb.textContent =
          med.kind === "sticker"
            ? `[表情包${med.tags ? `: ${med.tags}` : ""}]`
            : `[图片未缓存或已过期 (${med.id})]`;
        img.replaceWith(fb);
      });
      cell.appendChild(img);

      if (med.kind === "drawing" && med.label) {
        const badge = document.createElement("span");
        badge.className = "msg-media-badge";
        badge.textContent = `${med.label}${med.provider ? ` · ${med.provider}` : ""}`;
        cell.appendChild(badge);
      }
      mWrap.appendChild(cell);
    }
    bub.appendChild(mWrap);
  }

  // 4. QQ 音乐卡片
  if (ui.musicCard) {
    const mc = ui.musicCard;
    const card = document.createElement("div");
    card.className = "msg-music-card";

    if (mc.image && /^https?:\/\//i.test(mc.image)) {
      const cover = document.createElement("img");
      cover.className = "msg-music-cover";
      cover.loading = "lazy";
      cover.src = mc.image;
      cover.alt = mc.title;
      cover.addEventListener("error", () => {
        const icon = document.createElement("div");
        icon.className = "msg-music-cover";
        icon.textContent = "🎵";
        cover.replaceWith(icon);
      });
      card.appendChild(cover);
    } else {
      const icon = document.createElement("div");
      icon.className = "msg-music-cover";
      icon.textContent = "🎵";
      card.appendChild(icon);
    }

    const infoBox = document.createElement("div");
    infoBox.className = "msg-music-info";
    const titleEl = document.createElement("div");
    titleEl.className = "msg-music-title";
    titleEl.textContent = `《${mc.title}》`;
    const subEl = document.createElement("div");
    subEl.className = "msg-music-sub";
    subEl.textContent = mc.content || "QQ音乐分享卡片";

    const actions = document.createElement("div");
    actions.className = "msg-music-actions";
    if (mc.url && /^https?:\/\//i.test(mc.url)) {
      const lnk = document.createElement("a");
      lnk.className = "msg-card-link";
      lnk.href = mc.url;
      lnk.target = "_blank";
      lnk.rel = "noopener noreferrer";
      lnk.textContent = "打开 QQ 音乐 ↗";
      actions.appendChild(lnk);
    }
    infoBox.append(titleEl, subEl, actions);
    card.appendChild(infoBox);
    bub.appendChild(card);
  }

  // 5. 分享卡片 / 小程序卡片
  if (ui.shareCard) {
    const sc = ui.shareCard;
    const card = document.createElement("div");
    card.className = "msg-share-card";
    const icon = document.createElement("div");
    icon.className = "msg-music-cover";
    icon.textContent = "🔗";
    const infoBox = document.createElement("div");
    infoBox.className = "msg-music-info";
    const titleEl = document.createElement("div");
    titleEl.className = "msg-music-title";
    titleEl.style.whiteSpace = "normal";
    titleEl.textContent = sc.title || "分享卡片";
    infoBox.appendChild(titleEl);
    if (sc.url && /^https?:\/\//i.test(sc.url)) {
      const actions = document.createElement("div");
      actions.className = "msg-music-actions";
      const lnk = document.createElement("a");
      lnk.className = "msg-card-link";
      lnk.href = sc.url;
      lnk.target = "_blank";
      lnk.rel = "noopener noreferrer";
      lnk.textContent = "打开原始链接 ↗";
      actions.appendChild(lnk);
      infoBox.appendChild(actions);
    }
    card.append(icon, infoBox);
    bub.appendChild(card);
  }

  // 保底：若没有任何富媒体也没有 cleanText，显示原始文本
  if (!bub.hasChildNodes()) {
    bub.textContent = m.rendered_text || "[空消息]";
  }

  row.append(meta, bub);
  item.append(avatar, row);
  return item;
}

function renderChatMessagesDom(scopeKey, messages, hasMore, scrollMode = "bottom") {
  const msgBox = document.getElementById("chatMessagesBox");
  const prevScrollHeight = msgBox.scrollHeight;
  const prevScrollTop = msgBox.scrollTop;
  const wasNearBottom = prevScrollHeight - (prevScrollTop + msgBox.clientHeight) < 90;

  msgBox.replaceChildren();
  if (!messages || messages.length === 0) {
    if (hasMore && state.chatMsgQuery) {
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "btn btn-ghost btn-xs chat-load-more";
      moreBtn.textContent = "↑ 当前窗口未命中，继续向更早历史搜索";
      moreBtn.addEventListener("click", () => void loadOlderScopeMessages(scopeKey, moreBtn));
      msgBox.appendChild(moreBtn);
    }
    const empty = document.createElement("div");
    empty.className = "text-muted text-sm";
    empty.textContent = state.chatMsgQuery
      ? hasMore
        ? `最近扫描窗口内暂未找到包含「${state.chatMsgQuery}」的消息，可点击上方按钮继续向更早历史搜索`
        : `该会话全部历史中未找到包含「${state.chatMsgQuery}」的消息`
      : state.chatSelfOnly
        ? "该会话暂无机器人发言记录（可取消右上角“仅看自身发言”查看全部对话）"
        : "该会话暂无本地归档消息";
    msgBox.appendChild(empty);
    return;
  }

  if (hasMore) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "btn btn-ghost btn-xs chat-load-more";
    moreBtn.textContent = state.chatMsgQuery
      ? "↑ 继续向更早历史搜索匹配记录"
      : "↑ 加载更早聊天记录";
    moreBtn.addEventListener("click", () => void loadOlderScopeMessages(scopeKey, moreBtn));
    msgBox.appendChild(moreBtn);
  }

  for (const m of messages) {
    msgBox.appendChild(buildRichMessageItem(scopeKey, m));
  }

  if (scrollMode === "prepend") {
    msgBox.scrollTop = msgBox.scrollHeight - prevScrollHeight + prevScrollTop;
  } else if (scrollMode === "bottom" || wasNearBottom) {
    msgBox.scrollTop = msgBox.scrollHeight;
  } else {
    msgBox.scrollTop = prevScrollTop;
  }
}

async function loadOlderScopeMessages(scopeKey, btnEl) {
  if (!state.chatOldestId || state.selectedScope !== scopeKey) return;
  const activeQuery = state.chatMsgQuery || "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = activeQuery ? "正在向更早历史搜索…" : "正在加载更早记录…";
  }
  try {
    const params = new URLSearchParams({
      scope: scopeKey,
      limit: "100",
      beforeId: String(state.chatOldestId),
      ...(state.chatSelfOnly ? { selfOnly: "1" } : {}),
      ...(activeQuery ? { q: activeQuery } : {}),
    });
    const d = await api(`/api/webui/chats/messages?${params}`);
    if (state.selectedScope !== scopeKey || (state.chatMsgQuery || "") !== activeQuery) return;
    const older = d.messages || [];
    const existingIds = new Set(state.chatMessages.map((x) => x.id));
    const prepended = older.filter((x) => !existingIds.has(x.id));
    state.chatMessages = [...prepended, ...state.chatMessages];
    state.chatHasMore = Boolean(d.hasMore);
    state.chatOldestId = activeQuery
      ? Number(d.oldestId || 0)
      : state.chatMessages.length > 0
        ? Number(state.chatMessages[0].id || 0)
        : 0;
    state.chatMsgSig = computeMessagesSig(
      scopeKey,
      state.chatMessages,
      state.chatHasMore,
      state.chatSelfOnly,
      activeQuery,
    );
    renderChatMessagesDom(scopeKey, state.chatMessages, state.chatHasMore, "prepend");
  } catch (err) {
    toast(err.message, true);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = activeQuery ? "↑ 继续向更早历史搜索匹配记录" : "↑ 加载更早聊天记录";
    }
  }
}

async function loadScopeMessages(scopeKey, opts = {}) {
  const activeQuery = state.chatMsgQuery || "";
  if (activeQuery && !opts.forceRender && state.chatMessages.length > 0) {
    return;
  }
  const info = state.chats.find((x) => x.scopeKey === scopeKey);
  const params = new URLSearchParams({
    scope: scopeKey,
    limit: "120",
    ...(state.chatSelfOnly ? { selfOnly: "1" } : {}),
    ...(activeQuery ? { q: activeQuery } : {}),
  });
  const d = await api(`/api/webui/chats/messages?${params}`);
  if (state.selectedScope !== scopeKey || (state.chatMsgQuery || "") !== activeQuery) return;

  document.getElementById("chatActiveTitle").textContent = info ? info.title : scopeKey;
  const sess = d.session;
  document.getElementById("chatActiveMeta").textContent = sess && sess.conversation_id
    ? `会话ID: ${sess.conversation_id.slice(0, 12)}… | 模型: ${sess.model_id} | 当前上下文: ${sess.last_context_tokens} tokens`
    : `${scopeKey} | 当前尚未建立温热会话（下次唤醒时自动创建）`;

  document.getElementById("btnResetSession").disabled = false;
  document.getElementById("btnDistillNow").disabled = false;
  document.getElementById("inpManualSend").disabled = false;
  document.getElementById("btnManualSend").disabled = false;
  const searchInp = document.getElementById("inpChatMsgSearch");
  if (searchInp) searchInp.disabled = false;

  const incoming = d.messages || [];
  let mergedMessages = incoming;
  let hasMore = Boolean(d.hasMore);
  // 若用户已向上翻阅加载了更早历史，保留已加载的早期记录并合并最新尾部消息
  if (!activeQuery && !opts.forceRender && state.chatMessages.length > incoming.length && incoming.length > 0) {
    const firstNewId = incoming[0].id;
    const keptOlder = state.chatMessages.filter((x) => x.id < firstNewId);
    if (keptOlder.length > 0) {
      mergedMessages = [...keptOlder, ...incoming];
      hasMore = state.chatHasMore;
    }
  }

  const nextSig = computeMessagesSig(scopeKey, mergedMessages, hasMore, state.chatSelfOnly, activeQuery);
  if (opts.forceRender || nextSig !== state.chatMsgSig) {
    state.chatMessages = mergedMessages;
    state.chatHasMore = hasMore;
    state.chatOldestId = activeQuery
      ? Number(d.oldestId || 0)
      : mergedMessages.length > 0
        ? Number(mergedMessages[0].id || 0)
        : 0;
    state.chatMsgSig = nextSig;
    renderChatMessagesDom(
      scopeKey,
      mergedMessages,
      hasMore,
      opts.preserveScrollIfUp ? "preserve_if_up" : "bottom",
    );
  }

  // 右侧本会话轮次与门控记录
  const rBox = document.getElementById("scopedReasoningList");
  rBox.replaceChildren();
  const acts = (d.activities || []).slice().reverse();
  if (acts.length === 0) {
    const emptyAct = document.createElement("div");
    emptyAct.className = "text-muted text-xs";
    emptyAct.textContent = "暂无本会话的实时门控与轮次记录";
    rBox.appendChild(emptyAct);
  } else {
    for (const evt of acts) {
      const card = document.createElement("div");
      card.className = `feed-item kind-${evt.kind}`;
      const t = new Date(evt.tsMs).toLocaleTimeString("zh-CN", { hour12: false });
      const h = document.createElement("div");
      h.textContent = `[${t}] ${evt.summary}`;
      card.appendChild(h);
      if (evt.detail?.monologueText) {
        const m = document.createElement("div");
        m.className = "feed-monologue";
        m.textContent = formatTurnRecord(evt.detail);
        card.appendChild(m);
      }
      rBox.appendChild(card);
    }
  }
}

document.getElementById("btnResetSession").addEventListener("click", async () => {
  if (!state.selectedScope) return;
  try {
    await api("/api/webui/chats/reset-session", {
      method: "POST",
      body: JSON.stringify({ scopeKey: state.selectedScope }),
    });
    toast("已重置该会话上下文（下轮对话将开启全新会话）");
    await loadChats();
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnDistillNow").addEventListener("click", async () => {
  if (!state.selectedScope) return;
  try {
    toast("正在调用睡眠蒸馏模型提炼记忆，请稍候...");
    const r = await api("/api/webui/chats/distill-now", {
      method: "POST",
      body: JSON.stringify({ scopeKey: state.selectedScope }),
    });
    toast(r.ok ? "记忆蒸馏并轮换会话完成" : "未满足蒸馏条件（未归档新消息不足）");
    await loadChats();
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("formChatSend").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.selectedScope) return;
  const inp = document.getElementById("inpManualSend");
  const text = inp.value.trim();
  if (!text) return;
  try {
    await api("/api/webui/chats/send", {
      method: "POST",
      body: JSON.stringify({ scopeKey: state.selectedScope, text }),
    });
    inp.value = "";
    toast("消息已发出");
    await loadScopeMessages(state.selectedScope);
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// 对话复盘。只在打开、筛选、翻页或手动刷新时重取，避免实时消息打断查阅。
// ---------------------------------------------------------------------------
const reviewForm = document.getElementById("reviewFilters");
const reviewStatus = document.getElementById("selReviewStatus");
const reviewTier = document.getElementById("selReviewTier");
const reviewScope = document.getElementById("inpReviewScope");
const reviewId = document.getElementById("inpReviewId");
const reviewList = document.getElementById("reviewList");
const reviewDetail = document.getElementById("reviewDetail");
const reviewCount = document.getElementById("reviewCount");
const reviewModels = document.getElementById("reviewModels");
const reviewPrev = document.getElementById("btnReviewPrev");
const reviewNext = document.getElementById("btnReviewNext");
const reviewPageSize = 20;
let reviewOffset = 0;
let reviewRequest = 0;
let reviewSelection = "";
let reviewFilter = "";

const reviewLabels = {
  running: "处理中", sent: "已发送", pending: "等待分身", silent: "模型主动沉默",
  blocked: "已拦截", skipped: "已跳过", canceled: "已取消", unknown: "结果未确认",
  task_failed: "分身执行失败", compose_failed: "回传整理失败", stale: "自主结果过期",
  send_failed: "发送失败", error: "处理失败", timeout: "超时",
};

function reviewTone(status) {
  if (status === "sent") return "tag-ok";
  if (["pending", "blocked", "unknown", "stale"].includes(status)) return "tag-warn";
  if (["timeout", "error", "task_failed", "compose_failed", "send_failed"].includes(status)) return "review-error";
  return "";
}

function reviewNode(tag, classes, text = "") {
  const node = document.createElement(tag);
  node.className = classes;
  node.textContent = text;
  return node;
}

function reviewBadge(status) {
  return reviewNode("span", "tag " + reviewTone(status), reviewLabels[status] || "未分类");
}

// 结果已发出时也保留失败或过期原因，同一状态只显示一次。
function reviewBadges(item) {
  const badges = reviewNode("span", "row-gap-8 wrap");
  const previous = new Set(item.events.map(event => event.status));
  previous.delete(item.status);
  for (const status of previous) {
    if (["task_failed", "compose_failed", "stale", "send_failed", "timeout", "blocked"].includes(status)) {
      badges.appendChild(reviewBadge(status));
    }
  }
  if (Array.isArray(item.failedTools) && item.failedTools.length > 0) {
    badges.appendChild(reviewNode("span", "tag tag-warn", "未恢复工具: " + item.failedTools.join(", ")));
  }
  badges.appendChild(reviewBadge(item.status));
  return badges;
}

function reviewScopeName(key) {
  return key.replace(/^group:/, "群 ").replace(/^private:/, "私聊 ");
}

function reviewDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return ms < 1000 ? Math.round(ms) + " 毫秒" : (ms / 1000).toFixed(1) + " 秒";
}

function reviewPreview(m) {
  if (m.recalled && !m.preview) return "消息已撤回";
  const text = [m.senderName, m.preview].filter(Boolean).join(" · ") || "消息预览不可用";
  const prefix = (m.recalled ? "【已撤回】" : "") + (m.direct ? "【强唤醒】" : "");
  return prefix + text;
}

function primaryReviewMessage(messages) {
  const query = new URLSearchParams(reviewFilter).get("q");
  return messages.find(m => m.msgId === query) || messages.find(m => m.direct && !m.recalled) || messages[0];
}

function showReview(item, row) {
  reviewSelection = item.turnId;
  for (const button of reviewList.children) {
    button.classList.toggle("active", button === row);
    button.setAttribute("aria-pressed", String(button === row));
  }
  const title = reviewNode("div", "card-head wrap");
  title.append(reviewNode("span", "card-title", reviewScopeName(item.scopeKey)), reviewBadges(item));
  const meta = [fmtTime(item.startedMs), item.tier && reviewTier.options[item.tier]?.textContent,
    item.backend && backendName(item.backend), item.model, reviewDuration(item.durationMs),
    "已发 " + item.sent + " 条"].filter(Boolean);
  reviewDetail.replaceChildren(title, reviewNode("div", "text-sm", meta.join(" · ")),
    reviewNode("div", "review-id text-xs text-muted mt-4", item.turnId));
  if (item.messages.length) {
    const messages = reviewNode("div", "review-messages");
    const primary = primaryReviewMessage(item.messages);
    for (const m of item.messages) {
      const box = reviewNode("div", "feed-item kind-inbound mt-8");
      if (m === primary && item.messages.length > 1) box.classList.add("review-match");
      box.append(reviewNode("div", "review-preview", reviewPreview(m)),
        reviewNode("div", "text-muted text-xs mt-4 review-id", "消息 ID " + m.msgId));
      messages.appendChild(box);
    }
    reviewDetail.append(reviewNode("div", "card-title mt-16", "本轮消息 · " + item.messages.length), messages);
    messages.scrollTop = messages.querySelector(".review-match")?.offsetTop || 0;
  }
  const events = reviewNode("ol", "review-timeline");
  for (const event of item.events) {
    const step = reviewNode("li", "");
    step.dataset.tone = reviewTone(event.status);
    const head = reviewNode("div", "row-gap-8 wrap");
    const time = reviewNode("span", "text-muted text-xs", new Date(event.ts).toLocaleTimeString("zh-CN", { hour12: false }));
    time.title = fmtTime(event.ts);
    head.append(time, reviewNode("strong", "text-sm", event.stage));
    if (event.status) head.appendChild(reviewBadge(event.status));
    step.appendChild(head);
    if (event.note) step.appendChild(reviewNode("div", "text-sm review-preview mt-4", event.note));
    if (event.taskId) step.appendChild(reviewNode("div", "review-id text-xs text-muted mt-4", "分身 " + event.taskId));
    events.appendChild(step);
  }
  reviewDetail.append(reviewNode("div", "card-title mt-16", "处理时间线"), events);
}

function renderReviews({ total, items, models }) {
  reviewCount.textContent = total ? (reviewOffset + 1) + "–" + (reviewOffset + items.length) + " / " + total + " 轮" : "暂无匹配轮次";
  reviewPrev.disabled = reviewOffset === 0;
  reviewNext.disabled = reviewOffset + items.length >= total;
  if (!items.length) {
    reviewDetail.appendChild(reviewNode("div", "text-muted text-sm",
      "未找到复盘记录。可以调整筛选条件，较早的聊天记录可能没有对应的轮次。"));
    return;
  }
  if (models.length) {
    reviewModels.appendChild(reviewNode("span", "text-xs text-muted", "筛选结果中的模型平均耗时"));
    for (const m of models) {
      const text = [m.backend && backendName(m.backend), m.model, reviewDuration(m.avgDurationMs), m.count + " 轮"];
      reviewModels.appendChild(reviewNode("span", "tag", text.filter(Boolean).join(" · ")));
    }
  }
  for (const item of items) {
    const row = reviewNode("button", "scope-card review-row");
    const head = reviewNode("span", "scope-card-title");
    head.append(reviewNode("span", "", reviewScopeName(item.scopeKey)), reviewBadges(item));
    const stamp = [fmtTime(item.updatedMs), item.tier && "P" + item.tier, reviewDuration(item.durationMs),
      item.sent && "已发 " + item.sent + " 条"];
    const msg = primaryReviewMessage(item.messages);
    const preview = msg ? reviewPreview(msg) : item.events.at(-1)?.note || item.turnId;
    row.append(head, reviewNode("span", "scope-card-sub", stamp.filter(Boolean).join(" · ")),
      reviewNode("span", "scope-card-sub", preview));
    row.addEventListener("click", () => {
      showReview(item, row);
      if (reviewDetail.getBoundingClientRect().top > reviewList.getBoundingClientRect().bottom) {
        reviewDetail.focus({ preventScroll: true });
        reviewDetail.scrollIntoView({ block: "start" });
      }
    });
    reviewList.appendChild(row);
  }
  const index = Math.max(0, items.findIndex(item => item.turnId === reviewSelection));
  showReview(items[index], reviewList.children[index]);
}

async function loadReviews(offset = reviewOffset) {
  const request = ++reviewRequest;
  const scope = reviewScope.value.trim().replace(/^私聊\s*/, "private:").replace(/^群\s*/, "group:").replace(/^\d+$/, "group:$&");
  const params = new URLSearchParams({ status: reviewStatus.value, tier: reviewTier.value, scope, q: reviewId.value.trim() });
  if (params.toString() !== reviewFilter) {
    reviewFilter = params.toString();
    offset = 0;
    reviewSelection = "";
  }
  params.set("offset", offset);
  params.set("limit", reviewPageSize);
  reviewPrev.disabled = reviewNext.disabled = true;
  reviewCount.textContent = "正在读取…";
  reviewModels.replaceChildren();
  reviewList.replaceChildren();
  reviewDetail.replaceChildren();
  try {
    const data = await api("/api/webui/reviews?" + params);
    if (request !== reviewRequest) return;
    if (offset && offset >= data.total) return loadReviews(0);
    reviewOffset = offset;
    renderReviews(data);
  } catch (err) {
    if (request !== reviewRequest) return;
    reviewCount.textContent = "读取复盘失败";
    reviewDetail.textContent = err.message;
  }
}

function openMessageReview(scopeKey, msgId) {
  reviewForm.reset();
  reviewTier.disabled = false;
  reviewScope.value = reviewScopeName(scopeKey);
  reviewId.value = msgId;
  switchTab("reviews");
}

reviewForm.addEventListener("submit", e => {
  e.preventDefault();
  void loadReviews(0);
});
reviewStatus.addEventListener("change", () => {
  reviewTier.disabled = reviewStatus.value === "unanswered";
  if (reviewTier.disabled) reviewTier.value = "";
  void loadReviews(0);
});
reviewTier.addEventListener("change", () => loadReviews(0));
document.getElementById("btnReviewClear").addEventListener("click", () => {
  reviewForm.reset();
  reviewTier.disabled = false;
  void loadReviews(0);
});
document.getElementById("btnReviewRefresh").addEventListener("click", () => loadReviews());
reviewPrev.addEventListener("click", () => loadReviews(reviewOffset - reviewPageSize));
reviewNext.addEventListener("click", () => loadReviews(reviewOffset + reviewPageSize));

// ---------------------------------------------------------------------------
// TAB 3: Visual & Raw TOML Config
// ---------------------------------------------------------------------------
function markConfigDirty(dirty) {
  document.getElementById("cfgDirtyDot").classList.toggle("hidden", !dirty);
  document.getElementById("cfgUnsavedBadge").classList.toggle("hidden", !dirty);
}

async function loadConfig(forceRefresh = false) {
  const d = await api(forceRefresh ? "/api/webui/config?refresh=1" : "/api/webui/config");
  state.runningBackend = d.backend || "agy";
  state.runningCodexBin = d.codexBin;
  state.configSeed = structuredClone(d.config);
  state.configDraft = structuredClone(d.config);
  state.rawTomlSeed = d.rawToml;
  state.groupNames = d.groupNames || {};
  state.availableModels = d.availableModels || [];

  document.getElementById("txtRawToml").value = d.rawToml;
  populateVisualConfigForm();
  markConfigDirty(false);
  void loadMusicCookieStatus();
}

async function loadMusicCookieStatus() {
  try {
    const r = await api("/api/webui/music/cookie");
    const tag = document.getElementById("musicCookieStatusTag");
    if (!tag) return;
    if (r.status?.configured) {
      const keyNote = r.status.hasMusicKey ? "含音乐密钥" : "未检测到qm_keyst";
      tag.textContent = `已配置 Cookie (${r.status.maskedUin || "未知UIN"} · ${keyNote})`;
    } else {
      tag.textContent = "免登录模式（支持全曲库发卡 + 免费流直播）";
    }
  } catch {}
}

function fillModelSelect(selId, currentVal) {
  const sel = document.getElementById(selId);
  sel.innerHTML = "";
  const models = state.availableModels.includes(currentVal)
    ? state.availableModels
    : [currentVal, ...state.availableModels];
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    if (m === currentVal) opt.selected = true;
    sel.appendChild(opt);
  }
}

const codexModel = document.getElementById("cfCodexModel");
const codexEffort = document.getElementById("cfCodexEffort");
const codexTaskFields = [
  {
    label: "记忆蒸馏", modelKey: "sleep_model", effortKey: "sleep_reasoning_effort",
    model: document.getElementById("cfCodexSleepModel"), effort: document.getElementById("cfCodexSleepEffort"),
  },
  {
    label: "分身回传", modelKey: "followup_model", effortKey: "followup_reasoning_effort",
    model: document.getElementById("cfCodexFollowupModel"), effort: document.getElementById("cfCodexFollowupEffort"),
  },
];
const codexModelSelects = [codexModel, ...codexTaskFields.map(field => field.model)];
const refreshCodexModels = document.getElementById("btnRefreshCodexModels");
const codexModelNote = document.getElementById("cfgCodexModelNote");

function updateCodexEfforts(mainModelChanged = false) {
  const model = state.codexModels.find(m => codexModel.value ? m.id === codexModel.value : m.isDefault);
  for (const option of codexEffort.options) {
    option.disabled = Boolean(model && !model.efforts.includes(option.value));
  }
  // Loading or refreshing the list must never rewrite a saved or in-progress preference.
  if (mainModelChanged && codexEffort.selectedOptions[0]?.disabled) {
    const supported = [...codexEffort.options].filter(o => !o.disabled);
    const preferred = supported.find(o => o.value === model?.defaultEffort) || supported[0];
    if (preferred) {
      codexEffort.value = preferred.value;
      toast(`主对话模型不支持原推理力度，已调整为${preferred.textContent}。`);
    }
  }
  let warning = state.codexModelError ||
    (codexModel.value && !model ? "主对话模型不在当前列表中，已保留原选择。" : "") ||
    (codexEffort.selectedOptions[0]?.disabled ? "主对话模型不支持所选推理力度，请选择其他档位。" : "");
  // The model and effort can follow chat independently for each background task.
  for (const field of codexTaskFields) {
    const id = field.model.value;
    const selected = id ? state.codexModels.find(m => m.id === id) : model;
    for (const option of field.effort.options) {
      option.disabled = Boolean(selected && !selected.efforts.includes(option.value || codexEffort.value));
    }
    if (id && !selected) warning ||= `${field.label}模型不在当前列表中，已保留原选择。`;
    if (field.effort.selectedOptions[0]?.disabled) {
      warning ||= field.effort.value
        ? `${field.label}模型不支持所选推理力度，请选择其他档位。`
        : `${field.label}模型不支持主对话的推理力度，请为${field.label}单独选择档位。`;
    }
  }
  codexModelNote.classList.toggle("pending", Boolean(warning && !refreshCodexModels.disabled));
  codexModelNote.textContent = refreshCodexModels.disabled ? "正在读取 Codex 模型列表…" : warning ||
    (state.runningBackend === "codex"
      ? "保存后，下次对话、记忆蒸馏和分身回传将使用各自的设置。"
      : "保存并重启守护进程后，Codex 将使用所选设置。");
}

function fillCodexModelSelect(select, value, defaultLabel) {
  const models = state.codexModels;
  select.replaceChildren(new Option(defaultLabel, ""));
  if (value && !models.some(m => m.id === value)) {
    select.add(new Option(value, value));
  }
  for (const model of models) {
    const option = new Option(model.displayName || model.id, model.id);
    option.title = model.id;
    select.add(option);
  }
  select.value = value;
}

function fillCodexModelSelects(config) {
  const primary = state.codexModels.find(m => m.isDefault);
  const defaultLabel = primary ? `跟随 Codex 默认 · ${primary.displayName || primary.id}` : "跟随 Codex 默认模型";
  // A catalog refresh has no config argument and must preserve all unsaved choices.
  if (config) codexEffort.value = config.reasoning_effort || "medium";
  fillCodexModelSelect(codexModel, config ? config.model || "" : codexModel.value, defaultLabel);
  for (const field of codexTaskFields) {
    if (config) field.effort.value = config[field.effortKey] || "";
    const value = config ? config[field.modelKey] || "" : field.model.value;
    fillCodexModelSelect(field.model, value, "跟随主对话模型");
  }
  updateCodexEfforts();
}

async function loadCodexModels(refresh = false) {
  if (refreshCodexModels.disabled) return;
  refreshCodexModels.disabled = true;
  for (const select of codexModelSelects) select.setAttribute("aria-busy", "true");
  updateCodexEfforts();
  try {
    const data = await api("/api/webui/codex/models" + (refresh ? "?refresh=1" : ""));
    if (!Array.isArray(data.models) || !data.models.length) throw new Error("Codex 未返回可用模型。");
    state.codexModels = data.models;
    state.codexModelError = "";
  } catch (err) {
    state.codexModelError = `无法更新模型列表，已保留当前选择。${err.message}`;
  } finally {
    refreshCodexModels.disabled = false;
    for (const select of codexModelSelects) select.removeAttribute("aria-busy");
    fillCodexModelSelects();
  }
}

refreshCodexModels.addEventListener("click", () => void loadCodexModels(true));
codexModel.addEventListener("change", () => updateCodexEfforts(true));
codexEffort.addEventListener("change", () => updateCodexEfforts());
for (const { model, effort } of codexTaskFields) {
  model.addEventListener("change", () => updateCodexEfforts());
  effort.addEventListener("change", () => updateCodexEfforts());
}

function updateBackendFields() {
  const select = document.getElementById("cfBackend");
  const isCodex = select.value === "codex";
  document.getElementById("cfgAgyModels").classList.toggle("hidden", isCodex);
  document.getElementById("cfgCodexModels").classList.toggle("hidden", !isCodex);
  if (isCodex) void loadCodexModels();
  document.getElementById("cfCodexDrawingNote").classList.toggle("hidden", !isCodex);
  const drawingSelect = document.getElementById("cfDrawProvider");
  for (const option of drawingSelect.options) {
    if (!["grok_first", "agy_builtin"].includes(option.value)) continue;
    option.dataset.agyLabel ??= option.textContent;
    option.textContent = !isCodex ? option.dataset.agyLabel
      : option.value === "grok_first" ? "Grok CLI 直连" : "Antigravity 内置（Codex 不支持）";
    option.disabled = isCodex && option.value === "agy_builtin";
  }
  document.getElementById("cfgRunningBackend").textContent =
    `运行中 · ${backendName(state.runningBackend)}`;
  const note = document.getElementById("cfgBackendNote");
  const pending = select.value !== state.runningBackend ||
    (isCodex && state.runningCodexBin && state.runningCodexBin !== state.configDraft.codex.bin);
  note.classList.toggle("pending", Boolean(pending || select.disabled));
  note.textContent = select.disabled
    ? "当前守护进程为旧版本，重启后可选择 Codex。"
    : pending
      ? `重启守护进程后生效，当前仍使用 ${backendName(state.runningBackend)}。`
      : "切换后端后需保存并重启守护进程，两套模型设置会分别保留。";
}

document.getElementById("cfBackend").addEventListener("change", updateBackendFields);

function populateVisualConfigForm() {
  const c = state.configDraft;
  if (!c) return;
  document.getElementById("cfPrimaryName").value = c.bot.primary_name;
  document.getElementById("cfAliases").value = c.bot.aliases.join(", ");
  document.getElementById("cfSelfQq").value = c.bot.self_qq;
  document.getElementById("cfOwnerQq").value = c.bot.owner_qq;

  const backend = document.getElementById("cfBackend");
  backend.disabled = !c.codex || !c.models.backend;
  backend.value = c.models.backend || "agy";
  fillCodexModelSelects(c.codex || {});
  updateBackendFields();

  fillModelSelect("cfPrimaryModel", c.models.primary_model);
  fillModelSelect("cfStepdownModel", c.models.stepdown_model);
  fillModelSelect("cfSleepModel", c.models.sleep_model);
  document.getElementById("cfWarmPool").value = c.models.session_pool_max_warm;
  document.getElementById("cfStepdownThr").value = c.models.stepdown_5h_threshold;
  document.getElementById("cfRecoverThr").value = c.models.recover_5h_threshold;

  document.getElementById("cfPrivDebounce").value = c.limits.private_debounce_ms;
  document.getElementById("cfGrpDebounce").value = c.limits.group_debounce_ms;
  document.getElementById("cfGrpMaxChars").value = c.limits.group_max_chars;
  document.getElementById("cfGrpMaxBubbles").value = c.limits.group_max_bubbles;
  document.getElementById("cfGrpMaxSearch").value = c.limits.group_max_web_search_per_turn;
  document.getElementById("cfHeavyCooldown").value = c.limits.group_heavy_tool_cooldown_sec;
  document.getElementById("cfDefaultGateThr").value = c.gate.default_threshold;
  document.getElementById("cfPeerCooldown").value = c.gate.peer_bot_cooldown_sec;
  document.getElementById("cfPeerBots").value = c.gate.peer_bots.join(", ");

  document.getElementById("cfP1MergeMs").value = c.gate.p1_merge_ms ?? 1200;
  document.getElementById("cfHotWindowSec").value = c.gate.hot_window_sec ?? 240;
  document.getElementById("cfHotDebounceMs").value = c.gate.hot_debounce_ms ?? 4500;
  document.getElementById("cfDeferHoldMs").value = c.gate.defer_hold_ms ?? 3500;
  document.getElementById("cfHotMaxStreak").value = c.gate.hot_max_passive_streak ?? 3;
  document.getElementById("cfColdAggregateMs").value = c.gate.cold_aggregate_ms ?? 15000;
  document.getElementById("cfColdCooldownSec").value = c.gate.cold_cooldown_sec ?? 600;
  document.getElementById("cfIgnoreConf").value = c.gate.ignore_confidence ?? 0.78;
  document.getElementById("cfColdEnabled").checked = c.gate.cold_group_enabled !== false;
  document.getElementById("cfLoneStickerFast").checked = c.gate.ignore_idle_lone_sticker !== false;

  c.grok_sync = c.grok_sync || {
    enabled: true,
    feed_json_path: "",
    tunnel_log_path: "",
    bridge_health_url: "",
    primary_news_group: "",
    fallback_news_group: "",
    auto_brief_groups: [],
    poll_interval_sec: 60,
    local_brief_fallback_enabled: true,
    local_brief_fallback_time: "08:00",
    quota_reset_watch_enabled: true,
    quota_reset_watch_interval_min: 10,
    quota_reset_peak_enabled: true,
    quota_reset_peak_window: "05:00-10:30",
    quota_reset_peak_interval_min: 3,
    quota_reset_dm_owner: true,
    quota_reset_broadcast_groups: [],
    tunnel_stale_alert_min: 15,
  };
  c.grok_sync.quota_reset_broadcast_groups = Array.isArray(
    c.grok_sync.quota_reset_broadcast_groups,
  )
    ? c.grok_sync.quota_reset_broadcast_groups
    : [];
  if (document.getElementById("cfQuotaWatchEnabled")) {
    document.getElementById("cfQuotaWatchEnabled").checked =
      c.grok_sync.quota_reset_watch_enabled !== false;
    document.getElementById("cfQuotaWatchPeakEnabled").checked =
      c.grok_sync.quota_reset_peak_enabled !== false;
    document.getElementById("cfQuotaWatchPeakWindow").value =
      c.grok_sync.quota_reset_peak_window || "05:00-10:30";
    document.getElementById("cfQuotaWatchPeakInterval").value =
      c.grok_sync.quota_reset_peak_interval_min ?? 3;
    document.getElementById("cfQuotaWatchInterval").value =
      c.grok_sync.quota_reset_watch_interval_min ?? 10;
    document.getElementById("cfQuotaWatchDmOwner").checked =
      c.grok_sync.quota_reset_dm_owner !== false;
    document.getElementById("cfLocalBriefEnabled").checked =
      c.grok_sync.local_brief_fallback_enabled !== false;
    document.getElementById("cfLocalBriefTime").value =
      c.grok_sync.local_brief_fallback_time || "08:00";
    document.getElementById("cfAutoBriefGroups").value = Array.isArray(
      c.grok_sync.auto_brief_groups,
    )
      ? c.grok_sync.auto_brief_groups.join(", ")
      : "";
  }

  if (c.drawing) {
    document.getElementById("cfDrawEnabled").checked = Boolean(c.drawing.enabled);
    document.getElementById("cfDrawProvider").value = c.drawing.provider || "grok_first";
    document.getElementById("cfDrawCooldown").value = c.drawing.group_cooldown_sec ?? 240;
    document.getElementById("cfDrawPauseStepdown").checked = Boolean(c.drawing.pause_group_on_stepdown);
    document.getElementById("cfDrawLocalUrl").value = c.drawing.local_api_url || "http://127.0.0.1:7860";
    document.getElementById("cfDrawLocalModel").value = c.drawing.local_model_name || "";
    document.getElementById("cfDrawLocalSize").value = c.drawing.local_width || 1024;
    document.getElementById("cfDrawLocalSteps").value = c.drawing.local_steps || 24;
  }

  const musicCfg = c.music || { enabled: true, group_cooldown_sec: 15 };
  document.getElementById("cfMusicEnabled").checked = musicCfg.enabled !== false;
  document.getElementById("cfMusicCooldown").value = musicCfg.group_cooldown_sec ?? 15;

  const vcCfg = c.video_card || { enabled: true, max_watch_duration_sec: 480, max_watch_mb: 20 };
  document.getElementById("cfVideoCardEnabled").checked = vcCfg.enabled !== false;
  document.getElementById("cfVideoMaxSec").value = vcCfg.max_watch_duration_sec ?? 480;
  document.getElementById("cfVideoMaxMb").value = vcCfg.max_watch_mb ?? 20;

  c.storage = c.storage || { message_retention_days: 0, webui_preserve_recalled_messages: false };
  const retEl = document.getElementById("cfMsgRetentionDays");
  if (retEl) retEl.value = c.storage.message_retention_days ?? 0;
  const presRecEl = document.getElementById("cfPreserveRecalled");
  if (presRecEl) presRecEl.checked = Boolean(c.storage.webui_preserve_recalled_messages);

  c.search = c.search || { provider: "default", searxng_port: 18794, max_results: 6 };
  if (document.getElementById("cfSearchProvider")) {
    document.getElementById("cfSearchProvider").value = c.search.provider || "default";
    document.getElementById("cfSearxngPort").value = c.search.searxng_port ?? 18794;
  }

  c.tts = c.tts || {
    enabled: false,
    provider: "openai_compatible",
    api_url: "http://127.0.0.1:18793/v1/audio/speech",
    api_key_env: "",
    model: "qwen3-tts",
    voice: "default",
    response_format: "wav",
    timeout_ms: 45000,
    max_chars: 120,
    group_cooldown_sec: 15,
  };
  if (document.getElementById("cfTtsEnabled")) {
    document.getElementById("cfTtsEnabled").checked = Boolean(c.tts.enabled);
    document.getElementById("cfTtsProvider").value = c.tts.provider || "openai_compatible";
    document.getElementById("cfTtsApiUrl").value = c.tts.api_url || "http://127.0.0.1:18793/v1/audio/speech";
    document.getElementById("cfTtsModel").value = c.tts.model || "qwen3-tts";
    document.getElementById("cfTtsVoice").value = c.tts.voice || "default";
    document.getElementById("cfTtsMaxChars").value = c.tts.max_chars ?? 120;
    document.getElementById("cfTtsCooldown").value = c.tts.group_cooldown_sec ?? 15;
    document.getElementById("cfTtsApiKeyEnv").value = c.tts.api_key_env || "";
  }

  renderGlobalToolPolicyChecks();
  renderGroupPolicyTable();
  void refreshGroupAttentionCache().then(() => renderGroupPolicyTable());
}

async function refreshGroupAttentionCache() {
  state.groupAttentionByGid = state.groupAttentionByGid || {};
  try {
    const res = await api("/api/webui/groups/attention");
    const nextMap = {};
    if (res && Array.isArray(res.items)) {
      for (const item of res.items) {
        if (item && item.groupId) {
          nextMap[item.groupId] = item;
        }
      }
    }
    state.groupAttentionByGid = nextMap;
  } catch {
    /* ignore */
  }
}

function openGroupAttentionEditor(gid) {
  state.editingGroupAttentionGid = gid;
  const box = document.getElementById("groupAttnEditorBox");
  const titleEl = document.getElementById("groupAttnEditorTitle");
  const cwEl = document.getElementById("inpGroupAttnCodewords");
  const rulesEl = document.getElementById("txtGroupAttnRules");
  if (!box || !titleEl || !cwEl || !rulesEl) return;
  const gName = state.groupNames && state.groupNames[gid] ? ` (${state.groupNames[gid]})` : "";
  const cur = (state.groupAttentionByGid && state.groupAttentionByGid[gid]) || { codewords: [], rules: "" };
  titleEl.textContent = `定制群 ${gid}${gName} 的专属唤醒暗号与注意力规则`;
  cwEl.value = Array.isArray(cur.codewords) ? cur.codewords.join(", ") : "";
  rulesEl.value = cur.rules || "";
  box.classList.remove("hidden");
}

const VISUAL_TOOL_CAPABILITIES = [
  ["sticker", "表情包"],
  ["music", "点歌"],
  ["forward", "合并转发"],
  ["browser_game", "网页游戏"],
  ["sandbox_script", "代码沙箱"],
  ["web_search", "联网检索"],
  ["voice", "语音回复"],
  ["alarm", "闹钟提醒"],
  ["poke", "戳一戳"],
  ["whaletown", "鲸鲸小镇"],
];

function ensureToolsPolicyDraft() {
  const c = state.configDraft;
  c.tools_policy = c.tools_policy || { disabled: [], by_group: {} };
  c.tools_policy.disabled = Array.isArray(c.tools_policy.disabled) ? c.tools_policy.disabled : [];
  c.tools_policy.by_group =
    c.tools_policy.by_group && typeof c.tools_policy.by_group === "object"
      ? c.tools_policy.by_group
      : {};
  return c.tools_policy;
}

function renderGlobalToolPolicyChecks() {
  const wrap = document.getElementById("cfGlobalToolChecks");
  if (!wrap) return;
  wrap.replaceChildren();
  const tp = ensureToolsPolicyDraft();
  for (const [capKey, capLabel] of [["draw", "AI 绘画"], ...VISUAL_TOOL_CAPABILITIES]) {
    const lbl = document.createElement("label");
    lbl.className = "checkbox-row text-xs";
    lbl.style.marginRight = "12px";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = !tp.disabled.includes(capKey);
    chk.addEventListener("change", () => {
      tp.disabled = tp.disabled.filter((x) => x !== capKey);
      if (!chk.checked) tp.disabled.push(capKey);
      markConfigDirty(true);
    });
    const sp = document.createElement("span");
    sp.textContent = `全局允许${capLabel}`;
    lbl.append(chk, sp);
    wrap.appendChild(lbl);
  }
}

function getAllConfiguredGroupIds() {
  const g = state.configDraft.gate;
  const gs = state.configDraft.grok_sync || {};
  const set = new Set([
    ...Object.keys(g.group_thresholds || {}),
    ...(g.at_only_groups || []),
    ...(g.silent_groups || []),
    ...(g.blocked_groups || []),
    ...(g.nsfw_sticker_blocked_groups || []),
    ...(gs.auto_brief_groups || []),
    ...(gs.quota_reset_broadcast_groups || []),
    ...Object.keys((state.configDraft.tools_policy && state.configDraft.tools_policy.by_group) || {}),
    ...Object.keys(state.groupAttentionByGid || {}),
    ...Object.keys(state.groupNames || {}),
  ]);
  return [...set].filter(Boolean).sort();
}

function setGroupQuotaBroadcastDraft(gid, enabled) {
  const gs =
    state.configDraft.grok_sync ||
    (state.configDraft.grok_sync = { quota_reset_broadcast_groups: [] });
  const list = Array.isArray(gs.quota_reset_broadcast_groups)
    ? gs.quota_reset_broadcast_groups
    : [];
  const next = list.filter((x) => x !== gid);
  if (enabled) next.push(gid);
  gs.quota_reset_broadcast_groups = next.sort();
}

function renderQuotaWatchGroupChecks() {
  const wrap = document.getElementById("cfQuotaWatchGroupChecks");
  if (!wrap) return;
  wrap.replaceChildren();
  const gs = state.configDraft.grok_sync || {};
  const activeSet = new Set(gs.quota_reset_broadcast_groups || []);
  const g = state.configDraft.gate || { blocked_groups: [], silent_groups: [] };
  const allGids = getAllConfiguredGroupIds().filter((id) => !(g.blocked_groups || []).includes(id));
  if (allGids.length === 0) {
    const empty = document.createElement("span");
    empty.className = "text-xs text-muted";
    empty.textContent = "暂无已发现的群聊（可在上方输入群号添加）";
    wrap.appendChild(empty);
    return;
  }
  for (const gid of allGids) {
    const lbl = document.createElement("label");
    lbl.className = "checkbox-row text-xs";
    lbl.style.marginRight = "14px";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = activeSet.has(gid);
    chk.dataset.quotaWatchGid = gid;
    chk.addEventListener("change", () => {
      setGroupQuotaBroadcastDraft(gid, chk.checked);
      document
        .querySelectorAll(`input[data-quota-table-gid="${gid}"]`)
        .forEach((peer) => {
          peer.checked = chk.checked;
        });
      markConfigDirty(true);
    });
    const sp = document.createElement("span");
    const gName = state.groupNames && state.groupNames[gid] ? `${state.groupNames[gid]} (${gid})` : gid;
    const isSilent = (g.silent_groups || []).includes(gid);
    sp.textContent = isSilent ? `${gName} [当前静默模式不外发]` : gName;
    lbl.append(chk, sp);
    wrap.appendChild(lbl);
  }
}

function renderGroupPolicyTable() {
  const tbody = document.getElementById("tbodyGroupPolicies");
  tbody.innerHTML = "";
  const g = state.configDraft.gate;

  for (const gid of getAllConfiguredGroupIds()) {
    const tr = document.createElement("tr");
    const nameHint = state.groupNames[gid] ? ` · ${state.groupNames[gid]}` : "";

    let mode = "active";
    if (g.blocked_groups.includes(gid)) mode = "blocked";
    else if (g.silent_groups.includes(gid)) mode = "silent";
    else if (g.at_only_groups.includes(gid)) mode = "at_only";

    const thr = g.group_thresholds[gid] ?? g.default_threshold;
    const nsfwBlocked = g.nsfw_sticker_blocked_groups.includes(gid);

    const tdName = document.createElement("td");
    tdName.textContent = `${gid}${nameHint}`;

    const tdMode = document.createElement("td");
    const sel = document.createElement("select");
    sel.className = "input input-sm";
    for (const [val, label] of [
      ["active", "活跃参与 (4B门控 + @直达)"],
      ["at_only", "仅 @ 或点名唤醒"],
      ["silent", "纯静默旁听 (仅归档不说话)"],
      ["blocked", "黑名单屏蔽 (直接丢弃)"],
    ]) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = label;
      if (val === mode) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener("change", () => {
      g.at_only_groups = g.at_only_groups.filter((x) => x !== gid);
      g.silent_groups = g.silent_groups.filter((x) => x !== gid);
      g.blocked_groups = g.blocked_groups.filter((x) => x !== gid);
      if (sel.value === "at_only") g.at_only_groups.push(gid);
      if (sel.value === "silent") g.silent_groups.push(gid);
      if (sel.value === "blocked") g.blocked_groups.push(gid);
      markConfigDirty(true);
    });
    tdMode.appendChild(sel);

    const tdThr = document.createElement("td");
    const sWrap = document.createElement("div");
    sWrap.className = "slider-wrap";
    const rng = document.createElement("input");
    rng.type = "range";
    rng.min = "0.25";
    rng.max = "0.95";
    rng.step = "0.01";
    rng.value = String(thr);
    const valSpan = document.createElement("span");
    valSpan.textContent = Number(thr).toFixed(2);
    rng.addEventListener("input", () => {
      const num = Number(Number(rng.value).toFixed(2));
      valSpan.textContent = num.toFixed(2);
      g.group_thresholds[gid] = num;
      markConfigDirty(true);
    });
    sWrap.append(rng, valSpan);
    tdThr.appendChild(sWrap);

    const tdNsfw = document.createElement("td");
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = nsfwBlocked;
    chk.addEventListener("change", () => {
      g.nsfw_sticker_blocked_groups = g.nsfw_sticker_blocked_groups.filter((x) => x !== gid);
      if (chk.checked) g.nsfw_sticker_blocked_groups.push(gid);
      markConfigDirty(true);
    });
    tdNsfw.appendChild(chk);

    const tdDraw = document.createElement("td");
    const dCfg = state.configDraft.drawing || (state.configDraft.drawing = { disabled_groups: [] });
    dCfg.disabled_groups = dCfg.disabled_groups || [];
    const chkDraw = document.createElement("input");
    chkDraw.type = "checkbox";
    chkDraw.checked = !dCfg.disabled_groups.includes(gid);
    chkDraw.addEventListener("change", () => {
      dCfg.disabled_groups = dCfg.disabled_groups.filter((x) => x !== gid);
      if (!chkDraw.checked) dCfg.disabled_groups.push(gid);
      markConfigDirty(true);
    });
    tdDraw.appendChild(chkDraw);

    const tdQuota = document.createElement("td");
    const gsCfg =
      state.configDraft.grok_sync ||
      (state.configDraft.grok_sync = { quota_reset_broadcast_groups: [] });
    gsCfg.quota_reset_broadcast_groups = Array.isArray(gsCfg.quota_reset_broadcast_groups)
      ? gsCfg.quota_reset_broadcast_groups
      : [];
    const chkQuota = document.createElement("input");
    chkQuota.type = "checkbox";
    chkQuota.dataset.quotaTableGid = gid;
    chkQuota.checked = gsCfg.quota_reset_broadcast_groups.includes(gid);
    chkQuota.title = "勾选后，发现反重力 / GPT 额度重置动态时自动在本群播报；不勾选则本群不播";
    chkQuota.addEventListener("change", () => {
      setGroupQuotaBroadcastDraft(gid, chkQuota.checked);
      document
        .querySelectorAll(`input[data-quota-watch-gid="${gid}"]`)
        .forEach((peer) => {
          peer.checked = chkQuota.checked;
        });
      markConfigDirty(true);
    });
    tdQuota.appendChild(chkQuota);

    tr.append(tdName, tdMode, tdThr, tdNsfw, tdDraw, tdQuota);

    const tdCaps = document.createElement("td");
    const capsWrap = document.createElement("div");
    capsWrap.className = "row-gap-8 wrap";
    const tp = ensureToolsPolicyDraft();
    const grpRule = tp.by_group[gid] || { deny: [] };
    const currentDeny = Array.isArray(grpRule.deny) ? grpRule.deny : [];
    for (const [capKey, capLabel] of VISUAL_TOOL_CAPABILITIES) {
      const lbl = document.createElement("label");
      lbl.className = "checkbox-row text-xs";
      const cBox = document.createElement("input");
      cBox.type = "checkbox";
      cBox.checked = !currentDeny.includes(capKey);
      cBox.addEventListener("change", () => {
        const rule = tp.by_group[gid] || (tp.by_group[gid] = { deny: [] });
        rule.deny = (rule.deny || []).filter((x) => x !== capKey);
        if (!cBox.checked) rule.deny.push(capKey);
        if (rule.deny.length === 0 && (!rule.allow || rule.allow.length === 0)) {
          delete tp.by_group[gid];
        }
        markConfigDirty(true);
      });
      const sp = document.createElement("span");
      sp.textContent = capLabel;
      lbl.append(cBox, sp);
      capsWrap.appendChild(lbl);
    }
    tdCaps.appendChild(capsWrap);
    tr.appendChild(tdCaps);

    const tdAttn = document.createElement("td");
    const attnWrap = document.createElement("div");
    attnWrap.className = "row-gap-8 wrap";
    const attnItem = state.groupAttentionByGid && state.groupAttentionByGid[gid];
    const hasCustomAttn =
      attnItem && ((Array.isArray(attnItem.codewords) && attnItem.codewords.length > 0) || Boolean(attnItem.rules));
    const badge = document.createElement("span");
    badge.className = hasCustomAttn ? "tag tag-ok" : "text-xs text-muted";
    if (hasCustomAttn) {
      const parts = [];
      if (attnItem.codewords && attnItem.codewords.length > 0) {
        parts.push(`暗号×${attnItem.codewords.length}`);
      }
      if (attnItem.rules) {
        parts.push("专属规则");
      }
      badge.textContent = parts.join(" · ");
      badge.title = [
        attnItem.codewords && attnItem.codewords.length ? `暗号: ${attnItem.codewords.join(", ")}` : "",
        attnItem.rules || "",
      ]
        .filter(Boolean)
        .join("\n");
    } else {
      badge.textContent = "全局默认";
    }
    const btnEditAttn = document.createElement("button");
    btnEditAttn.type = "button";
    btnEditAttn.className = "btn btn-ghost btn-sm";
    btnEditAttn.textContent = hasCustomAttn ? "修改规则" : "定制规则";
    btnEditAttn.addEventListener("click", () => openGroupAttentionEditor(gid));
    attnWrap.append(badge, btnEditAttn);
    tdAttn.appendChild(attnWrap);
    tr.appendChild(tdAttn);

    tbody.appendChild(tr);
  }
  renderQuotaWatchGroupChecks();
}

document.getElementById("btnAddGroupRow").addEventListener("click", () => {
  const inp = document.getElementById("inpAddGroupId");
  const gid = inp.value.replace(/\D/g, "");
  if (!gid || gid.length < 5) {
    toast("请输入有效的 QQ 群号", true);
    return;
  }
  state.configDraft.gate.group_thresholds[gid] = state.configDraft.gate.default_threshold;
  inp.value = "";
  renderGroupPolicyTable();
  markConfigDirty(true);
});

if (document.getElementById("btnCloseGroupAttnEditor")) {
  document.getElementById("btnCloseGroupAttnEditor").addEventListener("click", () => {
    document.getElementById("groupAttnEditorBox").classList.add("hidden");
  });
  document.getElementById("btnSaveGroupAttn").addEventListener("click", async () => {
    const gid = state.editingGroupAttentionGid;
    if (!gid) return;
    const codewordsRaw = document.getElementById("inpGroupAttnCodewords").value;
    const rules = document.getElementById("txtGroupAttnRules").value;
    try {
      const r = await api("/api/webui/groups/attention", {
        method: "PUT",
        body: JSON.stringify({ groupId: gid, codewords: codewordsRaw, rules }),
      });
      state.groupAttentionByGid = state.groupAttentionByGid || {};
      if (r.entry && ((r.entry.codewords && r.entry.codewords.length) || r.entry.rules)) {
        state.groupAttentionByGid[gid] = r.entry;
      } else {
        delete state.groupAttentionByGid[gid];
      }
      renderGroupPolicyTable();
      toast(`群 ${gid} 专属注意力规则已热生效`);
    } catch (e) {
      toast(`保存失败: ${e.message || e}`, true);
    }
  });
  document.getElementById("btnClearGroupAttn").addEventListener("click", async () => {
    const gid = state.editingGroupAttentionGid;
    if (!gid) return;
    try {
      await api("/api/webui/groups/attention", {
        method: "PUT",
        body: JSON.stringify({ groupId: gid, codewords: [], rules: "" }),
      });
      if (state.groupAttentionByGid) delete state.groupAttentionByGid[gid];
      document.getElementById("inpGroupAttnCodewords").value = "";
      document.getElementById("txtGroupAttnRules").value = "";
      document.getElementById("groupAttnEditorBox").classList.add("hidden");
      renderGroupPolicyTable();
      toast(`群 ${gid} 已清空专属规则并回退全局默认`);
    } catch (e) {
      toast(`清空失败: ${e.message || e}`, true);
    }
  });
}

document.querySelectorAll("#cfgVisualPane input, #cfgVisualPane select").forEach((el) => {
  el.addEventListener("input", () => markConfigDirty(true));
});
document.getElementById("txtRawToml").addEventListener("input", () => markConfigDirty(true));

document.getElementById("btnCfgModeVisual").addEventListener("click", () => {
  state.configMode = "visual";
  document.getElementById("btnCfgModeVisual").classList.add("active");
  document.getElementById("btnCfgModeVisual").classList.remove("btn-ghost");
  document.getElementById("btnCfgModeRaw").classList.remove("active");
  document.getElementById("btnCfgModeRaw").classList.add("btn-ghost");
  document.getElementById("cfgVisualPane").classList.remove("hidden");
  document.getElementById("cfgRawPane").classList.add("hidden");
});

document.getElementById("btnCfgModeRaw").addEventListener("click", () => {
  state.configMode = "raw";
  document.getElementById("btnCfgModeRaw").classList.add("active");
  document.getElementById("btnCfgModeRaw").classList.remove("btn-ghost");
  document.getElementById("btnCfgModeVisual").classList.remove("active");
  document.getElementById("btnCfgModeVisual").classList.add("btn-ghost");
  document.getElementById("cfgRawPane").classList.remove("hidden");
  document.getElementById("cfgVisualPane").classList.add("hidden");
});

document.getElementById("btnCfgReset").addEventListener("click", () => {
  state.configDraft = structuredClone(state.configSeed);
  document.getElementById("txtRawToml").value = state.rawTomlSeed;
  populateVisualConfigForm();
  markConfigDirty(false);
  toast("已恢复至未修改状态");
});

document.getElementById("btnCfgSave").addEventListener("click", async () => {
  let saved;
  try {
    if (state.configMode === "raw") {
      const rawToml = document.getElementById("txtRawToml").value;
      saved = await api("/api/webui/config/raw", {
        method: "PUT",
        body: JSON.stringify({ rawToml }),
      });
    } else {
      const c = state.configDraft;
      c.bot.primary_name = document.getElementById("cfPrimaryName").value.trim();
      c.bot.aliases = document
        .getElementById("cfAliases")
        .value.split(/[,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      c.bot.self_qq = document.getElementById("cfSelfQq").value.trim();
      c.bot.owner_qq = document.getElementById("cfOwnerQq").value.trim();

      if (c.codex && c.models.backend) {
        c.models.backend = document.getElementById("cfBackend").value;
        c.codex.model = codexModel.value;
        c.codex.reasoning_effort = codexEffort.value;
        for (const field of codexTaskFields) {
          c.codex[field.modelKey] = field.model.value;
          c.codex[field.effortKey] = field.effort.value;
        }
      }
      c.models.primary_model = document.getElementById("cfPrimaryModel").value;
      c.models.stepdown_model = document.getElementById("cfStepdownModel").value;
      c.models.sleep_model = document.getElementById("cfSleepModel").value;
      c.models.session_pool_max_warm = Number(document.getElementById("cfWarmPool").value);
      c.models.stepdown_5h_threshold = Number(document.getElementById("cfStepdownThr").value);
      c.models.recover_5h_threshold = Number(document.getElementById("cfRecoverThr").value);

      c.limits.private_debounce_ms = Number(document.getElementById("cfPrivDebounce").value);
      c.limits.group_debounce_ms = Number(document.getElementById("cfGrpDebounce").value);
      c.limits.group_max_chars = Number(document.getElementById("cfGrpMaxChars").value);
      c.limits.group_max_bubbles = Number(document.getElementById("cfGrpMaxBubbles").value);
      c.limits.group_max_web_search_per_turn = Number(document.getElementById("cfGrpMaxSearch").value);
      c.limits.group_heavy_tool_cooldown_sec = Number(document.getElementById("cfHeavyCooldown").value);
      c.gate.default_threshold = Number(document.getElementById("cfDefaultGateThr").value);
      c.gate.peer_bot_cooldown_sec = Number(document.getElementById("cfPeerCooldown").value);
      c.gate.peer_bots = document
        .getElementById("cfPeerBots")
        .value.split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      c.gate.p1_merge_ms = Number(document.getElementById("cfP1MergeMs").value) || 1200;
      c.gate.hot_window_sec = Number(document.getElementById("cfHotWindowSec").value) || 240;
      c.gate.hot_debounce_ms = Number(document.getElementById("cfHotDebounceMs").value) || 4500;
      c.gate.defer_hold_ms = Number(document.getElementById("cfDeferHoldMs").value) || 3500;
      c.gate.hot_max_passive_streak = Number(document.getElementById("cfHotMaxStreak").value) || 3;
      c.gate.cold_aggregate_ms = Number(document.getElementById("cfColdAggregateMs").value) || 15000;
      c.gate.cold_cooldown_sec = Number(document.getElementById("cfColdCooldownSec").value) || 0;
      c.gate.ignore_confidence = Number(document.getElementById("cfIgnoreConf").value) || 0.78;
      c.gate.cold_group_enabled = document.getElementById("cfColdEnabled").checked;
      c.gate.ignore_idle_lone_sticker = document.getElementById("cfLoneStickerFast").checked;

      c.grok_sync = c.grok_sync || {};
      if (document.getElementById("cfQuotaWatchEnabled")) {
        c.grok_sync.quota_reset_watch_enabled =
          document.getElementById("cfQuotaWatchEnabled").checked;
        c.grok_sync.quota_reset_peak_enabled =
          document.getElementById("cfQuotaWatchPeakEnabled").checked;
        const rawPeakWin = document.getElementById("cfQuotaWatchPeakWindow").value.trim();
        c.grok_sync.quota_reset_peak_window =
          /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.test(rawPeakWin)
            ? rawPeakWin
            : c.grok_sync.quota_reset_peak_window || "05:00-10:30";
        c.grok_sync.quota_reset_peak_interval_min = Math.min(
          180,
          Math.max(
            2,
            Math.floor(Number(document.getElementById("cfQuotaWatchPeakInterval").value) || 3),
          ),
        );
        c.grok_sync.quota_reset_watch_interval_min = Math.min(
          360,
          Math.max(
            2,
            Math.floor(Number(document.getElementById("cfQuotaWatchInterval").value) || 10),
          ),
        );
        c.grok_sync.quota_reset_dm_owner =
          document.getElementById("cfQuotaWatchDmOwner").checked;
        c.grok_sync.quota_reset_broadcast_groups = Array.isArray(
          c.grok_sync.quota_reset_broadcast_groups,
        )
          ? [...new Set(c.grok_sync.quota_reset_broadcast_groups)].filter((s) => /^\d{4,20}$/.test(s))
          : [];
        c.grok_sync.local_brief_fallback_enabled =
          document.getElementById("cfLocalBriefEnabled").checked;
        const rawTime = document.getElementById("cfLocalBriefTime").value.trim();
        c.grok_sync.local_brief_fallback_time = /^([01]\d|2[0-3]):([0-5]\d)$/.test(rawTime)
          ? rawTime
          : c.grok_sync.local_brief_fallback_time || "08:00";
        c.grok_sync.auto_brief_groups = document
          .getElementById("cfAutoBriefGroups")
          .value.split(/[,，\s]+/)
          .map((s) => s.replace(/\D/g, ""))
          .filter((s) => s.length >= 4);
        if (c.grok_sync.local_brief_fallback_enabled) {
          c.grok_sync.enabled = true;
        }
      }

      if (c.drawing) {
        c.drawing.enabled = document.getElementById("cfDrawEnabled").checked;
        c.drawing.provider = document.getElementById("cfDrawProvider").value;
        c.drawing.group_cooldown_sec = Number(document.getElementById("cfDrawCooldown").value);
        c.drawing.pause_group_on_stepdown = document.getElementById("cfDrawPauseStepdown").checked;
        c.drawing.local_api_url = document.getElementById("cfDrawLocalUrl").value.trim();
        c.drawing.local_model_name = document.getElementById("cfDrawLocalModel").value.trim();
        const sz = Number(document.getElementById("cfDrawLocalSize").value) || 1024;
        // 单独切换后端时，保留 TOML 中单独设置的本地绘图高度。
        if (sz !== c.drawing.local_width) {
          c.drawing.local_width = sz;
          c.drawing.local_height = sz;
        }
        c.drawing.local_steps = Number(document.getElementById("cfDrawLocalSteps").value) || 24;
      }

      c.music = c.music || { enabled: true, group_cooldown_sec: 15 };
      c.music.enabled = document.getElementById("cfMusicEnabled").checked;
      c.music.group_cooldown_sec = Math.max(
        0,
        Number(document.getElementById("cfMusicCooldown").value) || 0,
      );

      c.video_card = c.video_card || {
        enabled: true,
        max_watch_duration_sec: 480,
        max_watch_mb: 20,
      };
      c.video_card.enabled = document.getElementById("cfVideoCardEnabled").checked;
      c.video_card.max_watch_duration_sec = Math.min(
        1800,
        Math.max(30, Number(document.getElementById("cfVideoMaxSec").value) || 480),
      );
      c.video_card.max_watch_mb = Math.min(
        24,
        Math.max(2, Number(document.getElementById("cfVideoMaxMb").value) || 20),
      );

      c.storage = c.storage || { message_retention_days: 0, webui_preserve_recalled_messages: false };
      c.storage.message_retention_days = Math.min(
        3650,
        Math.max(0, Math.floor(Number(document.getElementById("cfMsgRetentionDays")?.value) || 0)),
      );
      if (document.getElementById("cfPreserveRecalled")) {
        c.storage.webui_preserve_recalled_messages = Boolean(
          document.getElementById("cfPreserveRecalled").checked,
        );
      }

      c.search = c.search || { provider: "default", searxng_port: 18794, max_results: 6 };
      if (document.getElementById("cfSearchProvider")) {
        c.search.provider = document.getElementById("cfSearchProvider").value || "default";
        c.search.searxng_port = Math.min(
          65535,
          Math.max(1, Math.floor(Number(document.getElementById("cfSearxngPort").value) || 18794)),
        );
        c.search.max_results = c.search.max_results || 6;
      }

      c.tts = c.tts || {};
      if (document.getElementById("cfTtsEnabled")) {
        c.tts.enabled = document.getElementById("cfTtsEnabled").checked;
        c.tts.provider = document.getElementById("cfTtsProvider").value || "openai_compatible";
        c.tts.api_url =
          document.getElementById("cfTtsApiUrl").value.trim() ||
          "http://127.0.0.1:18793/v1/audio/speech";
        c.tts.model = document.getElementById("cfTtsModel").value.trim() || "qwen3-tts";
        c.tts.voice = document.getElementById("cfTtsVoice").value.trim() || "default";
        c.tts.response_format = c.tts.response_format || "wav";
        c.tts.timeout_ms = c.tts.timeout_ms || 45000;
        c.tts.max_chars = Math.min(
          300,
          Math.max(20, Math.floor(Number(document.getElementById("cfTtsMaxChars").value) || 120)),
        );
        c.tts.group_cooldown_sec = Math.min(
          3600,
          Math.max(0, Math.floor(Number(document.getElementById("cfTtsCooldown").value) || 0)),
        );
        c.tts.api_key_env = document
          .getElementById("cfTtsApiKeyEnv")
          .value.trim()
          .replace(/[^A-Za-z0-9_]/g, "");
      }
      ensureToolsPolicyDraft();

      saved = await api("/api/webui/config/visual", {
        method: "PUT",
        body: JSON.stringify({ config: c }),
      });
    }
  } catch (err) {
    toast(`保存被校验拦截：${err.message}`, true);
    return;
  }
  toast(saved.restartRequired ? "配置已保存，重启守护进程后应用后端变更" : "配置已保存");
  try {
    await loadConfig();
    await loadOverview();
  } catch (err) {
    toast(`保存后刷新失败：${err.message}`, true);
  }
});

document.getElementById("btnSaveMusicCookie").addEventListener("click", async () => {
  const inp = document.getElementById("inpMusicCookie");
  const cookie = inp.value.trim();
  if (!cookie) {
    toast("请先粘贴 y.qq.com Cookie 内容", true);
    return;
  }
  try {
    await api("/api/webui/music/cookie", {
      method: "POST",
      body: JSON.stringify({ cookie }),
    });
    inp.value = "";
    await loadMusicCookieStatus();
    toast("QQ 音乐 Cookie 已加密保存");
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnClearMusicCookie").addEventListener("click", async () => {
  try {
    await api("/api/webui/music/cookie", { method: "DELETE" });
    document.getElementById("inpMusicCookie").value = "";
    await loadMusicCookieStatus();
    toast("已清除 QQ 音乐 Cookie，恢复免登录模式");
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// TAB 4: Persona & 4B Gate Rules
// ---------------------------------------------------------------------------
async function loadPersona() {
  const d = await api("/api/webui/persona");
  document.getElementById("lblPersonaHash").textContent = `hash: ${d.personaHash}`;
  const pTxt = document.getElementById("txtPersonaMd");
  pTxt.value = d.personaText;
  document.getElementById("lblPersonaLen").textContent = `${[...d.personaText].length} 字`;
  document.getElementById("txtAttentionMd").value = d.attentionRulesText;
  document.getElementById("inpDynamicInterests").value = (d.dynamicInterests || []).join(", ");
}

document.getElementById("txtPersonaMd").addEventListener("input", (e) => {
  document.getElementById("lblPersonaLen").textContent = `${[...e.target.value].length} 字`;
});

document.getElementById("btnSavePersona").addEventListener("click", async () => {
  try {
    const personaText = document.getElementById("txtPersonaMd").value;
    const attentionRulesText = document.getElementById("txtAttentionMd").value;
    const dynamicInterests = document
      .getElementById("inpDynamicInterests")
      .value.split(/[,，、]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const r = await api("/api/webui/persona", {
      method: "PUT",
      body: JSON.stringify({ personaText, attentionRulesText, dynamicInterests }),
    });
    document.getElementById("lblPersonaHash").textContent = `hash: ${r.personaHash}`;
    toast("人设卡与 4B 门控规则已实时更新生效");
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// TAB 5: Memory Center & Jargons
// ---------------------------------------------------------------------------
document.querySelectorAll("#memCategoryBar .pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#memCategoryBar .pill").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.memCategory = btn.dataset.cat;
    void loadMemoryList();
  });
});

let memSearchTimer = null;
document.getElementById("inpMemSearch").addEventListener("input", () => {
  clearTimeout(memSearchTimer);
  memSearchTimer = setTimeout(() => void loadMemoryList(), 250);
});

async function loadMemoryList() {
  const q = document.getElementById("inpMemSearch").value.trim();
  const d = await api(
    `/api/webui/memory/list?category=${encodeURIComponent(state.memCategory)}&q=${encodeURIComponent(q)}`,
  );
  const box = document.getElementById("memFileList");
  box.innerHTML = "";
  if (!d.files || d.files.length === 0) {
    box.innerHTML = `<div class="text-muted text-xs">没有匹配的记忆文件</div>`;
    return;
  }
  for (const f of d.files) {
    const item = document.createElement("div");
    item.className = `mem-item${f.relPath === state.memSelectedPath ? " active" : ""}`;
    const t = document.createElement("div");
    t.className = "scope-card-title";
    t.textContent = f.title;
    const sub = document.createElement("div");
    sub.className = "scope-card-sub";
    sub.textContent = `${f.relPath} (${f.sizeBytes}B)`;
    item.append(t, sub);
    item.addEventListener("click", () => openMemoryFile(f.relPath));
    box.appendChild(item);
  }
}

async function openMemoryFile(relPath) {
  state.memSelectedPath = relPath;
  const d = await api(`/api/webui/memory/file?path=${encodeURIComponent(relPath)}`);
  document.getElementById("memEditorPath").textContent = d.path;
  document.getElementById("memEditorHint").textContent = d.path.startsWith("review_pending/")
    ? "待审混合画像：群聊不可读，你可编辑后一键归入公开人物卡或私聊专属抽屉"
    : "编辑完成后点击右上角保存即可原子写盘";

  const txt = document.getElementById("txtMemContent");
  txt.disabled = false;
  txt.value = d.content;
  document.getElementById("btnSaveMem").disabled = false;
  document.getElementById("btnDeleteMem").disabled = false;

  const isPending = d.path.startsWith("review_pending/");
  document.getElementById("btnPromotePublic").classList.toggle("hidden", !isPending);
  document.getElementById("btnPromotePrivate").classList.toggle("hidden", !isPending);
  await loadMemoryList();
}

document.getElementById("btnNewMemFile").addEventListener("click", async () => {
  const rel = prompt(
    "请输入相对于 memory/ 的新建 .md 路径（例如 public/people/100001.md 或 public/groups/200001.md）：",
    "public/people/",
  );
  if (!rel || !rel.trim()) return;
  try {
    await api("/api/webui/memory/file", {
      method: "PUT",
      body: JSON.stringify({ path: rel.trim(), content: `# 新建记忆 (${rel.trim()})\n\n- ` }),
    });
    await openMemoryFile(rel.trim());
    toast("已创建记忆文件");
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnSaveMem").addEventListener("click", async () => {
  if (!state.memSelectedPath) return;
  try {
    const content = document.getElementById("txtMemContent").value;
    await api("/api/webui/memory/file", {
      method: "PUT",
      body: JSON.stringify({ path: state.memSelectedPath, content }),
    });
    toast(`已保存 ${state.memSelectedPath}`);
    await loadMemoryList();
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnDeleteMem").addEventListener("click", async () => {
  if (!state.memSelectedPath) return;
  if (!confirm(`确认永久删除记忆文件 ${state.memSelectedPath} 吗？`)) return;
  try {
    await api(`/api/webui/memory/file?path=${encodeURIComponent(state.memSelectedPath)}`, {
      method: "DELETE",
    });
    toast(`已删除 ${state.memSelectedPath}`);
    state.memSelectedPath = "";
    document.getElementById("txtMemContent").value = "";
    document.getElementById("txtMemContent").disabled = true;
    document.getElementById("btnSaveMem").disabled = true;
    document.getElementById("btnDeleteMem").disabled = true;
    await loadMemoryList();
  } catch (err) {
    toast(err.message, true);
  }
});

async function promotePending(target) {
  if (!state.memSelectedPath.startsWith("review_pending/")) return;
  const qq = state.memSelectedPath.replace("review_pending/", "").replace(".md", "");
  try {
    // 先保存当前编辑器改动再迁移
    await api("/api/webui/memory/file", {
      method: "PUT",
      body: JSON.stringify({
        path: state.memSelectedPath,
        content: document.getElementById("txtMemContent").value,
      }),
    });
    const r = await api("/api/webui/memory/promote-pending", {
      method: "POST",
      body: JSON.stringify({ qq, target }),
    });
    toast(`已归入 ${r.promotedTo}`);
    state.memSelectedPath = "";
    await loadMemoryList();
  } catch (err) {
    toast(err.message, true);
  }
}

document.getElementById("btnPromotePublic").addEventListener("click", () => promotePending("public"));
document.getElementById("btnPromotePrivate").addEventListener("click", () => promotePending("private"));

let lastHygieneReport = null;
document.getElementById("btnScanMemNoise").addEventListener("click", async () => {
  try {
    const r = await api("/api/webui/memory/hygiene");
    lastHygieneReport = r;
    const panel = document.getElementById("memHygienePanel");
    const listBox = document.getElementById("memHygieneList");
    const summaryEl = document.getElementById("memHygieneSummary");
    listBox.innerHTML = "";
    if (!r.files || r.files.length === 0) {
      panel.classList.add("hidden");
      toast(`已扫描 ${r.scannedFiles || 0} 个记忆文件，未发现施工流水噪音！`);
      return;
    }
    summaryEl.textContent = `扫描 ${r.scannedFiles} 个记忆抽屉，发现 ${r.files.length} 个文件共 ${r.totalCandidates} 行疑似施工流水噪音`;
    for (const fileItem of r.files) {
      for (const cand of fileItem.candidates) {
        const row = document.createElement("label");
        row.style.display = "flex";
        row.style.alignItems = "flex-start";
        row.style.gap = "6px";
        row.style.padding = "4px 0";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = true;
        cb.dataset.relPath = fileItem.relPath;
        cb.dataset.revision = fileItem.revision;
        cb.dataset.lineNumber = String(cand.lineNumber);
        const span = document.createElement("span");
        span.textContent = `[${fileItem.relPath}:${cand.lineNumber}] ${cand.text}`;
        row.append(cb, span);
        listBox.appendChild(row);
      }
    }
    panel.classList.remove("hidden");
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnCloseMemHygiene").addEventListener("click", () => {
  document.getElementById("memHygienePanel").classList.add("hidden");
});

document.getElementById("btnApplyMemHygiene").addEventListener("click", async () => {
  if (!lastHygieneReport) return;
  const boxes = [...document.querySelectorAll("#memHygieneList input[type='checkbox']:checked")];
  if (boxes.length === 0) {
    toast("请至少勾选一行需要清理的流水记录", true);
    return;
  }
  const byFile = new Map();
  for (const cb of boxes) {
    const relPath = cb.dataset.relPath;
    const revision = cb.dataset.revision;
    const ln = Number(cb.dataset.lineNumber);
    if (!byFile.has(relPath)) {
      byFile.set(relPath, { relPath, revision, lineNumbers: [] });
    }
    byFile.get(relPath).lineNumbers.push(ln);
  }
  try {
    const res = await api("/api/webui/memory/hygiene", {
      method: "POST",
      body: JSON.stringify({ items: [...byFile.values()] }),
    });
    document.getElementById("memHygienePanel").classList.add("hidden");
    toast(`已自动备份并清理 ${res.cleanedFiles} 个文件中的 ${res.removedLines} 行流水噪音`);
    await loadMemoryList();
    if (state.memSelectedPath && byFile.has(state.memSelectedPath)) {
      await openMemoryFile(state.memSelectedPath);
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// TAB 6: Stickers Visual Gallery
// ---------------------------------------------------------------------------
async function loadStickers() {
  const q = document.getElementById("inpStickerSearch").value.trim();
  const filter = document.getElementById("selStickerFilter").value;
  const sort = document.getElementById("selStickerSort").value;
  const d = await api(
    `/api/webui/stickers?q=${encodeURIComponent(q)}&filter=${filter}&sort=${sort}&page=${state.stickerPage}&pageSize=48`,
  );

  state.stickerTotalPages = Math.max(1, Math.ceil(d.filteredTotal / d.pageSize));
  const scopedCnt = d.summary.totalScoped ?? 0;
  const favCnt = d.summary.totalFavorite ?? 0;
  document.getElementById("lblStickerSummary").textContent =
    `筛选 ${d.filteredTotal} 张（总库 ${d.summary.totalAll} / ⭐收藏 ${favCnt} / 🔒群专属 ${scopedCnt} / 限制级 ${d.summary.totalNsfw}）`;
  document.getElementById("lblStickerPage").textContent =
    `${d.page} / ${state.stickerTotalPages}`;

  const grid = document.getElementById("stickerGrid");
  grid.innerHTML = "";
  for (const s of d.items) {
    const card = document.createElement("div");
    card.className = `sticker-card${state.selectedSticker?.md5 === s.md5 ? " active" : ""}`;
    const img = document.createElement("img");
    img.className = "sticker-thumb";
    img.loading = "lazy";
    img.src = `/api/webui/stickers/image/${s.md5}?csrf=${encodeURIComponent(CSRF_TOKEN)}`;
    img.alt = s.emotion_tags;

    const tags = document.createElement("div");
    tags.className = "sticker-tags";
    const badges = [
      s.enabled === 0 ? "🚫" : "",
      s.is_favorite ? "⭐" : "",
      s.source_scope && s.source_scope !== "global" ? "🔒" : "",
      s.is_nsfw ? "🔞" : "",
    ]
      .filter(Boolean)
      .join("");
    tags.textContent = `${badges ? badges + " " : ""}${s.emotion_tags || s.content_tags || s.md5.slice(0, 8)}`;

    card.append(img, tags);
    card.addEventListener("click", () => inspectSticker(s));
    grid.appendChild(card);
  }
}

function inspectSticker(s) {
  state.selectedSticker = s;
  document.getElementById("stickerInspectorEmpty").classList.add("hidden");
  document.getElementById("stickerInspectorBody").classList.remove("hidden");
  document.getElementById("imgStickerLarge").src =
    `/api/webui/stickers/image/${s.md5}?csrf=${encodeURIComponent(CSRF_TOKEN)}`;
  const scopeDesc =
    !s.source_scope || s.source_scope === "global"
      ? "🌐 全局通用"
      : `🔒 仅限来源会话 (${s.source_scope})`;
  document.getElementById("lblStickerMd5").textContent =
    `MD5: ${s.md5} | 发送: ${s.use_count} 次 | ${scopeDesc}`;
  document.getElementById("inpStkEmotion").value = s.emotion_tags || "";
  document.getElementById("txtStkContent").value = s.content_tags || "";
  document.getElementById("chkStkNsfw").checked = Boolean(s.is_nsfw);
  document.getElementById("chkStkFavorite").checked = Boolean(s.is_favorite);
  document.getElementById("chkStkEnabled").checked = s.enabled !== 0;
  const isGlobal = !s.source_scope || s.source_scope === "global";
  const chkGlobal = document.getElementById("chkStkGlobal");
  chkGlobal.checked = isGlobal;
  chkGlobal.disabled = isGlobal;
  document.getElementById("lblStkScopeHint").textContent = isGlobal
    ? "🌐 当前为全局共享表情包（所有会话可用）"
    : `🌐 升级为全局共享（当前仅限 ${s.source_scope} 可用）`;
}

document.getElementById("btnStickerSearch").addEventListener("click", () => {
  state.stickerPage = 1;
  void loadStickers();
});
document.getElementById("inpStickerSearch").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    state.stickerPage = 1;
    void loadStickers();
  }
});
document.getElementById("selStickerFilter").addEventListener("change", () => {
  state.stickerPage = 1;
  void loadStickers();
});
document.getElementById("selStickerSort").addEventListener("change", () => {
  state.stickerPage = 1;
  void loadStickers();
});
document.getElementById("btnStickerPrev").addEventListener("click", () => {
  if (state.stickerPage > 1) {
    state.stickerPage -= 1;
    void loadStickers();
  }
});
document.getElementById("btnStickerNext").addEventListener("click", () => {
  if (state.stickerPage < state.stickerTotalPages) {
    state.stickerPage += 1;
    void loadStickers();
  }
});

document.getElementById("btnSaveSticker").addEventListener("click", async () => {
  if (!state.selectedSticker) return;
  try {
    const res = await api(`/api/webui/stickers/${state.selectedSticker.md5}`, {
      method: "PUT",
      body: JSON.stringify({
        emotion_tags: document.getElementById("inpStkEmotion").value,
        content_tags: document.getElementById("txtStkContent").value,
        is_nsfw: document.getElementById("chkStkNsfw").checked,
        is_favorite: document.getElementById("chkStkFavorite").checked,
        enabled: document.getElementById("chkStkEnabled").checked,
        is_global: document.getElementById("chkStkGlobal").checked,
        source_scope: state.selectedSticker.source_scope,
      }),
    });
    if (res?.sticker) {
      inspectSticker(res.sticker);
    }
    toast("表情包设置与标签已更新");
    await loadStickers();
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnDeleteSticker").addEventListener("click", async () => {
  if (!state.selectedSticker) return;
  if (!confirm(`确认从表情包库删除 ${state.selectedSticker.md5} 吗？`)) return;
  try {
    await api(`/api/webui/stickers/${state.selectedSticker.md5}`, { method: "DELETE" });
    state.selectedSticker = null;
    document.getElementById("stickerInspectorBody").classList.add("hidden");
    document.getElementById("stickerInspectorEmpty").classList.remove("hidden");
    toast("已删除该表情包");
    await loadStickers();
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// TAB 6B: AI Drawings Gallery & Multi-Tier Fallback Chain
// ---------------------------------------------------------------------------
state.drawingFallbacks = [];

function renderDrawingFallbacksTable() {
  const tbody = document.getElementById("tbodyDrawingFallbacks");
  const countBadge = document.getElementById("lblFallbackCountBadge");
  if (!tbody) return;
  tbody.innerHTML = "";

  const enabledCount = state.drawingFallbacks.filter((f) => f.enabled !== false).length;
  if (countBadge) {
    countBadge.textContent = `${enabledCount} 个启用通道`;
    countBadge.className = enabledCount > 0 ? "tag tag-ok" : "tag tag-warn";
  }

  if (state.drawingFallbacks.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 9;
    td.className = "text-muted text-sm";
    td.textContent = "暂未配置备用生图通道，点击右上角「+ 新增备用 Key」添加 Grok 套餐或第三方生图 API Key";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  state.drawingFallbacks.forEach((item, idx) => {
    const tr = document.createElement("tr");

    const tdOrder = document.createElement("td");
    tdOrder.textContent = `#${idx + 1}`;

    const tdEn = document.createElement("td");
    const chkEn = document.createElement("input");
    chkEn.type = "checkbox";
    chkEn.checked = item.enabled !== false;
    chkEn.addEventListener("change", () => {
      item.enabled = chkEn.checked;
      renderDrawingFallbacksTable();
    });
    tdEn.appendChild(chkEn);

    const tdName = document.createElement("td");
    const inpName = document.createElement("input");
    inpName.type = "text";
    inpName.className = "input input-sm";
    inpName.value = item.name || "";
    inpName.placeholder = "如 Grok套餐 / DogeAPI";
    inpName.addEventListener("input", () => {
      item.name = inpName.value;
    });
    tdName.appendChild(inpName);

    const tdProto = document.createElement("td");
    const selProto = document.createElement("select");
    selProto.className = "input input-sm";
    for (const [val, label] of [
      ["grok_cli", "Grok 官方 CLI 直连 (免反代)"],
      ["openai_auto", "OpenAI 自动 (Images+Chat)"],
      ["openai_images", "OpenAI Images (/images/*)"],
      ["openai_chat", "OpenAI Chat 生图"],
      ["gemini_native", "Google Gemini 官方"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      if ((item.protocol || "openai_auto") === val) opt.selected = true;
      selProto.appendChild(opt);
    }
    selProto.addEventListener("change", () => {
      item.protocol = selProto.value;
      if (item.protocol === "grok_cli") {
        if (!item.baseUrl || item.baseUrl.startsWith("http")) item.baseUrl = "grok://cli";
        if (!item.model || !item.model.startsWith("grok-")) item.model = "grok-4.7-build-fast";
      }
      renderDrawingFallbacksTable();
    });
    tdProto.appendChild(selProto);

    const tdUrl = document.createElement("td");
    const inpUrl = document.createElement("input");
    inpUrl.type = "text";
    inpUrl.className = "input input-sm";
    inpUrl.value = item.baseUrl || "";
    inpUrl.placeholder = item.protocol === "grok_cli" ? "grok://cli" : "https://api.example.com/v1";
    inpUrl.addEventListener("input", () => {
      item.baseUrl = inpUrl.value;
    });
    tdUrl.appendChild(inpUrl);

    const tdModel = document.createElement("td");
    const inpModel = document.createElement("input");
    inpModel.type = "text";
    inpModel.className = "input input-sm";
    inpModel.value = item.model || "";
    inpModel.placeholder = item.protocol === "grok_cli" ? "grok-4.7-build-fast" : "gpt-image-1";
    inpModel.addEventListener("input", () => {
      item.model = inpModel.value;
    });
    tdModel.appendChild(inpModel);

    const tdKey = document.createElement("td");
    const inpKey = document.createElement("input");
    inpKey.type = "password";
    inpKey.className = "input input-sm";
    inpKey.value = item.newApiKey || "";
    inpKey.disabled = item.protocol === "grok_cli";
    inpKey.placeholder =
      item.protocol === "grok_cli"
        ? "免填 (自动复用 grok login 登录态)"
        : item.hasApiKey
          ? `已存: ${item.maskedApiKey} (留空不变)`
          : "粘贴 API Key...";
    inpKey.addEventListener("input", () => {
      item.newApiKey = inpKey.value;
    });
    tdKey.appendChild(inpKey);

    const tdEdit = document.createElement("td");
    const chkEdit = document.createElement("input");
    chkEdit.type = "checkbox";
    chkEdit.checked = item.supportsEdit !== false;
    chkEdit.addEventListener("change", () => {
      item.supportsEdit = chkEdit.checked;
    });
    tdEdit.appendChild(chkEdit);

    const tdOps = document.createElement("td");
    const opsRow = document.createElement("div");
    opsRow.className = "row-gap-8";

    const btnUp = document.createElement("button");
    btnUp.type = "button";
    btnUp.className = "btn btn-ghost btn-xs";
    btnUp.textContent = "↑";
    btnUp.disabled = idx === 0;
    btnUp.addEventListener("click", () => {
      const tmp = state.drawingFallbacks[idx - 1];
      state.drawingFallbacks[idx - 1] = state.drawingFallbacks[idx];
      state.drawingFallbacks[idx] = tmp;
      renderDrawingFallbacksTable();
    });

    const btnDown = document.createElement("button");
    btnDown.type = "button";
    btnDown.className = "btn btn-ghost btn-xs";
    btnDown.textContent = "↓";
    btnDown.disabled = idx === state.drawingFallbacks.length - 1;
    btnDown.addEventListener("click", () => {
      const tmp = state.drawingFallbacks[idx + 1];
      state.drawingFallbacks[idx + 1] = state.drawingFallbacks[idx];
      state.drawingFallbacks[idx] = tmp;
      renderDrawingFallbacksTable();
    });

    const btnTest = document.createElement("button");
    btnTest.type = "button";
    btnTest.className = "btn btn-ghost btn-xs";
    btnTest.textContent = "测通";
    btnTest.title = "测试已保存通道的网关连通性（新增或改了 Key 请先点保存兜底链）";
    btnTest.addEventListener("click", async () => {
      if (!item.id || item._unsaved) {
        toast("请先点击右上角「保存兜底链」后再测试连通性", true);
        return;
      }
      btnTest.disabled = true;
      btnTest.textContent = "...";
      try {
        const res = await api("/api/webui/drawings/fallbacks/test", {
          method: "POST",
          body: JSON.stringify({ id: item.id }),
        });
        if (res.ok) {
          toast(`✓ ${item.name}: ${res.detail}`);
        } else {
          toast(`✗ ${item.name}: ${res.detail}`, true);
        }
      } catch (err) {
        toast(err.message, true);
      } finally {
        btnTest.disabled = false;
        btnTest.textContent = "测通";
      }
    });

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "btn btn-danger btn-xs";
    btnDel.textContent = "删";
    btnDel.addEventListener("click", () => {
      state.drawingFallbacks.splice(idx, 1);
      renderDrawingFallbacksTable();
    });

    opsRow.append(btnUp, btnDown, btnTest, btnDel);
    tdOps.appendChild(opsRow);

    tr.append(tdOrder, tdEn, tdName, tdProto, tdUrl, tdModel, tdKey, tdEdit, tdOps);
    tbody.appendChild(tr);
  });
}

document.getElementById("btnAddFallbackRow")?.addEventListener("click", () => {
  state.drawingFallbacks.push({
    id: `fb_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
    name: "新增备用 Key",
    enabled: true,
    protocol: "openai_auto",
    baseUrl: "https://api.openai.com/v1",
    hasApiKey: false,
    maskedApiKey: "",
    newApiKey: "",
    model: "gpt-image-1",
    size: "1024x1024",
    supportsEdit: true,
    timeoutSec: 120,
    _unsaved: true,
  });
  renderDrawingFallbacksTable();
});

document.getElementById("btnSaveFallbacks")?.addEventListener("click", async () => {
  try {
    const entries = state.drawingFallbacks.map((f) => ({
      id: f.id,
      name: (f.name || "").trim(),
      enabled: f.enabled !== false,
      protocol: f.protocol || "openai_auto",
      baseUrl: (f.baseUrl || "").trim(),
      apiKey: f.newApiKey && f.newApiKey.trim() ? f.newApiKey.trim() : "__KEEP__",
      model: (f.model || "").trim(),
      size: f.size || "1024x1024",
      supportsEdit: f.supportsEdit !== false,
      timeoutSec: f.timeoutSec || 120,
    }));
    const res = await api("/api/webui/drawings/fallbacks", {
      method: "PUT",
      body: JSON.stringify({ entries }),
    });
    state.drawingFallbacks = (res.fallbacks || []).map((f) => ({ ...f, newApiKey: "" }));
    renderDrawingFallbacksTable();
    toast("生图兜底链已加密保存并立即生效");
  } catch (err) {
    toast(err.message, true);
  }
});

async function loadDrawings() {
  const d = await api("/api/webui/drawings");
  state.drawingFallbacks = (d.fallbacks || []).map((f) => ({ ...f, newApiKey: "" }));
  renderDrawingFallbacksTable();

  const badge = document.getElementById("lblDrawEngineBadge");
  const st = d.backendStatus;
  const isCodex = d.backend === "codex";
  document.getElementById("drawingRouteNote").textContent = isCodex
    ? "Codex 仅使用 Grok CLI 或本地绘图。外部备用 Key 设置会保留，供切回 Antigravity 后使用。"
    : "在「群聊策略与配置」中选择 Grok CLI、Antigravity 内置生图或本地绘图，并在下方管理备用通道。";
  const fbEnabledCount = state.drawingFallbacks.filter((f) => f.enabled !== false).length;
  if (!d.drawingConfig.enabled) {
    badge.textContent = "全局绘画已关闭";
    badge.className = "tag tag-warn";
  } else if (isCodex && !st.isLocal) {
    const hasGrok = state.drawingFallbacks.some(f => f.protocol === "grok_cli" && f.enabled !== false);
    badge.textContent = hasGrok ? "Codex · Grok CLI" : "Codex · 未启用 Grok CLI";
    badge.className = hasGrok ? "tag" : "tag tag-warn";
  } else if (!st.isLocal) {
    if (d.drawingConfig.provider === "grok_first") {
      badge.textContent = "当前顺序：#1 Grok 套餐直连优先 → #2 反重力内置 → #3 外部备用 Key";
    } else {
      badge.textContent =
        fbEnabledCount > 0
          ? `当前顺序：#1 反重力内置优先 + ${fbEnabledCount} 级自动兜底链在线`
          : "当前引擎：路线 A · Google AI Ultra 内置生图/改图 (在线)";
    }
    badge.className = "tag tag-ok";
  } else {
    badge.textContent = `当前引擎：路线 B · ${st.provider} (${st.healthy ? "本地接口在线" : "本地接口未启动"})`;
    badge.className = `tag ${st.healthy ? "tag-ok" : "tag-warn"}`;
  }

  const grid = document.getElementById("drawingGalleryGrid");
  grid.innerHTML = "";
  if (!d.items || d.items.length === 0) {
    grid.innerHTML = `<div class="text-muted text-sm">暂无 AI 绘画作品记录（在私聊或群里让机器人“帮我画一张...”后，生成的作品会自动展示在这里）</div>`;
    return;
  }
  for (const item of d.items) {
    const card = document.createElement("div");
    card.className = "sticker-card";
    const img = document.createElement("img");
    img.className = "sticker-thumb";
    img.style.height = "140px";
    img.loading = "lazy";
    img.src = `/api/webui/drawings/image/${encodeURIComponent(item.gen_id)}?csrf=${encodeURIComponent(CSRF_TOKEN)}`;
    img.alt = item.prompt;

    const meta = document.createElement("div");
    meta.className = "sticker-tags";
    meta.title = `[${item.provider}] ${item.prompt}`;
    const provBadge =
      item.provider && item.provider.startsWith("fallback:")
        ? `[兜底:${item.provider.slice("fallback:".length)}] `
        : "";
    meta.textContent = `${provBadge}[${item.scope_key}] ${item.prompt || item.provider}`;

    card.append(img, meta);
    card.addEventListener("click", () => {
      window.open(img.src, "_blank");
    });
    grid.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// TAB 7: Grok Tunnel, Morning News & Alarms
// ---------------------------------------------------------------------------
async function loadOps() {
  const d = await api("/api/webui/ops");
  document.getElementById("inpTunnelMcpUrl").value =
    d.grok.mode === "local_cli"
      ? `纯本机 Grok CLI 直出模式（每天 ${d.grok.localBriefTime || "08:00"} 播报简略早报，已停用公网隧道）`
      : d.grok.mcpUrl || "隧道未在线或固定域名模式";
  const qwEl = document.getElementById("lblOpsQuotaWatchStatus");
  if (qwEl) {
    const qw = d.grok.quotaWatch;
    if (!qw) {
      qwEl.textContent = "X 额度重置盯梢：未读取到状态";
    } else {
      const schedDesc =
        qw.peakEnabled !== false
          ? `${qw.peakWindow || "05:00-10:30"} 每 ${qw.peakIntervalMin || 3}m / 其余时段每 ${qw.offPeakIntervalMin || 10}m（当前生效: 每 ${qw.intervalMin}m${qw.inPeakWindow ? " · 早高峰加密中" : ""}）`
          : `每 ${qw.intervalMin || 10} 分钟`;
      const parts = [
        qw.enabled
          ? `🟢 X 额度重置分时盯梢已开启 [${schedDesc}]`
          : "⚪ X 额度重置盯梢已关闭",
        qw.lastCheckMs > 0 ? `最近巡检: ${fmtTime(qw.lastCheckMs)}` : "最近巡检: 待首次执行",
        qw.lastHitMs > 0 ? `最近捕获: ${fmtTime(qw.lastHitMs)} (${qw.lastSummary})` : "",
        qw.backoffUntilMs > 0 ? `限流退避至: ${fmtTime(qw.backoffUntilMs)}` : "",
        qw.lastError ? `上次异常: ${qw.lastError}` : "",
      ].filter(Boolean);
      qwEl.textContent = parts.join(" · ");
    }
  }
  const opsGrpBox = document.getElementById("opsQuotaWatchGroupSwitches");
  if (opsGrpBox) {
    opsGrpBox.replaceChildren();
    const qw = d.grok.quotaWatch || { dmOwner: true, broadcastGroups: [] };
    const dmLbl = document.createElement("label");
    dmLbl.className = "checkbox-row text-xs";
    dmLbl.style.marginRight = "14px";
    const dmChk = document.createElement("input");
    dmChk.type = "checkbox";
    dmChk.checked = qw.dmOwner !== false;
    dmChk.addEventListener("change", async () => {
      try {
        await api("/api/webui/actions/toggle-quota-reset-watch", {
          method: "POST",
          body: JSON.stringify({ dmOwner: dmChk.checked }),
        });
        toast(dmChk.checked ? "已开启私聊通知主人" : "已关闭私聊通知主人");
        await loadOps();
        void loadOverview();
      } catch (err) {
        dmChk.checked = !dmChk.checked;
        toast(err.message, true);
      }
    });
    const dmSpan = document.createElement("span");
    dmSpan.textContent = "👤 私聊通知主人";
    dmLbl.append(dmChk, dmSpan);
    opsGrpBox.appendChild(dmLbl);

    for (const grp of d.grok.groups || []) {
      const lbl = document.createElement("label");
      lbl.className = "checkbox-row text-xs";
      lbl.style.marginRight = "14px";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = Boolean(grp.enabled);
      chk.addEventListener("change", async () => {
        const nextVal = chk.checked;
        try {
          await api("/api/webui/actions/toggle-quota-reset-watch", {
            method: "POST",
            body: JSON.stringify({ groupId: grp.groupId, groupEnabled: nextVal }),
          });
          if (state.configDraft && state.configDraft.grok_sync) {
            setGroupQuotaBroadcastDraft(grp.groupId, nextVal);
            renderGroupPolicyTable();
          }
          const labelName = grp.name ? `${grp.name} (${grp.groupId})` : grp.groupId;
          toast(
            nextVal
              ? `已开启群 ${labelName} 的额度重置播报`
              : `已关闭群 ${labelName} 的额度重置播报`,
          );
          await loadOps();
          void loadOverview();
        } catch (err) {
          chk.checked = !nextVal;
          toast(err.message, true);
        }
      });
      const sp = document.createElement("span");
      const title = grp.name ? `${grp.name} (${grp.groupId})` : grp.groupId;
      sp.textContent = grp.silent ? `${title} [静默群]` : title;
      lbl.append(chk, sp);
      opsGrpBox.appendChild(lbl);
    }
  }
  document.getElementById("preTodayDigest").textContent =
    d.grok.todayDigest || d.grok.todayIndex || "今日暂无热讯记录";
  document.getElementById("preDaemonLog").textContent = d.logTail || "暂无日志";

  const aBox = document.getElementById("alarmsListBox");
  aBox.innerHTML = "";
  if (!d.alarms || d.alarms.length === 0) {
    aBox.innerHTML = `<div class="text-muted text-sm">当前没有待触发的定时闹钟</div>`;
  } else {
    for (const a of d.alarms) {
      const row = document.createElement("div");
      row.className = "toolbar-card mt-8";
      const info = document.createElement("div");
      let repeatTag = "";
      if (a.repeat_rule) {
        try {
          const r = JSON.parse(a.repeat_rule);
          if (r.kind === "daily") repeatTag = ` [每天 ${r.time}]`;
          else if (r.kind === "weekly") repeatTag = ` [每周(${(r.weekdays || []).join(",")}) ${r.time}]`;
          else if (r.kind === "interval") repeatTag = ` [每${r.everyMinutes}分钟]`;
        } catch {}
      }
      info.textContent = `[${a.scope_key}]${repeatTag} ${fmtTime(a.fire_at_ms)} — ${a.note}`;
      const btn = document.createElement("button");
      btn.className = "btn btn-danger btn-xs";
      btn.textContent = "取消";
      btn.addEventListener("click", async () => {
        await api(`/api/webui/ops/alarms/${encodeURIComponent(a.alarm_id)}`, {
          method: "DELETE",
        });
        toast("闹钟已取消");
        await loadOps();
      });
      row.append(info, btn);
      aBox.appendChild(row);
    }
  }

  // 待审批好友申请与入群邀请
  const sBox = document.getElementById("socialRequestsBox");
  if (sBox) {
    sBox.replaceChildren();
    const reqs = d.socialRequests || [];
    if (reqs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "text-muted text-sm";
      empty.textContent = "当前没有待处理的好友申请或入群邀请";
      sBox.appendChild(empty);
    } else {
      for (const r of reqs) {
        const row = document.createElement("div");
        row.className = "alarm-item";
        const info = document.createElement("div");
        const label =
          r.kind === "friend"
            ? `[好友申请 #${r.req_id}] QQ ${r.user_id}`
            : `[入群邀请 #${r.req_id}] 群 ${r.group_id} (邀请人 ${r.user_id})`;
        const cmt = r.comment ? ` · 附言: "${r.comment}"` : "";
        info.textContent = `${label} · ${fmtTime(r.created_ms)}${cmt}`;

        const actions = document.createElement("div");
        actions.className = "row-gap-8";

        const approveBtn = document.createElement("button");
        approveBtn.className = "btn btn-primary btn-xs";
        approveBtn.textContent = "同意";
        approveBtn.addEventListener("click", async () => {
          try {
            const res = await api("/api/webui/ops/social-requests/handle", {
              method: "POST",
              body: JSON.stringify({ reqId: r.req_id, approve: true }),
            });
            toast(res.message || "已同意申请");
            await loadOps();
          } catch (err) {
            toast(err.message, true);
          }
        });

        const rejectBtn = document.createElement("button");
        rejectBtn.className = "btn btn-danger btn-xs";
        rejectBtn.textContent = "拒绝";
        rejectBtn.addEventListener("click", async () => {
          try {
            const res = await api("/api/webui/ops/social-requests/handle", {
              method: "POST",
              body: JSON.stringify({ reqId: r.req_id, approve: false }),
            });
            toast(res.message || "已拒绝申请");
            await loadOps();
          } catch (err) {
            toast(err.message, true);
          }
        });

        actions.append(approveBtn, rejectBtn);
        row.append(info, actions);
        sBox.appendChild(row);
      }
    }
  }

  // 受控热插拔扩展
  const extBox = document.getElementById("extensionsListBox");
  if (extBox) {
    extBox.replaceChildren();
    const exts = d.extensions || [];
    if (exts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "text-muted text-sm";
      empty.textContent = "extensions/ 目录当前暂无自定义扩展（放入插件子目录即可免重启自动挂载）";
      extBox.appendChild(empty);
    } else {
      for (const ext of exts) {
        const row = document.createElement("div");
        row.className = "alarm-item";
        const info = document.createElement("div");
        const toolsLabel =
          ext.toolNames && ext.toolNames.length > 0 ? `工具: ${ext.toolNames.join(", ")}` : "无工具";
        const accessLabel = ext.access === "owner_only" ? "仅主人私聊" : "全会话沙箱";
        info.textContent = `${ext.name} (${ext.id}) [${accessLabel}] · ${ext.error ? `错误: ${ext.error}` : toolsLabel}`;
        const badge = document.createElement("span");
        badge.className = `tag ${ext.enabled && !ext.error ? "tag-ok" : "tag-warn"}`;
        badge.textContent = ext.error ? "异常" : ext.enabled ? "已挂载" : "已停用";
        row.append(info, badge);
        extBox.appendChild(row);
      }
    }
  }
}

document.getElementById("btnCopyTunnelUrl").addEventListener("click", async () => {
  const val = document.getElementById("inpTunnelMcpUrl").value;
  await navigator.clipboard.writeText(val);
  toast("已复制 MCP 隧道地址到剪贴板");
});

document.getElementById("btnForceSyncGrok").addEventListener("click", async () => {
  try {
    await api("/api/webui/ops/sync-grok", { method: "POST" });
    await loadOps();
    toast("已重新同步 feed.json 热讯");
  } catch (err) {
    toast(err.message, true);
  }
});

document.getElementById("btnCheckQuotaResetNow")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "正在巡检 X…";
  try {
    const res = await api("/api/webui/ops/check-quota-reset", { method: "POST" });
    await loadOps();
    if (res.error) {
      toast(`巡检异常：${res.error}`, true);
    } else if (res.hitCount > 0) {
      toast(`捕获 ${res.hitCount} 条新官方额度重置动态并已发送播报！`);
    } else {
      toast("巡检完成：暂无新的反重力 / GPT 额度重置推文");
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "立即巡检额度重置";
  }
});

document.getElementById("btnReloadExtensions")?.addEventListener("click", async () => {
  try {
    const r = await api("/api/webui/ops/extensions/reload", { method: "POST" });
    await loadOps();
    toast(`已热重载扩展目录（共 ${(r.extensions || []).length} 个扩展）`);
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// Graceful Daemon Hot-Restart Modal (In-Flight Work Audit + instanceId Polling)
// ---------------------------------------------------------------------------
function formatInFlightWorkSummary(w) {
  if (!w) return "当前状态：未读取到队列指标";
  const busyItems = [
    w.activeScopes > 0 ? `执行中主聊 ${w.activeScopes} 项` : "",
    w.pendingScopes > 0 ? `防抖排队批次 ${w.pendingScopes} 项` : "",
    w.pendingCallbacks > 0 ? `待回传分身回调 ${w.pendingCallbacks} 项` : "",
    w.heavyTasks > 0 ? `运行/排队重活分身 ${w.heavyTasks} 项` : "",
    w.codexTasks > 0 ? `Codex 异步任务 ${w.codexTasks} 项` : "",
    w.browserGameActive ? "活跃网页游戏 1 场" : "",
  ].filter(Boolean);
  return busyItems.length > 0
    ? `⚠️ 当前有在途工作：${busyItems.join("、")}（立即重启可能中断在途轮次，建议等空闲后再点确认）。`
    : "✅ 当前所有会话与后台分身均处于空闲状态，可零损平滑热重启。";
}

async function pollUntilNewInstanceOnline(previousInstanceId) {
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 450));
    try {
      const resp = await fetch("/health", {
        cache: "no-store",
        signal: AbortSignal.timeout(2000),
      });
      if (!resp.ok) continue;
      const h = await resp.json();
      if (h && h.ok && h.instanceId && h.instanceId !== previousInstanceId) {
        return h.instanceId;
      }
    } catch {
      // Listener briefly offline while restarting
    }
  }
  throw new Error("等待新实例上线超时（35 秒），请手动刷新页面或检查本地服务状态。");
}

const restartModal = document.getElementById("restartModal");
const btnOpenRestartModal = document.getElementById("btnOpenRestartModal");
const btnCancelRestart = document.getElementById("btnCancelRestart");
const btnConfirmRestart = document.getElementById("btnConfirmRestart");

btnOpenRestartModal?.addEventListener("click", async () => {
  if (state.restartBusy) return;
  try {
    await loadOverview();
  } catch {}
  document.getElementById("lblRestartInstanceTag").textContent = state.instanceId
    ? `#${state.instanceId.slice(0, 8)}`
    : "local";
  document.getElementById("restartWorkSummary").textContent = formatInFlightWorkSummary(
    state.inFlightWork,
  );
  const liveStatus = document.getElementById("restartLiveStatus");
  liveStatus.classList.add("hidden");
  liveStatus.textContent = "";
  restartModal?.classList.remove("hidden");
});

btnCancelRestart?.addEventListener("click", () => {
  if (state.restartBusy) return;
  restartModal?.classList.add("hidden");
});

btnConfirmRestart?.addEventListener("click", async () => {
  if (state.restartBusy || !state.canRestart) return;
  state.restartBusy = true;
  btnConfirmRestart.disabled = true;
  btnCancelRestart.disabled = true;
  const liveStatus = document.getElementById("restartLiveStatus");
  liveStatus.classList.remove("hidden");
  liveStatus.textContent = "正在提交平滑重启指令…";
  try {
    const resp = await fetch("/api/webui/ops/restart", {
      method: "POST",
      headers: {
        "X-BotAgy-Token": CSRF_TOKEN,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status !== 202 || !data.restarting || !data.instanceId) {
      throw new Error(data.error || "服务未确认接受重启请求");
    }
    liveStatus.textContent = "守护进程正在重启，等待新实例上线并握手 OneBot…";
    await pollUntilNewInstanceOnline(data.instanceId);
    liveStatus.textContent = "新实例已就绪，正在刷新控制台…";
    window.location.reload();
  } catch (err) {
    liveStatus.textContent = `重启遇到异常：${err.message}`;
    toast(err.message, true);
    state.restartBusy = false;
    btnConfirmRestart.disabled = false;
    btnCancelRestart.disabled = false;
  }
});

// Init
connectSse();
if (location.hash === "#reviews") switchTab("reviews");
else void refreshCurrentTab();
setInterval(() => {
  if (state.activeTab === "overview") void loadOverview();
}, 15_000);
