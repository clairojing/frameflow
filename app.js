/* FrameFlow · 前端交互逻辑
 *
 * 拍摄方案由真实大语言模型生成。
 * 浏览器只请求本地的 /api/plan，由 server.js 用环境变量里的
 * API Key 调用模型服务，Key 不出现在本文件与浏览器中。
 */

(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);

  const form = $("#plan-form");
  const topicInput = $("#topic");
  const hint = $("#form-hint");
  const generateBtn = $("#generate-btn");
  const result = $("#result");
  const resultEmpty = $("#result-empty");
  const loading = $("#loading");
  const errorBox = $("#result-error");
  const toast = $("#toast");
  const aiStatus = $("#ai-status");

  let currentPlan = null;
  let currentMeta = null;
  let busy = false;

  /* ---------------- 提示与状态 ---------------- */

  function setHint(text, isError) {
    hint.textContent = text;
    hint.classList.toggle("is-error", !!isError);
  }

  let toastTimer = null;
  function showToast(text) {
    toast.textContent = text;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
  }

  function setLoading(on) {
    busy = on;
    loading.hidden = !on;
    generateBtn.disabled = on;
    generateBtn.textContent = on ? "AI 生成中…" : "生成拍摄方案";
    if (on) {
      result.hidden = true;
      resultEmpty.hidden = true;
      errorBox.hidden = true;
    }
  }

  function showError(title, message) {
    $("#error-k").textContent = title;
    $("#error-m").textContent = message;
    errorBox.hidden = false;
    result.hidden = true;
    resultEmpty.hidden = true;
  }

  function setAiStatus(state, text) {
    aiStatus.textContent = text;
    aiStatus.className = "badge badge-" + state;
  }

  // 页面加载时确认服务端 AI 配置状态，不做任何假装成功的展示
  async function checkAiConfig() {
    try {
      const res = await fetch("/api/config");
      const data = await res.json();
      if (data.aiConfigured) {
        setAiStatus("ok", "已接入大模型：" + data.model + "（真实生成）");
      } else {
        setAiStatus("warn", data.reason || "尚未配置 API Key：请在 .env 填写 LLM_API_KEY=方舟API Key 与 LLM_MODEL，然后重新运行 node server.js");
      }
    } catch (e) {
      setAiStatus("err", "无法连接本地服务，请确认已运行 node server.js 并用 http://localhost:8000 访问");
    }
  }

  /* ---------------- 渲染 ---------------- */

  const FIELD_LABELS = [
    ["shot_size", "景别"],
    ["composition", "构图"],
    ["action", "人物动作"],
    ["light", "光线建议"]
  ];

  function renderPlan(plan, meta) {
    currentPlan = plan;
    currentMeta = meta;

    $("#r-style").textContent = "风格 / " + meta.style;
    $("#r-topic").textContent = plan.topic;
    $("#r-sub").textContent = meta.scene
      ? "场景：" + meta.scene + " · 由 " + meta.model + " 生成"
      : "场景由 AI 安排 · 由 " + meta.model + " 生成";

    $("#r-concept").textContent = plan.concept;

    const list = $("#r-shots");
    list.textContent = "";
    plan.shots.forEach((shot) => {
      const li = document.createElement("li");
      li.className = "shot";
      li.dataset.shotIndex = String(shot.index);

      const head = document.createElement("p");
      head.className = "shot-head";
      head.innerHTML = '<span class="shot-no"></span><span class="shot-title"></span>';
      head.querySelector(".shot-no").textContent = "0" + shot.index;
      head.querySelector(".shot-title").textContent = shot.title;
      li.appendChild(head);

      const dl = document.createElement("div");
      dl.className = "shot-fields";
      FIELD_LABELS.forEach(([key, label]) => {
        const item = document.createElement("div");
        item.className = "shot-field";
        const dt = document.createElement("p");
        dt.className = "shot-k";
        dt.textContent = label;
        const dd = document.createElement("p");
        dd.className = "shot-v";
        dd.textContent = shot[key];
        item.appendChild(dt);
        item.appendChild(dd);
        dl.appendChild(item);
      });
      li.appendChild(dl);
      list.appendChild(li);
    });

    const notes = $("#r-notes");
    notes.textContent = "";
    plan.notes.forEach((note) => {
      const li = document.createElement("li");
      li.textContent = note;
      notes.appendChild(li);
    });

    startShotRefs(plan);

    loading.hidden = true;
    errorBox.hidden = true;
    resultEmpty.hidden = true;
    result.hidden = false;
  }

  /* ---------------- 预设灵感选择系统 ----------------
   * 纯前端本地随机，不调用任何 AI 接口；只有点击「生成拍摄方案」才走 /api/plan。 */

  const PRESET_TOPICS = [
    "校园日常", "城市街头", "人物肖像", "自然风景", "静物美食", "情绪故事",
    "毕业瞬间", "雨天故事", "夏日记忆", "独处时刻", "城市夜色", "旅行记录",
    "老街记忆", "青春纪实", "生活细碎", "光影实验"
  ];

  const PRESET_SCENES = [
    "教学楼走廊", "教室窗边", "操场看台", "图书馆", "校园小路", "树荫下",
    "天台", "老街巷口", "城市天桥", "地铁站", "咖啡馆", "便利店",
    "海边", "公园", "自己的房间", "雨后的街道", "夜晚的街角", "建筑楼梯"
  ];

  const STYLE_GROUPS = {
    "胶片与复古": ["日系胶片", "港风复古", "美式复古", "拍立得质感"],
    "电影与叙事": ["电影感", "故事叙事感", "悬疑氛围感", "文艺纪实"],
    "光影与情绪": ["光影极简", "低饱和情绪", "高对比黑白", "梦幻朦胧"],
    "自然与生活": ["自然清新", "日常快照", "森系清冷", "温暖治愈"]
  };
  const PRESET_STYLES = Object.keys(STYLE_GROUPS).reduce((a, g) => a.concat(STYLE_GROUPS[g]), []);

  // /api/plan 的 style 字段只接受 STYLE_GUIDE 的 3 个基础风格名（否则 400），
  // 16 个预设风格在提交时映射到语义最接近的基础风格，真实风格名另并入 scene 文本
  const STYLE_BASE_MAP = {
    "日系胶片": "日系胶片", "拍立得质感": "日系胶片", "日常快照": "日系胶片",
    "低饱和情绪": "日系胶片", "梦幻朦胧": "日系胶片", "森系清冷": "日系胶片",
    "自然清新": "自然清新", "温暖治愈": "自然清新", "光影极简": "自然清新",
    "电影感": "电影感", "港风复古": "电影感", "美式复古": "电影感",
    "故事叙事感": "电影感", "悬疑氛围感": "电影感", "文艺纪实": "电影感",
    "高对比黑白": "电影感"
  };

  // 明显冲突的风格对：换一换批次与随机组合都会尽量避免同时出现
  const STYLE_CONFLICTS = [
    ["高对比黑白", "温暖治愈"],
    ["高对比黑白", "梦幻朦胧"],
    ["悬疑氛围感", "温暖治愈"],
    ["悬疑氛围感", "日常快照"],
    ["森系清冷", "温暖治愈"],
    ["港风复古", "自然清新"]
  ];

  function stylesConflict(a, b) {
    return STYLE_CONFLICTS.some((p) => (p[0] === a && p[1] === b) || (p[0] === b && p[1] === a));
  }

  const PRESET_TIMES = ["清晨", "上午", "正午", "下午", "黄昏", "蓝调时刻", "夜晚", "不限时间"];

  const PRESET_POOLS = {
    topic: PRESET_TOPICS,
    scene: PRESET_SCENES,
    style: PRESET_STYLES,
    time: PRESET_TIMES
  };
  const BATCH_SIZES = { topic: 6, scene: 6, style: 5, time: 4 };

  // 选中状态：主题/时间单选（null=未选），场景 ≤3、风格 ≤2 多选
  const presetSel = { topic: null, scene: [], style: ["日系胶片"], time: null };
  const presetBatch = { topic: [], scene: [], style: [], time: [] };

  function renderPresetBatch(cat, highlight) {
    const box = document.getElementById(cat + "-presets");
    box.textContent = "";
    const sel = cat === "topic" || cat === "time"
      ? (presetSel[cat] ? [presetSel[cat]] : [])
      : presetSel[cat];
    presetBatch[cat].forEach((name) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pchip" + (sel.includes(name) ? " is-on" : "");
      if (highlight && highlight.includes(name)) btn.classList.add("pop");
      btn.textContent = name;
      btn.setAttribute("aria-pressed", sel.includes(name) ? "true" : "false");
      btn.addEventListener("click", () => togglePreset(cat, name));
      box.appendChild(btn);
    });
  }

  function togglePreset(cat, name) {
    if (cat === "topic" || cat === "time") {
      presetSel[cat] = presetSel[cat] === name ? null : name;
    } else {
      const arr = presetSel[cat];
      const idx = arr.indexOf(name);
      const MAX = cat === "scene" ? 3 : 2;
      if (idx >= 0) {
        arr.splice(idx, 1);
      } else if (arr.length >= MAX) {
        showToast(cat === "scene" ? "场景最多选择 3 个" : "风格最多选择 2 个");
        return;
      } else {
        arr.push(name);
      }
    }
    renderPresetBatch(cat);
  }

  // 从候选项中随机取 count 个；风格类优先避开与已选冲突的项，
  // 候选项不足时放宽冲突限制，保证批次数量稳定
  function pickFill(rest, count, cat, pinned) {
    const bag = rest.slice();
    const skipped = [];
    const out = [];
    while (out.length < count && bag.length) {
      const i = Math.floor(Math.random() * bag.length);
      const pick = bag.splice(i, 1)[0];
      if (cat === "style" && pinned.concat(out).some((s) => stylesConflict(s, pick))) {
        skipped.push(pick);
        continue;
      }
      out.push(pick);
    }
    while (out.length < count && skipped.length) {
      const i = Math.floor(Math.random() * skipped.length);
      out.push(skipped.splice(i, 1)[0]);
    }
    return out;
  }

  // 换一换：已选内容固定保留，其余随机补位；最多重试 8 次避免与上一批完全相同
  function shufflePreset(cat) {
    const pool = PRESET_POOLS[cat];
    const size = Math.min(BATCH_SIZES[cat], pool.length);
    const sel = cat === "topic" || cat === "time"
      ? (presetSel[cat] ? [presetSel[cat]] : [])
      : presetSel[cat].slice();
    const rest = pool.filter((n) => !sel.includes(n));
    const current = presetBatch[cat].join("|");
    let batch = sel.concat(pickFill(rest, size - sel.length, cat, sel));
    for (let i = 0; i < 8 && batch.join("|") === current; i++) {
      batch = sel.concat(pickFill(rest, size - sel.length, cat, sel));
    }
    presetBatch[cat] = batch;
    renderPresetBatch(cat);
  }

  function spinAndShuffle(cat) {
    const btn = document.getElementById(cat + "-shuffle");
    btn.classList.remove("spin");
    void btn.offsetWidth;
    btn.classList.add("spin");
    shufflePreset(cat);
  }

  // 让当前批次覆盖所选内容（组合后同步显示），highlight 时给选中项弹出反馈
  function syncBatchWithSelection(cat, highlight) {
    const pool = PRESET_POOLS[cat];
    const size = Math.min(BATCH_SIZES[cat], pool.length);
    const sel = cat === "topic" || cat === "time"
      ? (presetSel[cat] ? [presetSel[cat]] : [])
      : presetSel[cat].slice();
    presetBatch[cat] = sel.concat(pickFill(pool.filter((n) => !sel.includes(n)), size - sel.length, cat, sel));
    renderPresetBatch(cat, highlight ? sel : null);
  }

  // 随机组合一组：1 主题 + 1~2 场景 + 1~2 风格 + 1 时间；
  // 只填入选项、绝不调用 /api/plan；用户已输入的自由主题保留不动
  function comboRandom() {
    const freeTopic = (topicInput.value || "").replace(/\s+/g, " ").trim();
    const topicKept = !!freeTopic;
    if (!freeTopic) {
      presetSel.topic = PRESET_TOPICS[Math.floor(Math.random() * PRESET_TOPICS.length)];
    }
    presetSel.scene = pickFill(PRESET_SCENES, 1 + Math.floor(Math.random() * 2), "scene", []);
    presetSel.style = pickFill(PRESET_STYLES, 1 + Math.floor(Math.random() * 2), "style", []);
    presetSel.time = PRESET_TIMES[Math.floor(Math.random() * PRESET_TIMES.length)];

    ["topic", "scene", "style", "time"].forEach((cat) => syncBatchWithSelection(cat, true));
    if (topicKept) {
      showToast("已保留你输入的拍摄主题，其余选项已随机组合");
    }
  }

  /* ---------------- 请求 ---------------- */

  function readTopic() {
    const free = (topicInput.value || "").replace(/\s+/g, " ").trim();
    const preset = presetSel.topic || "";
    if (free && preset) {
      // 自由输入已包含预设主题时避免重复描述
      return free.indexOf(preset) >= 0 ? free : preset + "，" + free;
    }
    return preset || free;
  }

  function readScene() {
    const parts = presetSel.scene.slice();
    // 后端 style 字段只能传基础风格名，真实风格名与拍摄时间并入场景文本
    const base = readStyle();
    const extraStyles = presetSel.style.filter((s) => s !== base);
    if (extraStyles.length) parts.push("视觉风格：" + extraStyles.join("、"));
    if (presetSel.time && presetSel.time !== "不限时间") {
      parts.push("拍摄时间：" + presetSel.time);
    }
    return parts.join("；");
  }

  function readStyle() {
    // /api/plan 只接受 STYLE_GUIDE 的 3 个基础风格名，16 个预设风格在此映射
    if (!presetSel.style.length) return "日系胶片";
    return STYLE_BASE_MAP[presetSel.style[0]] || "日系胶片";
  }

  function displayStyle() {
    return presetSel.style.length ? presetSel.style.join(" + ") : "日系胶片";
  }

  async function requestPlan() {
    const topic = readTopic();
    const scene = readScene();
    const style = readStyle();
    const styleDisplay = displayStyle();

    if (topic.length < 2) {
      setHint("先写下一个拍摄主题吧，哪怕只是“傍晚的操场”这样一句话。", true);
      topicInput.focus();
      return;
    }
    setHint("");

    setLoading(true);
    loading.scrollIntoView({ behavior: "smooth", block: "nearest" });

    try {
      const res = await fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, scene, style })
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        const code = data.code || "";
        if (code === "NOT_CONFIGURED" || code === "NO_MODEL") {
          setAiStatus("warn", data.error || "请先在 .env 里配置大模型凭据与模型 ID，然后重新运行 node server.js。");
          showError(code === "NO_MODEL" ? "还缺模型 ID" : "还没有配置凭据", data.error || "");
        } else if (code === "BAD_INPUT") {
          setHint(data.error || "输入内容需要调整。", true);
          restoreIdle();
        } else {
          showError("这次没有生成成功", data.error || "服务返回了未知错误（HTTP " + res.status + "）。");
        }
        return;
      }

      renderPlan(data.plan, {
        style: styleDisplay,
        scene: data.scene,
        model: data.model || "大语言模型"
      });
      // 异步加载 NASA 视觉参考：不 await、不阻塞文字方案，失败静默降级
      loadNasaRefs(data.plan.topic, 1);
    } catch (e) {
      showError("连不上本地服务", "请确认在终端里运行着 node server.js，并通过 http://localhost:8000 打开本页。");
    } finally {
      if (busy) setLoading(false);
    }
  }

  function restoreIdle() {
    setLoading(false);
    if (!currentPlan) {
      result.hidden = true;
      resultEmpty.hidden = false;
    } else {
      result.hidden = false;
      resultEmpty.hidden = true;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!busy) requestPlan();
  });

  // 再要一版：同样的输入重新请求模型，内容会真实变化
  $("#regen-btn").addEventListener("click", () => {
    if (!busy) requestPlan();
  });

  $("#copy-btn").addEventListener("click", async () => {
    if (!currentPlan) return;
    const p = currentPlan;
    const m = currentMeta;
    const lines = [
      "【" + p.topic + "】拍摄方案 · " + m.style,
      "场景：" + (m.scene || "由 AI 安排"),
      "",
      "整体创作思路：" + p.concept,
      "",
      "五个分镜："
    ];
    p.shots.forEach((s) => {
      lines.push(
        "",
        s.index + ". " + s.title,
        "   景别：" + s.shot_size,
        "   构图：" + s.composition,
        "   人物动作：" + s.action,
        "   光线建议：" + s.light
      );
    });
    lines.push("", "拍摄注意事项：");
    p.notes.forEach((n, i) => lines.push(i + 1 + ". " + n));
    lines.push("", "（由 FrameFlow 调用 " + m.model + " 生成）");

    const text = lines.join("\n");
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast("方案已复制到剪贴板");
    } catch (e) {
      showToast("复制失败，可以手动选中方案文字");
    }
  });

  $("#clear-btn").addEventListener("click", () => {
    result.hidden = true;
    errorBox.hidden = true;
    loading.hidden = true;
    resultEmpty.hidden = false;
    hideNasaRefs();
    resetShotRefs();
    topicInput.value = "";
    setHint("");
    currentPlan = null;
    currentMeta = null;
    // 预设灵感：清空主题/场景/时间选中（风格沿用原有“默认选中”行为，不清空）
    presetSel.topic = null;
    presetSel.scene = [];
    presetSel.time = null;
    ["topic", "scene", "time"].forEach((cat) => renderPresetBatch(cat));
    topicInput.focus();
  });

  /* ---------------- 功能入口卡片 ---------------- */

  document.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.action;

      if (action === "focus-form") {
        document.getElementById("studio-title").scrollIntoView({ behavior: "smooth", block: "start" });
        setTimeout(() => topicInput.focus(), 350);
        return;
      }

      if (action === "goto-diagnose") {
        document.getElementById("diagnose-title").scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }

      if (action === "goto-nextshot") {
        document.getElementById("nextshot-title").scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    });
  });

  /* ---------------- NASA 视觉参考（Phase B.2 / B.4） ----------------
   * 方案生成成功后异步请求 /api/nasa-ref（每方案一次，limit=3），
   * 「换一批」按钮只向后端取下一页，不重新调用 /api/plan。
   * 任何失败都静默降级，绝不影响文字方案。 */

  const refsWrap = $("#r-refs");
  const refCards = $("#r-ref-cards");
  const refNote = $("#r-ref-note");
  const refsLoading = $("#r-refs-loading");
  const refCtx = $("#r-ref-ctx");
  const refStatus = $("#r-ref-status");
  const refreshBtn = $("#ref-refresh-btn");
  // 请求序号：只有最新方案/最新一次刷新允许更新展示区；
  // 旧请求即使晚返回也被静默丢弃，不会覆盖新方案
  let refReqId = 0;
  const REF_MAX_PAGE = 5; // 与后端 page 钳制上限保持一致
  let refPage = 1;
  let lastRefsTopic = "";

  // 关联说明：按后端 matchedCategory 如实描述参考价值边界，
  // 不把天体背景图说成人像布光示范，也不宣称做过视觉核验
  const REF_CATEGORY_NOTES = {
    stars: "这批影像来自 NASA 星空与银河素材，仅提供星空背景、环境光线与氛围参考，不构成人像或主体布光示范。",
    moon: "这批影像来自 NASA 月球探测素材，提供月面地貌、明暗光线与构图参考。",
    space: "这批影像来自 NASA 深空素材，提供天体细节、空间环境与光线氛围参考。",
    launch: "这批影像来自 NASA 发射与载具素材，提供发射场景、机械细节与光线氛围参考。",
    astronaut: "这批影像来自 NASA 宇航员素材，仅提供服装、构图与场景氛围参考；画面含可识别人物，请注意其权利限制。",
    mars: "这批影像来自 NASA 火星素材，提供地表纹理、色彩与光影层次参考。",
    satellite: "这批影像来自 NASA 卫星对地观测素材，提供大范围俯瞰构图与地表色彩参考。",
    earth: "这批影像来自太空拍摄的地球素材，提供行星尺度构图与明暗交界的光线氛围参考。",
    aerial: "这批影像来自 NASA 俯瞰地表素材，提供俯视视角与地形层次参考。"
  };

  function resetRefUi() {
    refsWrap.hidden = true;
    refsLoading.hidden = true;
    refCards.textContent = "";
    refNote.textContent = "";
    refCtx.textContent = "";
    refCtx.hidden = true;
    refStatus.textContent = "";
    refreshBtn.hidden = true;
    refreshBtn.disabled = false;
  }

  function hideNasaRefs() {
    refReqId++;
    refPage = 1;
    resetRefUi();
  }

  function buildRefCard(ref) {
    const card = document.createElement("figure");
    card.className = "ref-card";

    const imgbox = document.createElement("div");
    imgbox.className = "ref-imgbox";
    const img = document.createElement("img");
    img.alt = "NASA 影像参考图：" + (ref.title || "");
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("load", () => img.classList.add("is-loaded"));
    img.addEventListener("error", () => {
      // 单图失败只移除该卡片；全部失败则隐藏整个区域。
      // 已被替换/清空移除的旧卡片不再参与判断，避免误伤新请求
      if (!card.isConnected) return;
      card.remove();
      if (!refCards.children.length) hideNasaRefs();
    });
    img.src = ref.thumb || ref.image;
    imgbox.appendChild(img);
    card.appendChild(imgbox);

    const cap = document.createElement("figcaption");

    // 标题若就是纯 NASA ID，展示「NASA 影像」，原始编号放辅助信息
    const nasaId = String(ref.pageUrl || "").split("/details/").pop();
    const isIdTitle = !ref.title || ref.title.trim() === nasaId;

    const title = document.createElement("p");
    title.className = "ref-title";
    title.textContent = isIdTitle ? "NASA 影像" : ref.title;
    cap.appendChild(title);

    // C.1 中文辅助标题：仅在服务端翻译成功时存在；英文原题保留在上方
    if (ref.titleZh) {
      const zh = document.createElement("p");
      zh.className = "ref-title-zh";
      zh.textContent = ref.titleZh;
      cap.appendChild(zh);
    }

    const meta = document.createElement("p");
    meta.className = "ref-meta";
    const k = document.createElement("span");
    k.className = "ref-k";
    k.textContent = ref.authorType === "photographer" ? "摄影者" : "来源机构";
    meta.appendChild(k);
    meta.appendChild(document.createTextNode(ref.author || ""));
    if (ref.date) {
      const d = document.createElement("span");
      d.className = "ref-date";
      d.textContent = " · " + ref.date;
      meta.appendChild(d);
    }
    cap.appendChild(meta);

    if (isIdTitle && nasaId) {
      const idp = document.createElement("p");
      idp.className = "ref-id";
      idp.textContent = "素材编号：" + nasaId;
      cap.appendChild(idp);
    }

    // C.1 价值提示：来自 NASA 元数据关键词规则，明确标注依据，不宣称看过画面
    if (ref.valueNote) {
      const v = document.createElement("p");
      v.className = "ref-value";
      v.textContent = "参考价值（依据 NASA 元数据，未核验画面内容）：" + ref.valueNote;
      cap.appendChild(v);
    }

    const lic = document.createElement("p");
    lic.className = "ref-license";
    lic.textContent = ref.license || "";
    cap.appendChild(lic);

    const page = document.createElement("a");
    page.className = "ref-page";
    page.href = ref.pageUrl;
    page.target = "_blank";
    page.rel = "noopener noreferrer";
    page.textContent = "原始作品页 ↗";
    cap.appendChild(page);

    card.appendChild(cap);
    return card;
  }

  function renderNasaRefs(refs, status, category) {
    refCards.textContent = "";
    refs.slice(0, 3).forEach((ref) => refCards.appendChild(buildRefCard(ref)));
    const ctxText = REF_CATEGORY_NOTES[category];
    refCtx.textContent = ctxText || "这批影像来自 NASA 公开影像库，仅提供与题材相关的画面与光线灵感参考。";
    refCtx.hidden = false;
    refNote.textContent =
      "以上参考图来自 NASA 公开影像库，" +
      (status === "visual_verified"
        ? "已通过实际图片内容核验"
        : "仅通过元数据核验（未逐图进行视觉内容核验）") +
      // C.1：本批出现过机器翻译中文标题时，必须声明其辅助性质
      (refs.some((r) => r.titleZh) ? "；中文标题为机器翻译，以英文原题为准" : "") +
      "；仅作拍摄灵感参考，本站展示不构成下载、转载或商业使用授权，具体使用权限以各图原始作品页说明为准。";
    // 有可展示图片才出现「换一批」；已到后端钳制上限则禁用并说明
    refreshBtn.hidden = false;
    if (refPage >= REF_MAX_PAGE) {
      refreshBtn.disabled = true;
      refStatus.textContent = "暂时没有更多参考图";
    } else {
      refreshBtn.disabled = false;
    }
    refsLoading.hidden = true;
    refsWrap.hidden = false;
  }

  async function loadNasaRefs(topic, page) {
    const myId = ++refReqId;
    refPage = page;
    lastRefsTopic = topic;

    if (page === 1) {
      // 新方案：立即隐藏并清空上一版参考（旧卡片回调因 isConnected 检查而失效）
      resetRefUi();
      refsLoading.hidden = false; // 首次加载提示
    } else {
      // 换一批：保留当前图片直到新批次到达，按钮置忙防止连点竞态
      refreshBtn.disabled = true;
      refStatus.textContent = "正在寻找更多参考图…";
    }

    try {
      const res = await fetch("/api/nasa-ref?q=" + encodeURIComponent(topic) + "&limit=3&page=" + page, {
        signal: AbortSignal.timeout(20000)
      });
      const data = await res.json().catch(() => ({}));
      if (myId !== refReqId) return; // 过期请求：静默丢弃
      if (page === 1) {
        if (!res.ok || !data.matched) return;
        if (data.verificationStatus !== "metadata_only" && data.verificationStatus !== "visual_verified") return;
        if (!Array.isArray(data.refs) || !data.refs.length) return;
        renderNasaRefs(data.refs, data.verificationStatus, data.matchedCategory);
      } else {
        refStatus.textContent = "";
        if (!res.ok) {
          refreshBtn.disabled = false; // 失败保留当前图片，可重试
          refPage = page - 1;          // 页码回退，重试仍请求同一页
          return;
        }
        if (!Array.isArray(data.refs) || !data.refs.length) {
          // 空批：保留当前图片，禁用按钮，不再无意义翻页
          refreshBtn.disabled = true;
          refStatus.textContent = "暂时没有更多参考图";
          return;
        }
        renderNasaRefs(data.refs, data.verificationStatus, data.matchedCategory);
      }
    } catch (e) {
      if (myId !== refReqId) return;
      if (page === 1) {
        refsLoading.hidden = true; // 首查失败：静默移除提示，不留空容器
      } else {
        refStatus.textContent = "";
        refreshBtn.disabled = false; // 刷新失败：保留当前图片
        refPage = page - 1;          // 页码回退，重试仍请求同一页
      }
    }
  }

  refreshBtn.addEventListener("click", () => {
    if (refreshBtn.disabled || !lastRefsTopic) return;
    loadNasaRefs(lastRefsTopic, refPage + 1);
  });

  /* ---------------- 分镜图片参考（Openverse Phase 1） ----------------
   * 方案生成后为每个分镜自动检索一次开放授权摄影作品（复用 /api/ref）。
   * 并发 2；每方案总预算 5 次，自动检索与手动重试共用同一池子；
   * 失败不做任何自动重试，每张卡片最多 1 次手动重试。
   * 旧方案的晚到回调靠「代际令牌 + isConnected」双重丢弃；
   * 已发出的上游请求不主动取消——取消浏览器侧请求也不会退还已消耗的配额。 */

  const SHOT_REF_CONCURRENCY = 2;
  const SHOT_REF_BUDGET = 5;
  const SHOT_REF_MAX_CARDS = 3;

  let shotRefGen = 0;
  let shotRefRunning = 0;
  let shotRefQueue = [];
  let shotRefBudget = 0;
  let shotRefHalted = false;
  const shotRefCards = new Map(); // shot.index -> 该分镜的参考挂载容器
  const shotRefRetried = new Set(); // 每卡最多 1 次手动重试

  // 中文分镜字段 -> 英文检索词（上游只索引英文元数据）；按顺序取前两个命中
  const SHOT_TAG_RULES = [
    { re: /黄昏|傍晚|日落|夕阳|金色光/, en: "sunset" },
    { re: /夜景|夜晚|夜间|夜色|深蓝|日落之后/, en: "night" },
    { re: /日出|清晨|晨光/, en: "sunrise" },
    { re: /逆光|剪影|背光/, en: "silhouette" },
    { re: /侧光|半侧光/, en: "side light" },
    { re: /顶光/, en: "top light" },
    { re: /软光|柔光|散射|漫射/, en: "soft light" },
    { re: /硬光|直射光/, en: "harsh light" },
    { re: /轮廓光|边缘光|发光/, en: "rim light" },
    { re: /反射|倒影|水面反光|玻璃反光/, en: "reflection" },
    { re: /窗光|窗户光/, en: "window light" },
    { re: /霓虹/, en: "neon" },
    { re: /雾|薄雾|雾气/, en: "fog" },
    { re: /烟|烟雾/, en: "smoke" },
    { re: /雪/, en: "snow" },
    { re: /雨/, en: "rain" },
    { re: /虚化|浅景深|散景/, en: "bokeh" },
    { re: /大景深|全景深/, en: "deep focus" },
    { re: /特写/, en: "close up" },
    { re: /近景/, en: "medium close up" },
    { re: /中景/, en: "medium shot" },
    { re: /远景/, en: "wide shot" },
    { re: /全景|大场面/, en: "full shot" },
    { re: /俯视|高角度|鸟瞰/, en: "overhead" },
    { re: /仰视|仰拍|低角度/, en: "low angle" },
    { re: /平视/, en: "eye level" },
    { re: /对称/, en: "symmetry" },
    { re: /三分法/, en: "rule of thirds" },
    { re: /引导线/, en: "leading lines" },
    { re: /框式|框架式|前景框/, en: "frame within a frame" },
    { re: /负空间|留白/, en: "negative space" },
    { re: /极简|干净背景|简洁/, en: "minimal" },
    { re: /几何/, en: "geometry" },
    { re: /纹理|质感/, en: "texture" },
    { re: /图案|重复/, en: "pattern" },
    { re: /层次|纵深/, en: "depth" },
    { re: /对比/, en: "contrast" },
    { re: /单色|黑白/, en: "monochrome" },
    { re: /色调|色彩/, en: "color" }
  ];

  const SHOT_SCENE_RULES = [
    { re: /海边|沙滩|海岸/, en: "beach" },
    { re: /公园|草地/, en: "park" },
    { re: /天台|屋顶/, en: "rooftop" },
    { re: /楼梯/, en: "stairs" },
    { re: /走廊/, en: "corridor" },
    { re: /教室|课堂/, en: "classroom" },
    { re: /图书馆/, en: "library" },
    { re: /咖啡馆|咖啡店/, en: "cafe" },
    { re: /便利店/, en: "convenience store" },
    { re: /地铁/, en: "subway" },
    { re: /天桥/, en: "overpass" },
    { re: /老街|巷子|街巷|街角|街道|街头/, en: "street" },
    { re: /窗/, en: "window" },
    { re: /树荫|树林/, en: "trees" },
    { re: /操场|看台/, en: "stadium" },
    { re: /房间|卧室/, en: "bedroom" },
    { re: /建筑/, en: "architecture" },
    { re: /城市/, en: "city" }
  ];

  // 预设主题/场景本身也可能只有中文，主题里的英文词优先作为主体词
  function latinSubject(text) {
    const m = String(text || "").match(/[A-Za-z][A-Za-z\s-]{2,24}/);
    return m ? m[0].trim().replace(/\s+/g, " ") : "";
  }

  function firstMatch(rules, text) {
    for (const rule of rules) if (rule.re.test(text)) return rule.en;
    return "";
  }

  // 一条查询 = 至多 1 个主体词（场景优先，其次主题里的英文）+ 至多 2 个修饰词
  function shotQuery(shot, topic) {
    const text = [shot.title, shot.shot_size, shot.composition, shot.action, shot.light].join(" ");
    const subject = firstMatch(SHOT_SCENE_RULES, text + " " + (topic || "")) || latinSubject(topic);
    const tags = [];
    for (const rule of SHOT_TAG_RULES) {
      if (tags.length >= 2) break;
      if (rule.re.test(text) && !tags.includes(rule.en)) tags.push(rule.en);
    }
    const parts = [];
    if (subject) parts.push(subject);
    tags.forEach((t) => { if (t !== subject) parts.push(t); });
    return parts.slice(0, 3).join(" ");
  }

  const FLICKR_URL_RE = /^https:\/\/live\.staticflickr\.com\/(\d+)\/([0-9a-f]+_[0-9a-f]+)(?:_[a-z])?\.(?:jpg|jpeg|png|webp)$/i;

  // Flickr 走官方 _n（320px 中图）优先；非 Flickr、不匹配该格式或 origin 缺失一律不改写
  function flickrSized(url, size) {
    const m = FLICKR_URL_RE.exec(url || "");
    if (!m) return null;
    return m[1] + "/" + m[2] + "_" + size + "." + url.split(".").pop().toLowerCase();
  }

  function refImageCandidates(ref) {
    const out = [];
    const push = (u) => { if (u && !out.includes(u)) out.push(u); };
    if (ref && ref.origin === "flickr") {
      const n = flickrSized(ref.image, "n");
      if (n) push("https://live.staticflickr.com/" + n);
    }
    push(ref && ref.image);
    push(ref && ref.thumb);
    return out;
  }

  function classifyRefFailure(status, code) {
    if (status === 429 || code === "RATE_LIMITED") return "quota";
    if (status === 504 || code === "TIMEOUT") return "timeout";
    return "error";
  }

  // 浏览器自己到点中断（TimeoutError）也是超时；只有连不上本地服务才算连接错误
  function classifyRefThrow(err) {
    return err && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "error";
  }

  const SHOT_REF_TEXT = {
    loading: "正在寻找参考摄影作品…",
    empty: "没有找到匹配的摄影作品",
    nokeyword: "当前分镜没有生成可用检索词",
    budget: "本轮图片检索次数已用完",
    timeout: "图片检索超时",
    error: "暂时无法连接图片检索服务",
    quota: "图片检索服务触发限流，本轮停止"
  };

  function mountShotRef(shotIndex) {
    const box = shotRefCards.get(shotIndex);
    if (!box || !box.isConnected) return null;
    return box;
  }

  function clearShotRefBox(shotIndex) {
    const box = mountShotRef(shotIndex);
    if (!box) return null;
    box.textContent = "";
    return box;
  }

  function shotRefRetryBox(box, gen, shotIndex, enabled) {
    if (shotRefHalted || shotRefRetried.has(shotIndex)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "shot-ref-retry";
    btn.textContent = "重试这张";
    btn.disabled = !enabled;
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      btn.disabled = true;
      shotRefRetried.add(shotIndex);
      enqueueShotRef({ gen, shotIndex, manual: true });
    });
    box.appendChild(btn);
  }

  function renderShotRefMessage(shotIndex, state) {
    const box = clearShotRefBox(shotIndex);
    if (!box) return;
    box.className = "shot-ref is-" + state;
    const p = document.createElement("p");
    p.className = "shot-ref-msg";
    p.textContent = SHOT_REF_TEXT[state] || SHOT_REF_TEXT.error;
    box.appendChild(p);
    const retryable = state === "empty" || state === "timeout" || state === "error";
    if (retryable) shotRefRetryBox(box, shotRefGen, shotIndex, false);
    box.hidden = false;
  }

  function shotRefCard(ref, main) {
    const card = document.createElement("figure");
    card.className = "shot-ref-card" + (main ? " is-main" : " is-alt");

    const imgbox = document.createElement("div");
    imgbox.className = "shot-ref-imgbox";
    const img = document.createElement("img");
    img.alt = "参考摄影作品：" + (ref.title || "");
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.decoding = "async";
    imgbox.appendChild(img);
    card.appendChild(imgbox);

    // 版权区先建好：图片全部候选失败时也必须留在卡片里
    const cap = document.createElement("figcaption");
    cap.className = "shot-ref-cap";
    const author = document.createElement("p");
    author.className = "shot-ref-author";
    author.textContent = "摄影：" + (ref.author || "未署名");
    cap.appendChild(author);

    const lic = document.createElement("p");
    lic.className = "shot-ref-lic";
    const licA = document.createElement("a");
    licA.href = ref.licenseUrl || "https://openverse.org/";
    licA.target = "_blank";
    licA.rel = "noopener noreferrer";
    licA.textContent = ref.license || "开放授权";
    lic.appendChild(licA);
    cap.appendChild(lic);

    const src = document.createElement("p");
    src.className = "shot-ref-src";
    const pageA = document.createElement("a");
    pageA.href = ref.pageUrl || "#";
    pageA.target = "_blank";
    pageA.rel = "noopener noreferrer";
    pageA.textContent = "原始作品页 ↗";
    src.appendChild(pageA);
    const via = document.createElement("span");
    via.className = "shot-ref-via";
    via.textContent = " 经 " + (ref.source || "Openverse") + (ref.origin ? "（" + ref.origin + "）" : "");
    if (ref.pageUrl) src.appendChild(via);
    else pageA.remove();
    cap.appendChild(src);
    card.appendChild(cap);

    // 候选链逐张尝试：任一候选成功即定稿，全部失败只标记本卡图片失败，
    // 不删卡片、不删版权信息
    const urls = refImageCandidates(ref);
    let i = 0;
    const tryNext = () => {
      if (i >= urls.length) {
        card.classList.add("is-imgfail");
        const tip = document.createElement("p");
        tip.className = "shot-ref-imgfail";
        tip.textContent = "图片暂时无法显示";
        imgbox.appendChild(tip);
        return;
      }
      const url = urls[i++];
      const probe = new Image();
      probe.onload = () => {
        img.classList.add("is-loaded");
        img.src = url;
      };
      probe.onerror = () => tryNext();
      probe.src = url;
    };
    tryNext();
    return card;
  }

  function renderShotRefs(shotIndex, refs) {
    const box = clearShotRefBox(shotIndex);
    if (!box) return;
    box.className = "shot-ref is-ok";
    const grid = document.createElement("div");
    grid.className = "shot-ref-cards";
    refs.slice(0, SHOT_REF_MAX_CARDS).forEach((ref, idx) => {
      grid.appendChild(shotRefCard(ref, idx === 0));
    });
    box.appendChild(grid);

    const note = document.createElement("p");
    note.className = "shot-ref-note";
    note.textContent = "以上图片仅作构图与光线灵感参考，与本站生成的文字方案无直接对应关系；" +
      "不构成下载、转载或商业使用授权，具体权利以各图原始作品页的授权说明为准。";
    box.appendChild(note);
    box.hidden = false;
  }

  function spendShotRefBudget() {
    if (shotRefHalted) return false;
    if (shotRefBudget <= 0) return false;
    shotRefBudget--;
    return true;
  }

  function shotRefFinished() {
    return shotRefRunning === 0 && shotRefQueue.length === 0;
  }

  function openShotRefRetries() {
    // 全部自动任务结束后才开放手动重试，避免抢占其它分镜的首轮检索
    shotRefCards.forEach((box, shotIndex) => {
      if (!box || !box.isConnected) return;
      const btn = box.querySelector(".shot-ref-retry");
      if (btn) btn.disabled = shotRefHalted || shotRefBudget <= 0;
    });
  }

  // 收工：过期代际的回调只回退自己占的名额，不再驱动新方案的队列
  function finishShotRef(task) {
    if (task.gen !== shotRefGen) return;
    shotRefRunning = Math.max(0, shotRefRunning - 1);
    pumpShotRefQueue();
  }

  function runShotRef(task) {
    const shot = (currentPlan && currentPlan.shots || []).find((s) => s.index === task.shotIndex);
    const query = shot ? shotQuery(shot, currentPlan.topic) : "";
    const box = mountShotRef(task.shotIndex);
    if (!box || task.gen !== shotRefGen) {
      shotRefRunning = Math.max(0, shotRefRunning - 1);
      return;
    }
    if (!query) {
      renderShotRefMessage(task.shotIndex, "nokeyword");
      finishShotRef(task);
      return;
    }
    if (!spendShotRefBudget()) {
      renderShotRefMessage(task.shotIndex, shotRefHalted ? "quota" : "budget");
      finishShotRef(task);
      return;
    }

    renderShotRefMessage(task.shotIndex, "loading");

    fetch("/api/ref?q=" + encodeURIComponent(query) + "&limit=" + SHOT_REF_MAX_CARDS, {
      signal: AbortSignal.timeout(20000)
    }).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (task.gen !== shotRefGen) return; // 旧请求：晚到结果一律丢弃
      if (res.ok) {
        const refs = Array.isArray(data.refs) ? data.refs : [];
        if (refs.length) renderShotRefs(task.shotIndex, refs);
        else renderShotRefMessage(task.shotIndex, "empty");
      } else {
        const kind = classifyRefFailure(res.status, data && data.code);
        if (kind === "quota") {
          shotRefHalted = true; // 只有真实 429 熔断，网络异常与超时都不熔断
          dropShotRefQueue("quota");
        }
        renderShotRefMessage(task.shotIndex, kind);
      }
    }).catch((err) => {
      if (task.gen !== shotRefGen) return;
      renderShotRefMessage(task.shotIndex, classifyRefThrow(err));
    }).finally(() => finishShotRef(task));
  }

  function dropShotRefQueue(state) {
    const dropped = shotRefQueue.splice(0, shotRefQueue.length);
    dropped.forEach((task) => renderShotRefMessage(task.shotIndex, state));
  }

  function pumpShotRefQueue() {
    while (!shotRefHalted && shotRefRunning < SHOT_REF_CONCURRENCY && shotRefQueue.length) {
      shotRefRunning++;
      runShotRef(shotRefQueue.shift());
    }
    if (shotRefFinished()) openShotRefRetries();
  }

  function enqueueShotRef(task) {
    if (task.gen !== shotRefGen) return;
    if (shotRefHalted) {
      renderShotRefMessage(task.shotIndex, "quota");
      return;
    }
    shotRefQueue.push(task);
    pumpShotRefQueue();
  }

  function resetShotRefs() {
    shotRefGen++;
    shotRefQueue = [];
    shotRefRunning = 0;
    shotRefBudget = SHOT_REF_BUDGET;
    shotRefHalted = false;
    shotRefCards.clear();
    shotRefRetried.clear();
  }

  function startShotRefs(plan) {
    resetShotRefs();
    const gen = shotRefGen;
    const list = $("#r-shots");
    plan.shots.forEach((shot) => {
      const li = list.querySelector('.shot[data-shot-index="' + shot.index + '"]');
      if (!li) return;
      const box = document.createElement("div");
      box.className = "shot-ref";
      box.hidden = true;
      li.appendChild(box);
      shotRefCards.set(shot.index, box);
      enqueueShotRef({ gen, shotIndex: shot.index, manual: false });
    });
  }

  /* ---------------- AI 照片诊断 ---------------- */

  const diagFileInput = $("#diag-file");
  const diagBtn = $("#diag-btn");
  const diagHint = $("#diag-hint");
  const diagLoading = $("#diag-loading");
  const diagError = $("#diag-error");
  const diagResult = $("#diag-result");
  const dzEmpty = $("#dz-empty");
  const dzPreview = $("#dz-preview");

  let diagDataUrl = null;
  let diagBusy = false;

  function setDiagHint(text, isError) {
    diagHint.textContent = text;
    diagHint.classList.toggle("is-error", !!isError);
  }

  function setDiagLoading(on) {
    diagBusy = on;
    diagLoading.hidden = !on;
    diagBtn.disabled = on || !diagDataUrl;
    diagBtn.textContent = on ? "AI 读图诊断中…" : "开始诊断";
    if (on) {
      diagResult.hidden = true;
      diagError.hidden = true;
    }
  }

  function showDiagError(title, message) {
    $("#diag-error-k").textContent = title;
    $("#diag-error-m").textContent = message;
    diagError.hidden = false;
    diagResult.hidden = true;
  }

  // 用 canvas 把照片压到最长边 1600px 的 JPEG：手机原图常有 5-10MB，
  // 压缩后上传更快、图片 token 更省，诊断质量不受影响
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const MAX = 1600;
        let w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) { reject(new Error("无法读取图片尺寸，请换一张试试。")); return; }
        if (Math.max(w, h) > MAX) {
          const k = MAX / Math.max(w, h);
          w = Math.round(w * k);
          h = Math.round(h * k);
        }
        const cv = document.createElement("canvas");
        cv.width = w;
        cv.height = h;
        cv.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve({ dataUrl: cv.toDataURL("image/jpeg", 0.85), width: w, height: h });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("无法读取该图片，文件可能已损坏，请换一张试试。"));
      };
      img.src = url;
    });
  }

  async function handleDiagFile(file) {
    if (!file) return;
    if (!file.size) {
      setDiagHint("这是一个空文件，请重新选择一张照片。", true);
      return;
    }
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      setDiagHint("只支持 JPG、PNG、WebP 格式的图片，当前文件类型是 " + (file.type || "未知") + "。", true);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setDiagHint("图片超过 10MB 上限，请换一张小一些的照片。", true);
      return;
    }
    setDiagHint("");
    try {
      const c = await compressImage(file);
      diagDataUrl = c.dataUrl;
      $("#diag-img").src = c.dataUrl;
      $("#diag-name").textContent = file.name + " · 已优化至 " + c.width + "×" + c.height;
      dzEmpty.hidden = true;
      dzPreview.hidden = false;
      diagError.hidden = true;
      if (!diagBusy) diagBtn.disabled = false;
    } catch (e) {
      setDiagHint(e.message || "图片处理失败，请换一张试试。", true);
    }
  }

  function renderDiagnosis(diagnosis, model) {
    $("#diag-model").textContent = "由 " + model + " 真实读图分析";
    $("#d-overall").textContent = diagnosis.overall;
    $("#d-composition").textContent = diagnosis.composition;
    $("#d-light").textContent = diagnosis.light;
    $("#d-color").textContent = diagnosis.color;
    $("#d-subject").textContent = diagnosis.subject;

    const list = $("#d-suggestions");
    list.textContent = "";
    diagnosis.suggestions.forEach((s) => {
      const li = document.createElement("li");
      li.textContent = s;
      list.appendChild(li);
    });

    diagLoading.hidden = true;
    diagError.hidden = true;
    diagResult.hidden = false;
  }

  async function runDiagnose() {
    if (!diagDataUrl || diagBusy) return;
    setDiagLoading(true);
    diagLoading.scrollIntoView({ behavior: "smooth", block: "nearest" });

    try {
      const res = await fetch("/api/diagnose", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: diagDataUrl })
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        const code = data.code || "";
        if (code === "NOT_CONFIGURED" || code === "NO_MODEL") {
          setAiStatus("warn", data.error || "请先在 .env 里配置大模型凭据与模型 ID，然后重新运行 node server.js。");
          showDiagError(code === "NO_MODEL" ? "还缺模型 ID" : "还没有配置凭据", data.error || "");
        } else if (code === "BAD_INPUT") {
          setDiagHint(data.error || "图片不符合要求，请重新选择。", true);
          diagLoading.hidden = true;
        } else {
          showDiagError("这次没有诊断成功", data.error || "服务返回了未知错误（HTTP " + res.status + "）。");
        }
        return;
      }

      renderDiagnosis(data.diagnosis, data.model || "大语言模型");
    } catch (e) {
      showDiagError("连不上本地服务", "请确认在终端里运行着 node server.js，并通过 http://localhost:8000 打开本页。");
    } finally {
      if (diagBusy) setDiagLoading(false);
    }
  }

  function resetDiagnose() {
    diagDataUrl = null;
    diagFileInput.value = "";
    dzEmpty.hidden = false;
    dzPreview.hidden = true;
    diagResult.hidden = true;
    diagError.hidden = true;
    diagLoading.hidden = true;
    diagBtn.disabled = true;
    setDiagHint("");
  }

  $("#dz-pick").addEventListener("click", () => diagFileInput.click());
  $("#dz-repick").addEventListener("click", () => diagFileInput.click());
  diagFileInput.addEventListener("change", () => handleDiagFile(diagFileInput.files && diagFileInput.files[0]));
  diagBtn.addEventListener("click", runDiagnose);
  $("#diag-again").addEventListener("click", runDiagnose);
  $("#diag-clear").addEventListener("click", resetDiagnose);

  /* ---------------- 下一张怎么拍 ---------------- */

  const nsFileInput = $("#ns-file");
  const nsBtn = $("#ns-btn");
  const nsHint = $("#ns-hint");
  const nsEmpty = $("#ns-empty");
  const nsPreview = $("#ns-preview");
  const nsLoading = $("#ns-loading");
  const nsError = $("#ns-error");
  const nsResult = $("#ns-result");
  const nsResultEmpty = $("#ns-result-empty");

  let nsDataUrl = null;
  let nsBusy = false;

  const NS_FIELDS = [
    ["subject", "拍摄主体"],
    ["action", "主体动作"],
    ["angle", "角度机位"],
    ["composition", "构图方式"],
    ["light", "光线运用"],
    ["background", "背景选择"]
  ];

  function setNsHint(text, isError) {
    nsHint.textContent = text;
    nsHint.classList.toggle("is-error", !!isError);
  }

  function setNsLoading(on) {
    nsBusy = on;
    nsLoading.hidden = !on;
    nsBtn.disabled = on || !nsDataUrl;
    nsBtn.textContent = on ? "AI 读图分析中…" : "开始分析";
    if (on) {
      nsResult.hidden = true;
      nsError.hidden = true;
      nsResultEmpty.hidden = true;
    }
  }

  function showNsError(title, message) {
    $("#ns-error-k").textContent = title;
    $("#ns-error-m").textContent = message;
    nsError.hidden = false;
    nsResult.hidden = true;
  }

  async function handleNsFile(file) {
    if (!file) return;
    if (!file.size) {
      setNsHint("这是一个空文件，请重新选择一张照片。", true);
      return;
    }
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      setNsHint("只支持 JPG、PNG、WebP 格式的图片，当前文件类型是 " + (file.type || "未知") + "。", true);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setNsHint("图片超过 10MB 上限，请换一张小一些的照片。", true);
      return;
    }
    setNsHint("");
    try {
      const c = await compressImage(file);
      nsDataUrl = c.dataUrl;
      $("#ns-img").src = c.dataUrl;
      $("#ns-name").textContent = file.name + " · 已优化至 " + c.width + "×" + c.height;
      nsEmpty.hidden = true;
      nsPreview.hidden = false;
      nsError.hidden = true;
      if (!nsBusy) nsBtn.disabled = false;
    } catch (e) {
      setNsHint(e.message || "图片处理失败，请换一张试试。", true);
    }
  }

  function renderNextShot(data, model) {
    $("#ns-model").textContent = "由 " + model + " 真实读图分析";
    $("#ns-observation").textContent = data.observation;
    $("#ns-strengths").textContent = data.strengths;

    const imp = $("#ns-improvements");
    imp.textContent = "";
    data.improvements.forEach((s) => {
      const li = document.createElement("li");
      li.textContent = s;
      imp.appendChild(li);
    });

    const next = $("#ns-next");
    next.textContent = "";
    NS_FIELDS.forEach(([key, label]) => {
      const item = document.createElement("div");
      item.className = "shot-field";
      const dt = document.createElement("p");
      dt.className = "shot-k";
      dt.textContent = label;
      const dd = document.createElement("p");
      dd.className = "shot-v";
      dd.textContent = data.next_shot[key];
      item.appendChild(dt);
      item.appendChild(dd);
      next.appendChild(item);
    });

    const steps = $("#ns-steps");
    steps.textContent = "";
    data.steps.forEach((s) => {
      const li = document.createElement("li");
      li.textContent = s;
      steps.appendChild(li);
    });

    nsLoading.hidden = true;
    nsError.hidden = true;
    nsResultEmpty.hidden = true;
    nsResult.hidden = false;
  }

  async function runNextShot() {
    if (!nsDataUrl || nsBusy) return;
    setNsLoading(true);
    nsLoading.scrollIntoView({ behavior: "smooth", block: "nearest" });

    try {
      const res = await fetch("/api/nextshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: nsDataUrl })
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        const code = data.code || "";
        if (code === "NOT_CONFIGURED" || code === "NO_MODEL") {
          setAiStatus("warn", data.error || "请先在 .env 里配置大模型凭据与模型 ID，然后重新运行 node server.js。");
          showNsError(code === "NO_MODEL" ? "还缺模型 ID" : "还没有配置凭据", data.error || "");
        } else if (code === "BAD_INPUT") {
          setNsHint(data.error || "图片不符合要求，请重新选择。", true);
          nsLoading.hidden = true;
        } else {
          showNsError("这次没有分析成功", data.error || "服务返回了未知错误（HTTP " + res.status + "）。");
        }
        return;
      }

      renderNextShot(data.nextshot, data.model || "大语言模型");
    } catch (e) {
      showNsError("连不上本地服务", "请确认在终端里运行着 node server.js，并通过 http://localhost:8000 打开本页。");
    } finally {
      if (nsBusy) setNsLoading(false);
    }
  }

  function resetNextShot() {
    nsDataUrl = null;
    nsFileInput.value = "";
    nsEmpty.hidden = false;
    nsPreview.hidden = true;
    nsResult.hidden = true;
    nsError.hidden = true;
    nsLoading.hidden = true;
    nsResultEmpty.hidden = false;
    nsBtn.disabled = true;
    setNsHint("");
  }

  $("#ns-pick").addEventListener("click", () => nsFileInput.click());
  $("#ns-repick").addEventListener("click", () => nsFileInput.click());
  nsFileInput.addEventListener("change", () => handleNsFile(nsFileInput.files && nsFileInput.files[0]));
  nsBtn.addEventListener("click", runNextShot);
  $("#ns-again").addEventListener("click", runNextShot);
  $("#ns-clear").addEventListener("click", resetNextShot);

  /* ---------------- 预设灵感：事件绑定与初始渲染 ---------------- */
  $("#topic-shuffle").addEventListener("click", () => spinAndShuffle("topic"));
  $("#scene-shuffle").addEventListener("click", () => spinAndShuffle("scene"));
  $("#style-shuffle").addEventListener("click", () => spinAndShuffle("style"));
  $("#time-shuffle").addEventListener("click", () => spinAndShuffle("time"));
  $("#combo-btn").addEventListener("click", comboRandom);

  ["topic", "scene", "style", "time"].forEach((cat) => shufflePreset(cat));

  checkAiConfig();
})();
