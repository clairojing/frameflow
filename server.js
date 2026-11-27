/**
 * FrameFlow 本地服务器（零依赖，仅需 Node.js 18+）
 *
 * 职责：
 *   1. 托管 index.html / styles.css / app.js 等静态文件
 *   2. 提供 POST /api/plan —— 调用真实大语言模型生成摄影方案
 *   3. 提供 GET  /api/config —— 告诉前端 AI 是否已配置
 *   4. 提供 GET  /api/ref —— 检索授权明确的真实摄影参考图
 *      （Wikimedia Commons 主源 + Openverse 备源，免额外 API Key）
 *   5. 提供 GET  /api/nasa-ref —— NASA 特定题材补充图源（方案 A）
 *      仅对太空/星空/地球/日落等匹配题材检索，免 API Key，
 *      题材不匹配时不发上游请求、如实返回空结果，绝不凑数
 *
 * API Key 只存在于本进程读取的环境变量（或本机 .env 文件）中，
 * 永远不会出现在前端代码、浏览器或 /api/config 的响应里。
 *
 * 启动：node server.js
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
// 云平台通常注入标准 PORT；本机默认 8000
const PORT = Number(process.env.FRAMEFLOW_PORT || process.env.PORT || 8000);
// 云平台需要对外监听，本机默认只监听 127.0.0.1
// （HOST 有时是工具写入的非地址值，遇到就退回本机默认）
const RAW_HOST = process.env.FRAMEFLOW_HOST || process.env.HOST || "127.0.0.1";
const HOST = RAW_HOST === "true" || RAW_HOST === "false" ? "127.0.0.1" : RAW_HOST;
// 单次模型调用的超时上限（毫秒），测试时可用 LLM_TIMEOUT_MS 临时缩短
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120000);

/* ---------------------------------------------------------
 * 配置读取：环境变量优先，其次读取同目录 .env（本地开发用）
 * ------------------------------------------------------- */
function loadDotEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = value;
    out[key] = value;
  });
  return out;
}
loadDotEnv();

function aiConfig() {
  return {
    // 方舟推理接口只认单个 API Key（Bearer），不支持 AK/SK
    apiKey: process.env.LLM_API_KEY || "",
    baseUrl: (process.env.LLM_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3").replace(/\/+$/, ""),
    model: process.env.LLM_MODEL || ""
  };
}

/* ---------------------------------------------------------
 * 提示词：风格必须真正影响生成结果
 * ------------------------------------------------------- */
const STYLE_GUIDE = {
  "日系胶片": "低对比度、轻微过曝、柔和颗粒感、青绿偏灰的色调、日常感与空气感，避免强烈戏剧光影。",
  "自然清新": "通透明亮、以绿色和浅色为主、真实肤色、简洁构图、轻盈留白，多用自然散射光。",
  "电影感": "高对比明暗、单一主光源、冷暖对撞、宽画幅叙事感、画面有情绪与故事留白，可用蓝调时刻与人造光源。"
};

const RESPONSE_SHAPE = `{
  "topic": "摄影主题（一句话，基于用户输入提炼）",
  "concept": "整体创作思路，80-150字，说明这组片子想表达什么、怎么拍出来",
  "shots": [
    {
      "index": 1,
      "title": "这张分镜叫什么",
      "shot_size": "景别，例如 广角全景 / 中景 / 半身 / 特写 / 俯拍",
      "composition": "构图方式，写清机位高度、主体位置、前景与背景如何处理",
      "action": "人物动作，必须是可执行的、抓拍进行中的动作",
      "light": "光线建议，写清时段、方向、强度与曝光倾向"
    }
  ],
  "notes": ["拍摄注意事项，4-6 条，具体可执行"]
}`;

function buildPrompt({ topic, scene, style }) {
  const sceneText = scene && scene.trim() ? scene.trim() : "由你根据主题选择合适场景";
  return [
    "你是 FrameFlow 的摄影指导，服务对象是大学生和摄影爱好者。",
    "请为下面的拍摄需求设计一份可以直接照着拍的真实方案。",
    "",
    "拍摄主题：" + topic,
    "拍摄场景：" + sceneText,
    "视觉风格：" + style,
    "风格要求：" + (STYLE_GUIDE[style] || "由你判断，但必须与所选风格一致"),
    "",
    "硬性要求：",
    "1. shots 数组必须正好 5 个分镜，按拍摄顺序排列，每张各不相同（景别要拉开差异）。",
    "2. 每个分镜必须包含 index、title、shot_size、composition、action、light 六个字段，都不能为空。",
    "3. 内容必须贴合所选风格，不能三种风格输出同样的话。",
    "4. 建议要具体到可以执行，不要写“注意构图”“光线要好”这类空话。",
    "5. 全部使用简体中文。",
    "6. 只输出一个 JSON 对象，不要任何解释文字，不要 Markdown 代码块。",
    "",
    "严格按此结构输出：",
    RESPONSE_SHAPE
  ].join("\n");
}

/* ---------------------------------------------------------
 * 照片诊断：图片校验与提示词
 * ------------------------------------------------------- */
const DIAGNOSE_MAX_BYTES = 10 * 1024 * 1024; // 方舟建议单图不超过 10MB
const IMAGE_MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

// 用文件头魔数识别真实图片格式，防止改扩展名冒充
function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

// 校验并规范化前端传来的 dataURL 图片；图片只在本次请求的内存中存在，不落盘
function parseImagePayload(payload) {
  const raw = String((payload && payload.image) || "");
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw);
  if (!m) throw httpError(400, "BAD_INPUT", "图片数据格式不正确，请重新选择 JPG、PNG 或 WebP 图片。");
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length) throw httpError(400, "BAD_INPUT", "图片内容为空，请重新选择一张有效的照片。");
  if (buf.length > DIAGNOSE_MAX_BYTES) throw httpError(400, "BAD_INPUT", "图片超过 10MB 上限，请换一张小一些的照片。");
  const actual = sniffImage(buf);
  if (!actual) throw httpError(400, "BAD_INPUT", "文件内容不是有效的 JPG/PNG/WebP 图片，请重新选择。");
  const declared = m[1] === "jpg" ? "jpeg" : m[1];
  if (actual !== declared) {
    throw httpError(400, "BAD_INPUT", "图片实际格式（" + actual.toUpperCase() + "）与声明格式（" + declared.toUpperCase() + "）不一致，请重新选择。");
  }
  return "data:" + IMAGE_MIME[actual] + ";base64," + buf.toString("base64");
}

const DIAGNOSE_SHAPE = `{
  "overall": "照片整体评价，60-120字，先概括这张照片的亮点与主要问题",
  "composition": "构图分析，50-120字，指出机位、主体位置、前景背景处理上的具体优缺点",
  "light": "光线分析，50-120字，说明画面中实际的光线方向、光质与曝光情况",
  "color": "色彩分析，50-120字，说明画面实际的色调、对比与色彩协调度",
  "subject": "主体与画面表达，50-120字，画面主体是什么、传达了什么情绪或故事、表达是否到位",
  "suggestions": ["3 条具体可执行的改进建议，每条写清下次拍摄时应该怎么改"]
}`;

function buildDiagnosePrompt() {
  return [
    "你是 FrameFlow 的照片诊断师，服务对象是大学生和摄影爱好者。",
    "请认真观察用户上传的照片，给出一份能照着改进的诊断。",
    "",
    "硬性要求：",
    "1. 只根据你真正看到的画面内容分析，不许臆造画面里不存在的物体、人物或光线。",
    "2. 分析要引用画面中真实存在的元素（具体位置、物体、光线方向等），不要空话。",
    "3. suggestions 必须正好 3 条，每条具体可执行（写清下次拍摄怎么改）。",
    "4. 六个字段都不能为空，全部使用简体中文。",
    "5. 只输出一个 JSON 对象，不要任何解释文字，不要 Markdown 代码块。",
    "",
    "严格按此结构输出：",
    DIAGNOSE_SHAPE
  ].join("\n");
}

function normalizeDiagnosis(raw) {
  const bad = (msg) => httpError(502, "BAD_SCHEMA", "AI 返回的内容不完整——" + msg + "，请重试一次。");
  if (!raw || typeof raw !== "object") throw bad("返回结果不是一个对象");

  const clean = (v) => String(v == null ? "" : v).trim();
  const item = {
    overall: clean(raw.overall),
    composition: clean(raw.composition),
    light: clean(raw.light),
    color: clean(raw.color),
    subject: clean(raw.subject)
  };
  const empty = Object.entries(item).filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) throw bad("缺少分析字段：" + empty.join("、"));

  const suggestions = (Array.isArray(raw.suggestions) ? raw.suggestions : [])
    .map(clean)
    .filter(Boolean)
    .slice(0, 3);
  if (suggestions.length !== 3) throw bad("改进建议需要 3 条，目前只有 " + suggestions.length + " 条");

  return Object.assign(item, { suggestions });
}

/* ---------------------------------------------------------
 * 下一张怎么拍：提示词与结果校验
 * ------------------------------------------------------- */
const NEXTSHOT_SHAPE = `{
  "observation": "照片观察，60-120字，客观描述照片里实际可见的主体、环境与构图",
  "strengths": "当前画面优点，50-100字，指出值得保留的 1-2 处",
  "improvements": ["1-2 条可以当场调整的改进建议"],
  "next_shot": {
    "subject": "下一张的拍摄主体，具体到画面中的人或物",
    "action": "主体应做的动作，必须是可执行的、进行中的动作",
    "angle": "拍摄角度与机位，例如蹲低仰拍 / 俯拍 / 平视侧拍",
    "composition": "构图方式，写清主体位置、前景与背景如何处理",
    "light": "光线运用，写清时段、方向与曝光倾向",
    "background": "背景选择，写清利用或避开当前环境中的哪个背景"
  },
  "steps": ["3-5 条具体执行步骤，让普通用户拿起手机就能照着拍"]
}`;

function buildNextShotPrompt() {
  return [
    "你是 FrameFlow 的现场拍摄教练，服务对象是大学生和摄影爱好者。",
    "用户刚拍了一张照片并上传给你，请认真观察它，然后告诉他下一张怎么拍。",
    "",
    "硬性要求：",
    "1. 只根据你真正看到的画面内容分析，不许臆造画面里不存在的物体、人物或光线。",
    "2. 所有建议必须结合这张照片的真实元素（具体物体、位置、光线方向、背景环境），不要输出泛泛的摄影知识。",
    "3. improvements 给 1-2 条，每条是当场就能调整的具体动作。",
    "4. next_shot 的六个字段都不能为空，且必须指向下一张新照片，不是重复评价当前这张。",
    "5. steps 给 3-5 条，按拿起手机的执行顺序写：站到哪、框住什么、等什么、按什么。",
    "6. 全部使用简体中文。",
    "7. 只输出一个 JSON 对象，不要任何解释文字，不要 Markdown 代码块。",
    "",
    "严格按此结构输出：",
    NEXTSHOT_SHAPE
  ].join("\n");
}

function normalizeNextShot(raw) {
  const bad = (msg) => httpError(502, "BAD_SCHEMA", "AI 返回的内容不完整——" + msg + "，请重试一次。");
  if (!raw || typeof raw !== "object") throw bad("返回结果不是一个对象");

  const clean = (v) => String(v == null ? "" : v).trim();
  const item = {
    observation: clean(raw.observation),
    strengths: clean(raw.strengths)
  };
  const empty = Object.entries(item).filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) throw bad("缺少分析字段：" + empty.join("、"));

  const improvements = (Array.isArray(raw.improvements) ? raw.improvements : [])
    .map(clean)
    .filter(Boolean)
    .slice(0, 2);
  if (!improvements.length) throw bad("缺少改进建议");

  const src = raw.next_shot && typeof raw.next_shot === "object" ? raw.next_shot : {};
  const nextShot = {
    subject: clean(src.subject),
    action: clean(src.action),
    angle: clean(src.angle),
    composition: clean(src.composition),
    light: clean(src.light),
    background: clean(src.background)
  };
  const emptyNext = Object.entries(nextShot).filter(([, v]) => !v).map(([k]) => k);
  if (emptyNext.length) throw bad("下一张建议缺少字段：" + emptyNext.join("、"));

  const steps = (Array.isArray(raw.steps) ? raw.steps : [])
    .map(clean)
    .filter(Boolean)
    .slice(0, 5);
  if (steps.length < 3) throw bad("执行步骤至少需要 3 条，目前只有 " + steps.length + " 条");

  return Object.assign(item, { improvements, next_shot: nextShot, steps });
}

/* ---------------------------------------------------------
 * 调用大模型（OpenAI 兼容的 /chat/completions）
 * ------------------------------------------------------- */
function httpError(statusCode, code, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.code = code;
  return e;
}

function extractJson(text) {
  if (!text) throw httpError(502, "BAD_JSON", "AI 返回了空内容，请重试一次。");
  let cleaned = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last === -1) {
    throw httpError(502, "BAD_JSON", "AI 返回的内容不是 JSON 格式，请重试一次。");
  }
  cleaned = cleaned.slice(first, last + 1);
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    throw httpError(502, "BAD_JSON", "AI 返回的 JSON 无法解析，请重试一次。");
  }
}

function normalizePlan(raw) {
  const bad = (msg) => httpError(502, "BAD_SCHEMA", "AI 返回的内容不完整——" + msg + "，请重试一次。");

  if (!raw || typeof raw !== "object") throw bad("返回结果不是一个对象");

  const topic = String(raw.topic || "").trim();
  const concept = String(raw.concept || "").trim();
  if (!topic || !concept) throw bad("缺少摄影主题或整体创作思路");

  if (!Array.isArray(raw.shots)) throw bad("缺少 shots 分镜数组");

  const shots = raw.shots.slice(0, 5).map((shot, i) => {
    const s = shot && typeof shot === "object" ? shot : {};
    const clean = (v) => String(v == null ? "" : v).trim();
    const item = {
      index: i + 1,
      title: clean(s.title),
      shot_size: clean(s.shot_size),
      composition: clean(s.composition),
      action: clean(s.action),
      light: clean(s.light)
    };
    const empty = Object.entries(item).filter(([k, v]) => k !== "index" && !v).map(([k]) => k);
    if (empty.length) throw bad("第 " + (i + 1) + " 个分镜缺少字段：" + empty.join("、"));
    return item;
  });
  if (shots.length !== 5) throw bad("只给出了 " + shots.length + " 个分镜，需要 5 个");

  const notes = (Array.isArray(raw.notes) ? raw.notes : [])
    .map((n) => String(n == null ? "" : n).trim())
    .filter(Boolean);
  if (!notes.length) throw bad("缺少拍摄注意事项");

  return { topic, concept, shots, notes };
}

// 共享的模型调用：/api/plan 与 /api/diagnose 都走这里，错误分类保持一致
async function callModel(messages, temperature) {
  const cfg = aiConfig();
  if (!cfg.apiKey) {
    throw httpError(501, "NOT_CONFIGURED",
      "服务端还没有配置 API Key。请在 .env 里填写 LLM_API_KEY=方舟API Key（控制台「API Key 管理」里那一长串单个字符串），然后重新启动 node server.js。");
  }
  if (!cfg.model) {
    throw httpError(501, "NO_MODEL",
      "已检测到 API Key，但还缺少模型 ID。请在 .env 里填写 LLM_MODEL（例如 doubao-pro-32k-250115，或推理接入点 ep-xxxxxxxx），然后重新启动 node server.js。");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  try {
    const url = cfg.baseUrl + "/chat/completions";
    const bodyStr = JSON.stringify({
      model: cfg.model,
      messages,
      temperature,
      // 关闭深度思考：同一模型下实测 79s → 21s，方案质量基本无损
      // 如需恢复推理模式，删除下面这一行即可
      thinking: { type: "disabled" },
      stream: false
    });

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + cfg.apiKey
      },
      signal: controller.signal,
      body: bodyStr
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(
        "AI 服务返回了错误（HTTP " + res.status + "）。请检查凭据是否有效、余额是否充足、模型 ID 是否正确。" +
        (body ? " 服务方提示：" + body.slice(0, 300) : "")
      );
      err.statusCode = 502;
      err.code = "UPSTREAM_ERROR";
      throw err;
    }

    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : "";
    if (!content) {
      const err = new Error("AI 服务返回了空内容，请稍后重试。");
      err.statusCode = 502;
      err.code = "EMPTY_RESPONSE";
      throw err;
    }
    return content;
  } catch (e) {
    if (e.name === "AbortError") {
      const err = new Error("AI 请求超时（超过 " + Math.round(LLM_TIMEOUT_MS / 1000) + " 秒），请稍后重试或换一个更快的模型。");
      err.statusCode = 504;
      err.code = "TIMEOUT";
      throw err;
    }
    if (e.statusCode) throw e;
    const err = new Error("无法连接 AI 服务：" + (e.cause && e.cause.code ? e.cause.code + " " : "") + e.message);
    err.statusCode = 502;
    err.code = "NETWORK_ERROR";
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function parseModelJson(content) {
  try {
    return extractJson(content);
  } catch (pe) {
    if (pe.statusCode) throw pe;
    throw httpError(502, "BAD_RESPONSE", "AI 返回的内容无法使用：" + pe.message + "，请重试一次。");
  }
}

async function requestPlan(payload) {
  const content = await callModel([
    { role: "system", content: "你是一位严谨的摄影指导，只输出符合要求的 JSON。" },
    { role: "user", content: buildPrompt(payload) }
  ], 0.8);
  return normalizePlan(parseModelJson(content));
}

async function requestDiagnosis(dataUrl) {
  const content = await callModel([
    { role: "system", content: "你是一位严谨的照片诊断师，只输出符合要求的 JSON。" },
    {
      role: "user",
      content: [
        { type: "text", text: buildDiagnosePrompt() },
        // detail:low 单图最多约 1280 tokens，控制速度与成本；诊断整体氛围足够用
        { type: "image_url", image_url: { url: dataUrl, detail: "low" } }
      ]
    }
  ], 0.4);
  return normalizeDiagnosis(parseModelJson(content));
}

async function requestNextShot(dataUrl) {
  const content = await callModel([
    { role: "system", content: "你是一位严谨的现场拍摄教练，只输出符合要求的 JSON。" },
    {
      role: "user",
      content: [
        { type: "text", text: buildNextShotPrompt() },
        { type: "image_url", image_url: { url: dataUrl, detail: "low" } }
      ]
    }
  ], 0.4);
  return normalizeNextShot(parseModelJson(content));
}

/* ---------------------------------------------------------
 * 视觉参考图检索（任务 3.3.2，仅后端）
 *
 * 图源：Wikimedia Commons 为主，Openverse 为备（Commons 无合格
 * 结果或请求失败时才调用）。两者都免 API Key，返回的每张图都带
 * 机器可读的许可证与作者元数据，可逐图核实授权（而不是笼统信任平台）。
 *
 * 许可证白名单：CC0 / Public Domain / CC BY / CC BY-SA。
 * NC、ND、GFDL 及一切自定义授权一律拒绝。
 *
 * 检索失败不影响文字方案：调用方拿到非 200 时自行降级即可。
 * 测试可用环境变量覆盖上游地址：WIKI_API_BASE / OPENVERSE_API_BASE /
 * REF_SOURCES / REF_TIMEOUT_MS / REF_CACHE_TTL_MS。
 * ------------------------------------------------------- */
const REF_TIMEOUT_MS = Number(process.env.REF_TIMEOUT_MS || 8000);
const REF_CACHE_TTL_MS = Number(process.env.REF_CACHE_TTL_MS || 24 * 60 * 60 * 1000);
const REF_EMPTY_CACHE_TTL_MS = Number(process.env.REF_EMPTY_CACHE_TTL_MS || 10 * 60 * 1000);
const WIKI_API_BASE = process.env.WIKI_API_BASE || "https://commons.wikimedia.org/w/api.php";
const OPENVERSE_API_BASE = process.env.OPENVERSE_API_BASE || "https://api.openverse.org/v1/images/";
const REF_MAX_RESULTS = 3;
// Commons 政策要求匿名请求带可识别的 User-Agent
const REF_USER_AGENT = "FrameFlow/1.0 (local educational photography app; zero-dependency Node.js)";

// Commons 图片域名白名单；测试覆盖 WIKI_API_BASE 时，同源图片也放行
const COMMONS_IMAGE_HOSTS = new Set(["upload.wikimedia.org"]);
if (process.env.WIKI_API_BASE) {
  try { COMMONS_IMAGE_HOSTS.add(new URL(WIKI_API_BASE).hostname); } catch (e) { /* 覆盖值非法时保持默认白名单 */ }
}

async function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (e) {
    if (e.name === "AbortError") {
      throw httpError(504, "TIMEOUT", "图源请求超时（超过 " + Math.round(ms / 1000) + " 秒），请稍后再试。");
    }
    throw httpError(502, "NETWORK_ERROR", "无法连接图源服务：" + (e.cause && e.cause.code ? e.cause.code + " " : "") + e.message);
  } finally {
    clearTimeout(timer);
  }
}

// 只接受 https；本机回环的 http 仅供隔离测试的 mock 图源使用
function isSafePageUrl(u) {
  let p;
  try { p = new URL(u); } catch (e) { return false; }
  if (p.protocol === "https:") return true;
  return p.protocol === "http:" && (p.hostname === "localhost" || p.hostname === "127.0.0.1");
}

function isAllowedCommonsImageUrl(u) {
  let p;
  try { p = new URL(u); } catch (e) { return false; }
  if (p.protocol !== "https:" && p.protocol !== "http:") return false;
  if (p.protocol === "http:" && p.hostname !== "localhost" && p.hostname !== "127.0.0.1") return false;
  return COMMONS_IMAGE_HOSTS.has(p.hostname) || p.hostname === "localhost" || p.hostname === "127.0.0.1";
}

// Commons 的 Artist 字段是 HTML 片段，转成纯文本
function stripHtml(s) {
  return String(s == null ? "" : s)
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 逐图核实许可证：只有白名单内的授权才返回 {name, url}，否则 null（拒绝）
function classifyLicense(shortName) {
  const s = String(shortName == null ? "" : shortName).trim();
  if (!s) return null;
  let m;
  if ((m = /^CC0(?:\s*([\d.]+))?/i.exec(s))) {
    return { name: "CC0 " + (m[1] || "1.0"), url: "https://creativecommons.org/publicdomain/zero/1.0/" };
  }
  if (/^public\s*domain/i.test(s) || /^pd\b/i.test(s)) {
    return { name: s.replace(/\s+/g, " ").slice(0, 80), url: "https://commons.wikimedia.org/wiki/Help:Public_domain" };
  }
  if ((m = /^CC[\s-]BY-SA\s*([\d.]+)/i.exec(s))) {
    return { name: "CC BY-SA " + m[1], url: "https://creativecommons.org/licenses/by-sa/" + m[1] + "/" };
  }
  if ((m = /^CC[\s-]BY\s*([\d.]+)/i.exec(s))) {
    return { name: "CC BY " + m[1], url: "https://creativecommons.org/licenses/by/" + m[1] + "/" };
  }
  return null; // NC / ND / GFDL / 自定义授权等一律不接受
}

async function searchCommons(query, limit) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    redirects: "1",
    generator: "search",
    gsrsearch: query,
    gsrnamespace: "6",
    gsrlimit: "20",
    prop: "imageinfo",
    iiprop: "url|extmetadata|mime",
    iiurlwidth: "900"
  });
  const res = await fetchWithTimeout(
    WIKI_API_BASE + "?" + params.toString(),
    { headers: { "User-Agent": REF_USER_AGENT, Accept: "application/json" } },
    REF_TIMEOUT_MS
  );
  if (res.status === 429) {
    throw httpError(502, "RATE_LIMITED", "Wikimedia Commons 返回 429 限流，请稍后再试。");
  }
  if (!res.ok) {
    throw httpError(502, "UPSTREAM_ERROR", "Wikimedia Commons 返回 HTTP " + res.status + "，暂时无法检索。");
  }
  const data = await res.json().catch(() => null);
  const pages = data && data.query && data.query.pages ? Object.values(data.query.pages) : [];

  const refs = [];
  for (const page of pages) {
    if (refs.length >= limit) break;
    const info = page.imageinfo && page.imageinfo[0];
    if (!info) continue;
    if (!/^image\/(jpeg|png|webp)$/.test(String(info.mime || ""))) continue;

    const meta = info.extmetadata || {};
    const lic = classifyLicense(meta.LicenseShortName && meta.LicenseShortName.value);
    if (!lic) continue;

    const title = String(page.title || "").replace(/^File:/i, "").trim();
    const author = stripHtml(meta.Artist && meta.Artist.value).slice(0, 120);
    const thumb = String(info.thumburl || "");
    const image = String(info.url || "");
    const pageUrl = String(info.descriptionurl || "");
    // 任一关键字段缺失或 URL 不在白名单内：跳过这条，宁缺毋滥
    if (!title || !author) continue;
    if (!isAllowedCommonsImageUrl(thumb) || !isAllowedCommonsImageUrl(image)) continue;
    if (!isSafePageUrl(pageUrl)) continue;

    refs.push({ title: title.slice(0, 160), thumb, image, author, license: lic.name, licenseUrl: lic.url, pageUrl, source: "Wikimedia Commons" });
  }
  return refs;
}

function classifyOpenverseLicense(license, version, licenseUrl) {
  const key = String(license || "").toLowerCase();
  const v = String(version || "").trim() || "4.0";
  let lic = null;
  if (key === "cc0") lic = { name: "CC0 " + (String(version || "").trim() || "1.0"), url: "https://creativecommons.org/publicdomain/zero/1.0/" };
  else if (key === "pdm" || key === "public-domain-mark") lic = { name: "Public Domain Mark " + (String(version || "").trim() || "1.0"), url: "https://creativecommons.org/publicdomain/mark/1.0/" };
  else if (key === "by") lic = { name: "CC BY " + v, url: "https://creativecommons.org/licenses/by/" + v + "/" };
  else if (key === "by-sa") lic = { name: "CC BY-SA " + v, url: "https://creativecommons.org/licenses/by-sa/" + v + "/" };
  if (!lic) return null;
  if (licenseUrl && isSafePageUrl(String(licenseUrl))) lic.url = String(licenseUrl);
  return lic;
}

async function searchOpenverse(query, limit) {
  const params = new URLSearchParams({
    q: query,
    license: "cc0,by,by-sa,pdm",
    // 默认为空时上游会混入插画/图标等其它类型
    category: "photograph",
    // 与上面的白名单取交集：只保留允许商用的授权
    license_type: "commercial",
    page_size: String(Math.min(Math.max(limit * 4, 12), 20))
  });
  const res = await fetchWithTimeout(
    OPENVERSE_API_BASE.replace(/\/+$/, "") + "/?" + params.toString(),
    { headers: { "User-Agent": REF_USER_AGENT, Accept: "application/json" } },
    REF_TIMEOUT_MS
  );
  if (res.status === 429) {
    throw httpError(502, "RATE_LIMITED", "Openverse 返回 429 限流（匿名档限额较低），请稍后再试。");
  }
  if (!res.ok) {
    throw httpError(502, "UPSTREAM_ERROR", "Openverse 返回 HTTP " + res.status + "，暂时无法检索。");
  }
  const data = await res.json().catch(() => null);
  const items = data && Array.isArray(data.results) ? data.results : [];

  const refs = [];
  for (const item of items) {
    if (refs.length >= limit) break;
    if (!item || typeof item !== "object") continue;

    const lic = classifyOpenverseLicense(item.license, item.license_version, item.license_url);
    if (!lic) continue;

    const title = String(item.title || "").trim();
    const author = String(item.creator || "").trim().slice(0, 120);
    const image = String(item.url || "");
    const thumb = String(item.thumbnail || "").trim() || image;
    const pageUrl = String(item.foreign_landing_url || "");
    if (!title || !author) continue;
    if (!isSafePageUrl(image) || !isSafePageUrl(thumb) || !isSafePageUrl(pageUrl)) continue;

    refs.push({
      title: title.slice(0, 160),
      thumb,
      image,
      author,
      license: lic.name,
      licenseUrl: lic.url,
      pageUrl,
      source: "Openverse",
      origin: String(item.source || "").trim() || null
    });
  }
  return refs;
}

/* 缓存：内存 Map，成功结果 24h，空结果 10min（防反复打上游），
 * 失败结果不缓存。超过上限时按插入顺序淘汰最旧一条。 */
const refCache = new Map();
const REF_CACHE_MAX_ENTRIES = 200;

function refCacheGet(key) {
  const hit = refCache.get(key);
  if (!hit) return null;
  const ttl = hit.refs.length ? REF_CACHE_TTL_MS : REF_EMPTY_CACHE_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    refCache.delete(key);
    return null;
  }
  return hit;
}

function refCacheSet(key, refs, provider) {
  if (!refCache.has(key) && refCache.size >= REF_CACHE_MAX_ENTRIES) {
    refCache.delete(refCache.keys().next().value);
  }
  refCache.set(key, { at: Date.now(), refs, provider });
}

async function searchRefs(query, limit) {
  const key = query.toLowerCase();
  const hit = refCacheGet(key);
  if (hit) return { provider: hit.provider, refs: hit.refs.slice(0, limit), cached: true };

  const sources = String(process.env.REF_SOURCES || "commons,openverse")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const failures = [];
  let provider = null;
  let refs = [];

  if (sources.includes("commons")) {
    try {
      refs = await searchCommons(query, REF_MAX_RESULTS);
      if (refs.length) provider = "commons";
    } catch (e) {
      failures.push({ source: "Commons", message: e.message, code: e.code || "UNKNOWN" });
    }
  }
  // 优先 Commons：只有它没有合格结果或请求失败时才动用 Openverse
  if (!refs.length && sources.includes("openverse")) {
    try {
      refs = await searchOpenverse(query, REF_MAX_RESULTS);
      if (refs.length) provider = "openverse";
    } catch (e) {
      failures.push({ source: "Openverse", message: e.message, code: e.code || "UNKNOWN" });
    }
  }

  /* 所有启用的图源都请求失败：如实报错（不缓存失败结果），并按上游错误类型
   * 透传状态码；只要有一个源正常返回过（哪怕 0 条），就按空结果 200 处理。
   * 优先级：限流 > 连不上 > 全部超时 > 其它上游异常。 */
  if (!refs.length && sources.length && failures.length >= sources.length) {
    const codes = failures.map((f) => f.code);
    let code = "UPSTREAM_ERROR";
    let status = 502;
    if (codes.includes("RATE_LIMITED")) { code = "RATE_LIMITED"; status = 429; }
    else if (codes.includes("NETWORK_ERROR")) { code = "NETWORK_ERROR"; }
    else if (codes.every((c) => c === "TIMEOUT")) { code = "TIMEOUT"; status = 504; }
    throw httpError(status, code, "图片参考检索失败——" + failures.map((f) => f.source + "：" + f.message).join("；"));
  }

  refCacheSet(key, refs, provider);
  return { provider, refs: refs.slice(0, limit), cached: false };
}

/* ---------------------------------------------------------
 * NASA 视觉参考图（任务 3.3.1.2 方案 A：仅作特定题材的补充图源）
 *
 * 与 /api/ref 完全独立：授权语义不同（NASA 无逐图 CC 许可证字段），
 * 因此不复用 classifyLicense，也不触碰 Commons / Openverse 现有实现。
 * A.1 修正：NASA 素材不统一标注为 Public Domain / CC0 / 可商用，
 * 授权文案只说明来源，具体使用权限以原始作品页为准（licenseStatus
 * = unverified_see_source_page）。
 *
 * 题材门禁：只有匹配到下方题材表的拍摄主题才会向 NASA 发请求；
 * 优先题材须通过元数据核验（verificationStatus=metadata_only）；
 * 有条件题材在 Phase C 实际图片内容核验就绪前一律返回空（pending），
 * 不用关键词匹配冒充视觉核验。
 *
 * 测试可用环境变量覆盖：NASA_API_BASE / NASA_TIMEOUT_MS。
 * ------------------------------------------------------- */
const NASA_API_BASE = (process.env.NASA_API_BASE || "https://images-api.nasa.gov").replace(/\/+$/, "");
// 实测 NASA 偶发秒级抖动，超时比 /api/ref 略放宽
const NASA_TIMEOUT_MS = Number(process.env.NASA_TIMEOUT_MS || 10000);
const NASA_LICENSE = {
  // A.1 修正：不把 NASA 素材统一认定为 CC0 / Public Domain / 可商用，
  // 具体使用权限以原始作品页说明为准
  name: "NASA 来源素材｜具体使用权限需核对原始说明",
  url: "https://www.nasa.gov/nasa-brand-center/images-and-media/"
};
const NASA_LICENSE_STATUS = "unverified_see_source_page";
const NASA_NOTICE = "可能含第三方版权素材、可识别人物、NASA 标识或其他使用限制，具体权限以 NASA 原始作品页与官方使用指南为准；本站展示仅作拍摄灵感参考，不构成下载、转载或商业使用授权。";
const NASA_PERSON_NOTICE = "含可识别人物，仅作构图参考；可能含第三方版权、NASA 标识或其他使用限制，具体权限以 NASA 原始作品页为准；本站展示仅作拍摄灵感参考，不构成下载、转载或商业使用授权。";

/* C.1 中文辅助标题与元数据价值说明（NASA 专属，不影响检索/核验/授权逻辑）。
 * 翻译失败一律静默降级为只显示英文原题；纯 NASA ID 标题不送翻译，
 * 绝不把它改写成图片描述。中文标题是翻译，不是内容核验——
 * verificationStatus 保持 metadata_only，不因本功能有任何变化。
 * 测试可用 NASA_TRANSLATE_TIMEOUT_MS 覆盖翻译超时（仅影响翻译环节）。 */
const NASA_TRANSLATE_TIMEOUT_MS = Number(process.env.NASA_TRANSLATE_TIMEOUT_MS || 8000);

// 元数据价值关键词：只在标题/描述/关键词确实提到该词时如实标注，
// 措辞为「元数据提及」，不宣称看过画面内容
const NASA_VALUE_TOKENS = [
  [/milky way/i, "银河"],
  [/aurora/i, "极光"],
  [/airglow/i, "气辉"],
  [/eclipse/i, "食象"],
  [/\blaunch|launching|launched\b/i, "发射"],
  [/spacewalk|extravehicular|\beva\b/i, "舱外活动"],
  [/space station|\biss\b/i, "空间站"],
  [/\bmoon\b|lunar/i, "月球"],
  [/\bmars\b/i, "火星"],
  [/city lights/i, "城市灯光"],
  [/sunset|sunrise/i, "日出日落"],
  [/\bclouds?\b/i, "云层"],
  [/\bearth\b/i, "地球"],
  [/galaxy|galactic/i, "星系"],
  [/nebula/i, "星云"],
  [/comet/i, "彗星"],
  [/asteroid/i, "小行星"],
  [/satellite/i, "卫星"],
  [/astronaut/i, "宇航员"],
  [/volcano/i, "火山"],
  [/glacier/i, "冰川"],
  [/desert/i, "沙漠"],
  [/canyon/i, "峡谷"],
  [/coast|shoreline/i, "海岸线"]
];

function nasaValueNote(searchableText) {
  const hits = [];
  for (const pair of NASA_VALUE_TOKENS) {
    if (pair[0].test(searchableText)) hits.push(pair[1]);
    if (hits.length >= 3) break;
  }
  return hits.length ? "标题/描述/关键词提及：" + hits.join("、") : null;
}

// 标题就是素材编号本身（如 iss071e611938）——没有可翻译的语义，保持原样
function nasaTitleIsIdOnly(title, nasaId) {
  const t = String(title || "").trim().toLowerCase();
  return !t || t === String(nasaId || "").trim().toLowerCase();
}

// NASA 专属的轻量翻译调用：复用现有 Ark 配置与超时工具，但独立短超时、
// 全失败面返回 null——翻译任何异常都不得影响参考图主链路
async function nasaTranslateTitles(titles) {
  if (!titles.length) return null;
  const cfg = aiConfig();
  if (!cfg.apiKey || !cfg.model) return null;
  try {
    const res = await fetchWithTimeout(cfg.baseUrl + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{
          role: "user",
          content: "把下列 NASA 影像英文标题逐条翻译成简洁的简体中文。只翻译标题本身的含义，" +
            "不要根据标题扩写、想象或补充任何画面内容描述。只返回 JSON，格式：{\"zh\": [\"译文1\", \"译文2\"]}，" +
            "zh 数组长度必须等于输入条数并严格保持同样顺序。\n标题：\n" +
            titles.map((t, i) => (i + 1) + ". " + t).join("\n")
        }],
        temperature: 0.2,
        thinking: { type: "disabled" },
        stream: false
      })
    }, NASA_TRANSLATE_TIMEOUT_MS);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const text = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    if (!text) return null;
    const parsed = extractJson(String(text));
    const arr = parsed && parsed.zh;
    if (!Array.isArray(arr) || arr.length !== titles.length) return null;
    const zh = arr.map((v) => String(v == null ? "" : v).trim());
    // 任一条缺失、超长或夹带格式杂物都可能意味着错位/编造——整批丢弃，避免错绑
    if (zh.some((v) => !v || v.length > 60 || /https?:|[\{\}<>`]/.test(v))) return null;
    return zh;
  } catch (e) {
    return null;
  }
}

// NASA 图片域名白名单；测试覆盖 NASA_API_BASE 时，同源图片也放行
const NASA_IMAGE_HOSTS = new Set(["images-assets.nasa.gov"]);
if (process.env.NASA_API_BASE) {
  try { NASA_IMAGE_HOSTS.add(new URL(NASA_API_BASE).hostname); } catch (e) { /* 覆盖值非法时保持默认白名单 */ }
}

// 题材表：preferred 直接检索（元数据核验 + 图片 URL 校验 + 作者校验）；
// conditional 的元数据命中仅代表“待图片内容核验”——在 Phase C 视觉核验
// 就绪之前一律不返回图片，也不发上游请求（宁缺毋滥，不用关键词冒充视觉核验）。
// 不在表内的题材（人像/街拍/美食/静物/室内等）一律不检索 NASA。
const NASA_TOPICS = [
  { id: "space",     tier: "preferred",  zh: ["太空", "宇宙", "深空"], query: "outer space", verify: /space|star|galaxy|nebula|cosmos/i },
  { id: "stars",     tier: "preferred",  zh: ["星空", "银河", "星轨", "繁星"], query: "starry sky milky way", verify: /star|milky way|galaxy|sky/i },
  { id: "launch",    tier: "preferred",  zh: ["航天", "火箭", "发射", "飞船", "空间站"], query: "rocket launch space station", verify: /rocket|launch|space station|spacecraft/i },
  { id: "astronaut", tier: "preferred",  zh: ["宇航员", "航天员"], query: "astronaut", verify: /astronaut|crew|spacewalk/i, person: true },
  { id: "moon",      tier: "preferred",  zh: ["月球", "月亮", "月面"], query: "moon surface", verify: /moon|lunar/i },
  { id: "mars",      tier: "preferred",  zh: ["火星"], query: "mars surface", verify: /mars/i },
  { id: "satellite", tier: "preferred",  zh: ["卫星影像", "卫星"], query: "satellite earth observation", verify: /satellite|earth|observation/i },
  { id: "earth",     tier: "preferred",  zh: ["地球", "蓝色星球"], query: "earth from space", verify: /earth|planet/i },
  { id: "aerial",    tier: "preferred",  zh: ["航拍", "俯瞰大地"], query: "aerial view of earth landscape", verify: /earth|terrain|landscape|coast|island|river|mountain|desert|glacier|canyon|valley|dune|lake|volcano/i },
  { id: "sunset",    tier: "conditional", zh: ["日落", "夕阳", "晚霞", "日出", "朝霞"], query: "sunset from space", verify: /sunset|sunrise|twilight|dusk|dawn|limb/i },
  { id: "clouds",    tier: "conditional", zh: ["云层", "云海", "云"], query: "cloud formations from space", verify: /cloud/i },
  { id: "landscape", tier: "conditional", zh: ["自然景观", "山川", "山脉", "沙漠", "冰川", "海岸", "峡谷", "河流", "湖泊", "火山"], query: "natural landscape earth from space", verify: /desert|glacier|mountain|coast|canyon|river|lake|volcano|island|valley|dune/i },
  { id: "citynight", tier: "conditional", zh: ["城市夜景", "夜景", "灯火", "城市灯光"], query: "city lights at night from space", verify: /city lights|night|urban|city/i }
];

function matchNasaTopic(text) {
  const s = String(text || "");
  for (const t of NASA_TOPICS) {
    if (t.zh.some((k) => s.includes(k))) return t;
  }
  return null;
}

// NASA 上游请求：超时/网络抖动自动重试一次（实测 api.nasa.gov 偶发瞬时超时）
async function nasaFetchJson(url, label) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { headers: { "User-Agent": REF_USER_AGENT, Accept: "application/json" } }, NASA_TIMEOUT_MS);
      if (res.status === 429) throw httpError(502, "RATE_LIMITED", label + "返回 429 限流，请稍后再试。");
      if (!res.ok) throw httpError(502, "UPSTREAM_ERROR", label + "返回 HTTP " + res.status + "，暂时无法检索。");
      const data = await res.json().catch(() => null);
      if (!data) throw httpError(502, "BAD_DATA", label + "返回的内容不是有效 JSON。");
      return data;
    } catch (e) {
      if (e.code === "TIMEOUT" || e.code === "NETWORK_ERROR") { lastErr = e; continue; }
      throw e;
    }
  }
  throw lastErr;
}

// asset 接口返回 http:// 的 href，统一改写为 https 并校验域名白名单；
// 展示用 ~medium（实测约 400KB 加载快），小图用 ~thumb，原图 ~orig 供跳转
function pickNasaAssetUrls(assetItems) {
  const hrefs = (Array.isArray(assetItems) ? assetItems : [])
    .map((it) => String((it && it.href) || "").replace(/^http:\/\//i, "https://"))
    .filter((u) => {
      try { const p = new URL(u); return p.protocol === "https:" && NASA_IMAGE_HOSTS.has(p.hostname); }
      catch (e) { return false; }
    });
  const find = (tag) => hrefs.find((u) => u.includes(tag)) || "";
  const image = find("~medium.") || find("~large.") || find("~orig.");
  if (!image) return null;
  return { image, thumb: find("~thumb.") || image, orig: find("~orig.") || image };
}

function nasaSearchableText(d) {
  return [d.title, d.description, Array.isArray(d.keywords) ? d.keywords.join(" ") : ""].join(" ");
}

/* NASA 独立缓存：策略与 /api/ref 相同（命中 24h / 空 10min / 失败不缓存），
 * 但用单独的 Map，绝不与 Commons/Openverse 的缓存混键。 */
const nasaRefCache = new Map();

function nasaCacheGet(key) {
  const hit = nasaRefCache.get(key);
  if (!hit) return null;
  const ttl = hit.refs.length ? REF_CACHE_TTL_MS : REF_EMPTY_CACHE_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    nasaRefCache.delete(key);
    return null;
  }
  return hit;
}

function nasaCacheSet(key, refs, zhState) {
  if (!nasaRefCache.has(key) && nasaRefCache.size >= REF_CACHE_MAX_ENTRIES) {
    nasaRefCache.delete(nasaRefCache.keys().next().value);
  }
  // zh 记录本批次的翻译结果状态（done/failed/id_only/empty），
  // 缓存命中时不再重复翻译；titleZh 已直接写入对应 ref 对象
  nasaRefCache.set(key, { at: Date.now(), refs, zh: zhState || (refs.length ? "failed" : "empty") });
}

async function searchNasa(query, limit, page) {
  const topic = matchNasaTopic(query);
  // 题材不匹配：不发任何上游请求，如实返回空（禁止为凑数展示无关图片）
  if (!topic) {
    return { matched: false, refs: [], cached: false, verificationStatus: "not_applicable", verificationNote: null, category: null };
  }

  // 有条件题材（日落/云层/自然景观/城市夜景）：元数据命中不能证明实际画面
  // 符合主题。Phase C 视觉核验就绪前，不返回未经图片内容核验的图片。
  // 该门禁与 page 无关：任何页码都不能绕过。
  if (topic.tier === "conditional") {
    return {
      matched: true,
      refs: [],
      cached: false,
      verificationStatus: "pending",
      verificationNote: "该题材需要对实际图片内容进行核验，当前仅能完成元数据匹配，暂未返回图片。",
      category: topic.id
    };
  }

  // B.4 分页：缓存键包含题材与页码，各页独立缓存；page 已在路由层安全钳制
  const key = "nasa:" + topic.id + ":" + page;
  const hit = nasaCacheGet(key);
  if (hit) {
    return {
      matched: true,
      refs: hit.refs.slice(0, limit),
      cached: true,
      verificationStatus: hit.refs.length ? "metadata_only" : "rejected",
      verificationNote: hit.refs.length ? null : "候选条目未通过元数据核验，或上游无可用结果。",
      category: topic.id
    };
  }

  const searchParams = new URLSearchParams({ q: topic.query, media_type: "image", page_size: "12" });
  if (page > 1) searchParams.set("page", String(page));
  const searchData = await nasaFetchJson(NASA_API_BASE + "/search?" + searchParams.toString(), "NASA 搜索接口");
  const rawItems = searchData && searchData.collection && Array.isArray(searchData.collection.items)
    ? searchData.collection.items
    : [];

  const refs = [];
  const toTranslate = []; // C.1：有真实英文标题（非纯 ID）的条目才进入翻译
  const seenIds = new Set(); // NASA 搜索会返回重复条目，按 nasa_id 去重
  for (const wrap of rawItems) {
    if (refs.length >= limit) break;
    const d = wrap && wrap.data && wrap.data[0];
    if (!d || typeof d !== "object") continue;

    const nasaId = String(d.nasa_id || "").trim();
    const title = stripHtml(d.title).slice(0, 160);
    if (!nasaId || !title) continue;
    if (seenIds.has(nasaId)) continue;
    seenIds.add(nasaId);
    // 内容核验：标题/描述/关键词必须真实命中题材 token，不能只凭查询词回填
    const searchText = nasaSearchableText(d);
    if (!topic.verify.test(searchText)) continue;

    // 单张图的 asset 失败不拖垮整体：跳过继续下一条
    let urls = null;
    try {
      const assetData = await nasaFetchJson(NASA_API_BASE + "/asset/" + encodeURIComponent(nasaId), "NASA asset 接口");
      urls = pickNasaAssetUrls(assetData && assetData.collection && assetData.collection.items);
    } catch (e) { continue; }
    if (!urls) continue;

    // 作者：photographer 为空时回退来源机构 center，并用 authorType 显式区分（不冒充摄影者）
    const photographer = stripHtml(d.photographer).slice(0, 120);
    const center = stripHtml(d.center).slice(0, 60);
    if (!photographer && !center) continue;

    const date = String(d.date_created || "").slice(0, 10);
    refs.push({
      title,
      thumb: urls.thumb,
      image: urls.image,
      orig: urls.orig,
      author: photographer || center,
      authorType: photographer ? "photographer" : "center",
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      license: NASA_LICENSE.name,
      licenseUrl: NASA_LICENSE.url,
      licenseStatus: NASA_LICENSE_STATUS,
      pageUrl: "https://images.nasa.gov/details/" + encodeURIComponent(nasaId),
      source: "NASA Images",
      notice: topic.person ? NASA_PERSON_NOTICE : NASA_NOTICE,
      // 优先题材：仅完成元数据核验，未做实际图片内容核验（Phase C 引入后才可能是 visual_verified）
      verificationStatus: "metadata_only",
      verificationMethod: "nasa_metadata(title/description/keywords)",
      // C.1 新增（向后兼容的可选字段）：依据元数据的价值提示，非看图结论
      valueNote: nasaValueNote(searchText)
    });
    if (!nasaTitleIsIdOnly(title, nasaId)) toTranslate.push(refs[refs.length - 1]);
  }

  // C.1 中文辅助标题：本批一次翻译调用（最多 3 条），按输入顺序严格绑定；
  // 失败/id-only 一律降级为只显示英文原题，不重试、不抛错
  let zhState = refs.length ? "id_only" : "empty";
  if (toTranslate.length) {
    const zh = await nasaTranslateTitles(toTranslate.map((r) => r.title));
    if (zh) {
      toTranslate.forEach((r, i) => { r.titleZh = zh[i]; });
      zhState = "done";
    } else {
      zhState = "failed";
    }
  }

  nasaCacheSet(key, refs, zhState);
  return {
    matched: true,
    refs: refs.slice(0, limit),
    cached: false,
    verificationStatus: refs.length ? "metadata_only" : "rejected",
    verificationNote: refs.length ? null : "候选条目未通过元数据核验，或上游无可用结果。",
    category: topic.id
  };
}

/* ---------------------------------------------------------
 * HTTP 层
 * ------------------------------------------------------- */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8"
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        // 按「实际累计接收字节」中断，chunked / 无 Content-Length 的请求同样绕不过去。
        // 只拒绝并停止收集，不销毁连接，否则客户端收不到响应。
        reject(httpError(413, "PAYLOAD_TOO_LARGE", "请求体超过上限 " + maxBytes + " 字节"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const target = path.resolve(ROOT, rel);

  // 只允许访问本项目目录内的文件，且不允许读取 .env 等隐藏文件
  if (!target.startsWith(ROOT + path.sep) && path.basename(target) !== path.basename(ROOT)) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }
  if (path.basename(target).startsWith(".")) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(target).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    res.end(data);
  });
}

/* =========================================================
 * 访问保护（仅部署副本，原项目不含本段）
 * scrypt 口令校验 + HMAC-SHA256 无状态 Cookie + 会话级限额 + AI 并发闸门。
 * 缺配置即整站拒绝（fail-closed），日志只打状态、绝不打密码/Cookie/密钥。
 * ========================================================= */
const crypto = require("node:crypto");
const readline = require("node:readline");

const COOKIE_NAME = "ff_session";
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT_KEYLEN = 32;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const GUARD = {
  pwdHash: String(process.env.FF_PASSWORD_HASH || "").trim(),
  secret: String(process.env.FF_SESSION_SECRET || "").trim(),
  // 会话有效期 2 小时：Cookie 的 Max-Age 与载荷里的过期时间戳都由这一个值派生，
  // 服务端校验（data.e <= now 即拒）与浏览器侧完全一致。取 2 小时是因为下面这条限制：
  // ⚠️ 退出登录的 jti 吊销记录只保存在内存里。Render 免费实例约 15 分钟无流量就休眠、
  //    随时可能重启或换实例，进程一起来吊销表就是空的——已退出但尚未过期的 Cookie
  //    会在剩余有效期内重新可用。因此不能声称「单会话退出后永久失效」，
  //    只能承诺「退出后当前进程内立即失效 + 最长 2 小时后必然失效」，
  //    需要真正跨重启失效请改用 FF_SESSION_VERSION（见下）轮换整批会话。
  ttlSec: Math.min(Math.max(Math.round(Number(process.env.FF_SESSION_TTL_HOURS || 2)) * 3600, 600), 7 * 24 * 3600),
  // 全局会话版本：写进 Cookie 签名里。改这个数字并重启，所有旧版本 Cookie 立即失效，
  // 不需要轮换 FF_SESSION_SECRET，也不依赖内存吊销表存活。默认 1。
  sessionVersion: String(process.env.FF_SESSION_VERSION || "1").trim().slice(0, 32) || "1",
  cookieSecure: process.env.FF_COOKIE_SECURE !== "false",
  maxUploadBytes: Math.min(Math.max(Number(process.env.FF_MAX_UPLOAD_MB || 8), 1), 64) * 1024 * 1024,
  aiConcurrency: Math.min(Math.max(Number(process.env.FF_AI_CONCURRENCY || 2), 1), 8),
  quotaOn: process.env.FF_QUOTA_LIMITS !== "off"
};
GUARD.ready = Boolean(GUARD.pwdHash && GUARD.secret);

// 超限判定与响应统一走这一处：带 Content-Length 的预检和按累计字节的中断
// 都返回 413 PAYLOAD_TOO_LARGE，避免 chunked 请求拿到 400。
function isBodyTooBig(err) {
  return Boolean(err) && err.code === "PAYLOAD_TOO_LARGE";
}

function sendTooLarge(res) {
  sendJson(res, 413, {
    error: "图片太大了，请压缩到 " + Math.round(GUARD.maxUploadBytes / (1024 * 1024)) + "MB 以内再试。",
    code: "PAYLOAD_TOO_LARGE"
  });
}

const LOGIN_FAIL_MAX = Number(process.env.FF_LOGIN_FAIL_MAX || 8);
const LOGIN_GLOBAL_MAX = Number(process.env.FF_LOGIN_GLOBAL_MAX || 40);
const LOGIN_WINDOW = 15 * MINUTE;
const LOGIN_DELAY_MS = 300;

// 各接口的滑动窗口 + 当日额度（按会话身份统计）。/api/plan 的两个数字可被环境变量覆盖，
// 仅用于安全测试时快速触发额度分支；不设置时默认值即上线值。
const PLAN_WINDOW_MAX = Math.max(Number(process.env.FF_PLAN_WINDOW_MAX || 2), 0);
const PLAN_DAY_MAX = Math.max(Number(process.env.FF_PLAN_DAY_MAX || 30), 0);

const API_RULES = {
  "/api/plan": { windowMs: 10 * MINUTE, windowMax: PLAN_WINDOW_MAX, dayMax: PLAN_DAY_MAX, ai: true, upload: false },
  "/api/diagnose": { windowMs: 10 * MINUTE, windowMax: 4, dayMax: 40, ai: true, upload: true },
  "/api/nextshot": { windowMs: 10 * MINUTE, windowMax: 6, dayMax: 60, ai: true, upload: true },
  "/api/ref": { windowMs: MINUTE, windowMax: 60, dayMax: 300, upload: false },
  "/api/nasa-ref": { windowMs: MINUTE, windowMax: 60, dayMax: 600, upload: false },
  "/api/config": { windowMs: 0, windowMax: 0, dayMax: 0, upload: false }
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 签名密钥 = HMAC(FF_SESSION_SECRET, "session-version=" + 版本号)。
// 版本一变，签名基钥随之改变，旧版本 Cookie 的签名校验必然失败 → 全量失效。
// 这样即便内存吊销表因重启清空，仍有一个不依赖内存的全局吊销手段。
function hmacKeyForVersion() {
  return crypto.createHmac("sha256", GUARD.secret).update("session-version=" + GUARD.sessionVersion).digest();
}

function hmacB64Url(text) {
  return crypto.createHmac("sha256", hmacKeyForVersion()).update(text).digest("base64url");
}

// 变长字符串的等时比较：先各自摘要成定长，再 timingSafeEqual
function safeEqStr(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function makePasswordHash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTS);
  return ["scrypt", SCRYPT_OPTS.N, SCRYPT_OPTS.r, SCRYPT_OPTS.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

function verifyPassword(input) {
  const bits = GUARD.pwdHash.split("$");
  if (bits.length !== 6 || bits[0] !== "scrypt") return false;
  const N = Number(bits[1]);
  const r = Number(bits[2]);
  const p = Number(bits[3]);
  const salt = Buffer.from(bits[4], "base64");
  const want = Buffer.from(bits[5], "base64");
  if (![N, r, p].every((v) => Number.isInteger(v) && v > 0)) return false;
  if (!salt.length || !want.length) return false;
  const got = crypto.scryptSync(String(input), salt, want.length, { N, r, p, maxmem: SCRYPT_OPTS.maxmem });
  return crypto.timingSafeEqual(got, want);
}

// 离线哈希模式：只生成 FF_PASSWORD_HASH 用的 scrypt 摘要，不监听任何端口。
const HASH_MODE = process.argv.includes("--hash-password");

function runHashPasswordCli() {
  // 口令只从标准输入读，避免落进命令行参数与 shell 历史
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("请输入测试密码（终端不会隐藏输入，请确认无人旁观），回车结束：");
  rl.question("> ", (answer) => {
    const pw = String(answer || "").replace(/\r?\n$/, "");
    if (pw.length < 8) {
      console.log("密码太短（至少 8 位），已取消。");
    } else {
      console.log("把下面这一整行填到 Render 的 FF_PASSWORD_HASH：");
      console.log(makePasswordHash(pw));
    }
    rl.close();
    process.exit(0);
  });
}

// 退出登录的 jti 吊销表：仅内存，无外部存储 → 进程重启/实例休眠后清空。
// 跨重启的全局失效手段是 FF_SESSION_VERSION（或轮换 FF_SESSION_SECRET），不是这张表。
const revoked = new Map();

function revokeSession(jti, exp) {
  revoked.set(jti, exp);
  if (revoked.size > 2000) {
    const now = Date.now();
    for (const [k, v] of revoked) {
      if (v <= now) revoked.delete(k);
    }
    while (revoked.size > 2000) {
      const oldest = revoked.keys().next().value;
      if (oldest === undefined) break;
      revoked.delete(oldest);
    }
  }
}

function isRevoked(jti) {
  const exp = revoked.get(jti);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    revoked.delete(jti);
    return false;
  }
  return true;
}

function newSessionCookie() {
  const exp = Date.now() + GUARD.ttlSec * 1000;
  const jti = crypto.randomBytes(12).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ v: 1, s: GUARD.sessionVersion, e: exp, j: jti }), "utf8").toString("base64url");
  return { value: "v1." + payload + "." + hmacB64Url("v1." + payload), exp, jti };
}

// 服务端失效的三道检查：签名（含会话版本绑定）→ 有效期 → jti 内存吊销表。
// ⚠️ 第三道只在本进程存活期间有效，重启即清空（见 GUARD.ttlSec 上方注释），
//    所以这里刻意不把「退出即永久失效」当成事实来依赖。
function verifySessionCookie(raw) {
  if (!raw || typeof raw !== "string" || raw.length > 512) return null;
  const bits = raw.split(".");
  if (bits.length !== 3 || bits[0] !== "v1") return null;
  if (!safeEqStr(bits[2], hmacB64Url(bits[0] + "." + bits[1]))) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(bits[1], "base64url").toString("utf8"));
  } catch (e) {
    return null;
  }
  if (!data || !Number.isFinite(data.e) || data.e <= Date.now()) return null;
  if (!safeEqStr(String(data.s ?? ""), GUARD.sessionVersion)) return null;
  if (typeof data.j !== "string" || !data.j.length || data.j.length > 64) return null;
  if (isRevoked(data.j)) return null;
  return data;
}

function readCookieValue(req) {
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return "";
}

function cookieHeader(value, maxAge) {
  const parts = [COOKIE_NAME + "=" + value, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + maxAge];
  if (GUARD.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

function clearedCookieHeader() {
  const parts = [COOKIE_NAME + "=", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT"];
  if (GUARD.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

// ⚠️ Render 的负载均衡挡在实例前面：socket 地址通常是平台代理，X-Forwarded-For 又是客户端可伪造的头。
// 因此这里只把它当作「登录失败的辅助维度」，绝不作为身份依据；身份只认签名 Cookie。
function clientIpHint(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xff || String(req.socket.remoteAddress || "unknown");
}

function clientIpKey(req) {
  return crypto.createHmac("sha256", GUARD.secret).update(clientIpHint(req)).digest("hex").slice(0, 16);
}

const windows = new Map();

function quotaStatus(key, max, windowMs) {
  if (!GUARD.quotaOn || !(max > 0)) return { allowed: true, retryAfter: 0 };
  const hits = windows.get(key);
  if (!hits || !hits.length) return { allowed: true, retryAfter: 0 };
  const now = Date.now();
  const cut = now - windowMs;
  while (hits.length && hits[0] <= cut) hits.shift();
  if (hits.length >= max) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)) };
  }
  return { allowed: true, retryAfter: 0 };
}

function quotaRecord(key, windowMs) {
  const now = Date.now();
  let hits = windows.get(key);
  if (!hits) {
    hits = [];
    windows.set(key, hits);
  }
  hits.push(now);
  if (windows.size > 4000) {
    const cut = now - DAY;
    for (const [k, arr] of windows) {
      if (!arr.length || arr[arr.length - 1] <= cut) windows.delete(k);
    }
    while (windows.size > 4000) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
  }
}

let aiInflight = 0;
const aiBySession = new Map();

function releaseAiSlot(jti, releaseOnce) {
  if (releaseOnce.done) return;
  releaseOnce.done = true;
  aiInflight = Math.max(0, aiInflight - 1);
  const left = (aiBySession.get(jti) || 1) - 1;
  if (left > 0) aiBySession.set(jti, left);
  else aiBySession.delete(jti);
}

function waitText(seconds) {
  if (seconds >= 3600) return Math.ceil(seconds / 3600) + " 小时";
  if (seconds >= 60) return Math.ceil(seconds / 60) + " 分钟";
  return String(seconds) + " 秒";
}

function sendGuardHtml(res, status, html) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"
  });
  res.end(body);
}

// 登录页：纯 HTML 表单，无 JavaScript，不回显任何用户输入
function gatePage(note) {
  const safeNote = String(note || "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const tip = safeNote
    ? '<p class="bad">' + safeNote + "</p>"
    : '<p class="lead">这是一份内部测试版本，需要先输入测试密码。</p>';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + "<title>FrameFlow · 访问验证</title><style>"
    + "html{background:#f6f3ee;color:#2b2b2b;font:16px/1.75 'Noto Serif SC','Songti SC',serif}"
    + "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:32px 20px}"
    + ".card{width:100%;max-width:420px;background:#fffdf9;border:1px solid #e3ddd2;padding:36px 32px;"
    + "box-shadow:0 12px 32px rgba(0,0,0,.06)}"
    + "h1{margin:0 0 6px;font-size:21px;font-weight:500;letter-spacing:.08em}"
    + ".sub{margin:0 0 22px;font-size:12px;letter-spacing:.2em;color:#9a8f7f;text-transform:uppercase}"
    + "label{display:block;margin:0 0 8px;font-size:14px}"
    + "input{width:100%;box-sizing:border-box;padding:12px 14px;font:inherit;background:#fff;"
    + "border:1px solid #d8d0c3;border-radius:0}"
    + "button{margin-top:18px;width:100%;padding:12px;font:inherit;letter-spacing:.1em;cursor:pointer;"
    + "background:#2b2b2b;color:#f6f3ee;border:0}"
    + ".bad{color:#a4443c;font-size:14px;margin:0 0 18px}"
    + ".lead{color:#6b6257;font-size:14px;margin:0 0 18px}"
    + ".fine{margin:20px 0 0;font-size:12px;color:#9a8f7f;line-height:1.7}"
    + "</style></head><body><main class=\"card\"><h1>FrameFlow</h1>"
    + '<p class="sub">Photo Direction Test</p>' + tip
    + '<form method="post" action="/auth/login"><label for="pw">测试密码</label>'
    + '<input id="pw" name="password" type="password" autocomplete="current-password" required>'
    + '<button type="submit">进入</button></form>'
    + '<p class="fine">服务闲置一段时间后会休眠，首次打开可能需要等待约一分钟。</p>'
    + "</main></body></html>";
}

async function handleLogin(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "请用登录表单提交。", code: "METHOD_NOT_ALLOWED" });
    return;
  }
  const ipKey = clientIpKey(req);
  const ipBlock = quotaStatus("login|ip|" + ipKey, LOGIN_FAIL_MAX, LOGIN_WINDOW);
  const globalBlock = quotaStatus("login|all", LOGIN_GLOBAL_MAX, LOGIN_WINDOW);
  if (!ipBlock.allowed || !globalBlock.allowed) {
    const wait = Math.max(ipBlock.retryAfter, globalBlock.retryAfter);
    res.setHeader("Retry-After", String(wait));
    await sleep(LOGIN_DELAY_MS);
    sendGuardHtml(res, 429, gatePage("登录尝试太频繁，请 " + waitText(wait) + "后再试。"));
    return;
  }
  quotaRecord("login|all", LOGIN_WINDOW);

  let password = "";
  try {
    const text = await readBody(req, 16 * 1024);
    if (String(req.headers["content-type"] || "").includes("application/json")) {
      password = String(JSON.parse(text || "{}").password || "");
    } else {
      password = String(new URLSearchParams(text).get("password") || "");
    }
  } catch (e) {
    sendGuardHtml(res, 400, gatePage("登录信息过大，请重新提交。"));
    return;
  }

  let ok = false;
  try {
    ok = password.length > 0 && verifyPassword(password);
  } catch (e) {
    ok = false;
  }
  if (!ok) {
    // 失败文案刻意不区分「密码错误」与「已锁定」，避免给探测者反馈
    quotaRecord("login|ip|" + ipKey, LOGIN_WINDOW);
    await sleep(LOGIN_DELAY_MS);
    sendGuardHtml(res, 401, gatePage("密码不对，或登录尝试过于频繁，请稍后再试。"));
    return;
  }

  const session = newSessionCookie();
  res.setHeader("Set-Cookie", cookieHeader(session.value, GUARD.ttlSec));
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(302, { Location: "/" });
  res.end();
}

function handleLogout(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    sendJson(res, 405, { error: "退出只支持 GET 或 POST。", code: "METHOD_NOT_ALLOWED" });
    return;
  }
  const session = verifySessionCookie(readCookieValue(req));
  if (session) revokeSession(session.j, session.e);
  res.setHeader("Set-Cookie", clearedCookieHeader());
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(302, { Location: "/" });
  res.end();
}

// 返回 true 表示本次请求已在此终结，不会进入下面的业务路由
async function securityGate(req, res, urlPath) {
  const method = req.method || "GET";
  const isPage = method === "GET" || method === "HEAD";

  if (!GUARD.ready) {
    if (isPage) sendGuardHtml(res, 503, gatePage("部署未完成：缺少访问保护配置，请联系部署者。"));
    else sendJson(res, 503, { error: "部署未完成：缺少访问保护配置。", code: "GUARD_NOT_CONFIGURED" });
    return true;
  }

  if (urlPath === "/auth/login") {
    await handleLogin(req, res);
    return true;
  }
  if (urlPath === "/auth/logout") {
    handleLogout(req, res);
    return true;
  }

  const session = verifySessionCookie(readCookieValue(req));
  if (!session) {
    if (urlPath.startsWith("/api/")) {
      sendJson(res, 401, { error: "请先输入测试密码登录，再使用这个功能。", code: "UNAUTHORIZED" });
      return true;
    }
    if (isPage) {
      sendGuardHtml(res, 401, gatePage(""));
      return true;
    }
    sendJson(res, 401, { error: "请先登录。", code: "UNAUTHORIZED" });
    return true;
  }

  const rule = API_RULES[urlPath];
  if (!rule) return false;

  if (rule.upload && Number(req.headers["content-length"] || 0) > GUARD.maxUploadBytes) {
    sendTooLarge(res);
    return true;
  }

  const owner = "s|" + session.j;
  const windowHit = quotaStatus("w|" + urlPath + "|" + owner, rule.windowMax, rule.windowMs);
  if (!windowHit.allowed) {
    res.setHeader("Retry-After", String(windowHit.retryAfter));
    sendJson(res, 429, { error: "操作有点快，请等 " + waitText(windowHit.retryAfter) + "再试。", code: "RATE_LIMITED" });
    return true;
  }
  const dayHit = quotaStatus("d|" + urlPath + "|" + owner, rule.dayMax, DAY);
  if (!dayHit.allowed) {
    res.setHeader("Retry-After", String(dayHit.retryAfter));
    sendJson(res, 429, { error: "今天这个功能的测试额度用完了，明天再来，或联系部署者。", code: "DAY_QUOTA" });
    return true;
  }

  if (rule.ai) {
    if (aiInflight >= GUARD.aiConcurrency) {
      res.setHeader("Retry-After", "5");
      sendJson(res, 503, { error: "同时生成的访客有点多，请等几秒再试。", code: "SERVER_BUSY" });
      return true;
    }
    if ((aiBySession.get(session.j) || 0) >= 1) {
      res.setHeader("Retry-After", "3");
      sendJson(res, 429, { error: "上一个请求还在生成中，等它完成再发下一个。", code: "SESSION_BUSY" });
      return true;
    }
  }

  if (rule.windowMax > 0) quotaRecord("w|" + urlPath + "|" + owner, rule.windowMs);
  if (rule.dayMax > 0) quotaRecord("d|" + urlPath + "|" + owner, DAY);
  if (rule.ai) {
    aiInflight += 1;
    aiBySession.set(session.j, (aiBySession.get(session.j) || 0) + 1);
    const releaseOnce = { done: false };
    res.on("finish", () => releaseAiSlot(session.j, releaseOnce));
    res.on("close", () => releaseAiSlot(session.j, releaseOnce));
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  // 鉴权、限额与并发闸门都在这里完成，未通过的请求不会触达模型或任何外部检索
  if (await securityGate(req, res, urlPath)) return;

  if (urlPath === "/api/config" && req.method === "GET") {
    const cfg = aiConfig();
    let reason = "";
    if (!cfg.apiKey) {
      reason = "尚未配置 API Key：方舟推理接口只认单个 API Key（不支持 AK/SK）。请到控制台「API Key 管理」创建并复制那一长串字符串，填入 .env 的 LLM_API_KEY，然后重新运行 node server.js。";
    } else if (!cfg.model) {
      reason = "已检测到 API Key，但还缺模型 ID：请在 .env 里填写 LLM_MODEL（如 doubao-pro-32k-250115 或 ep-xxxxxxxx），然后重新运行 node server.js。";
    }
    // 只暴露“是否已配置/模型名”，绝不返回任何密钥
    sendJson(res, 200, {
      aiConfigured: Boolean(cfg.apiKey) && Boolean(cfg.model),
      model: cfg.model || null,
      reason
    });
    return;
  }

  if (urlPath === "/api/plan" && req.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (e) {
      sendJson(res, 400, { error: "请求格式不正确，请刷新页面后重试。" });
      return;
    }

    const topic = String(payload.topic || "").trim().slice(0, 60);
    const scene = String(payload.scene || "").trim().slice(0, 60);
    const style = String(payload.style || "").trim().slice(0, 20);

    if (topic.length < 2) {
      sendJson(res, 400, { error: "拍摄主题太短了，请至少写两个字，例如“傍晚的操场”。", code: "BAD_INPUT" });
      return;
    }
    if (!STYLE_GUIDE[style]) {
      sendJson(res, 400, { error: "风格只能是：日系胶片、自然清新、电影感。", code: "BAD_INPUT" });
      return;
    }

    try {
      const plan = await requestPlan({ topic, scene, style });
      sendJson(res, 200, { source: "ai", model: aiConfig().model, style, scene: scene || null, plan });
    } catch (e) {
      sendJson(res, e.statusCode || 500, { error: e.message, code: e.code || "UNKNOWN" });
    }
    return;
  }

  if (urlPath === "/api/diagnose" && req.method === "POST") {
    let payload;
    try {
      // 诊断请求体内嵌 base64 图片；部署副本把上限收紧到 8MB，闸门先按 Content-Length 预检，
      // 再在 readBody 里按累计字节兜底（chunked 也绕不过），两条路径都是 413
      payload = JSON.parse(await readBody(req, GUARD.maxUploadBytes));
    } catch (e) {
      if (isBodyTooBig(e)) {
        // chunked / 无 Content-Length 的大包按累计字节中断后，同样返回 413 而不是 400
        sendTooLarge(res);
        return;
      }
      sendJson(res, 400, { error: "请求格式不正确或图片过大，请重新选择图片后再试。", code: "BAD_INPUT" });
      return;
    }

    try {
      // 图片只在内存中用于本次模型调用：不写盘、不缓存、不转发给任何第三方存储
      const dataUrl = parseImagePayload(payload);
      const diagnosis = await requestDiagnosis(dataUrl);
      sendJson(res, 200, { source: "ai", model: aiConfig().model, diagnosis });
    } catch (e) {
      sendJson(res, e.statusCode || 500, { error: e.message, code: e.code || "UNKNOWN" });
    }
    return;
  }

  if (urlPath === "/api/nextshot" && req.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(await readBody(req, GUARD.maxUploadBytes));
    } catch (e) {
      if (isBodyTooBig(e)) {
        // chunked / 无 Content-Length 的大包按累计字节中断后，同样返回 413 而不是 400
        sendTooLarge(res);
        return;
      }
      sendJson(res, 400, { error: "请求格式不正确或图片过大，请重新选择图片后再试。", code: "BAD_INPUT" });
      return;
    }

    try {
      const dataUrl = parseImagePayload(payload);
      const nextshot = await requestNextShot(dataUrl);
      sendJson(res, 200, { source: "ai", model: aiConfig().model, nextshot });
    } catch (e) {
      sendJson(res, e.statusCode || 500, { error: e.message, code: e.code || "UNKNOWN" });
    }
    return;
  }

  if (urlPath === "/api/ref" && req.method === "GET") {
    const params = new URL(req.url, "http://127.0.0.1").searchParams;
    const query = String(params.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 200);
    const rawLimit = Number(params.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.trunc(rawLimit), REF_MAX_RESULTS)
      : REF_MAX_RESULTS;

    if (query.length < 2) {
      sendJson(res, 400, { error: "缺少有效的检索词 q（至少两个字符），例如 ?q=sunset%20beach。", code: "BAD_INPUT" });
      return;
    }

    try {
      const out = await searchRefs(query, limit);
      sendJson(res, 200, { query, provider: out.provider, refs: out.refs, cached: !!out.cached });
    } catch (e) {
      sendJson(res, e.statusCode || 500, { error: e.message, code: e.code || "UNKNOWN" });
    }
    return;
  }

  if (urlPath === "/api/nasa-ref" && req.method === "GET") {
    const params = new URL(req.url, "http://127.0.0.1").searchParams;
    const query = String(params.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 200);
    const rawLimit = Number(params.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.trunc(rawLimit), REF_MAX_RESULTS)
      : REF_MAX_RESULTS;
    // B.4 分页参数：非法值取安全默认 1，超界钳制到 1..5，任何输入都不产生 500
    const rawPage = Number(params.get("page"));
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.min(Math.trunc(rawPage), 5) : 1;

    if (query.length < 2) {
      sendJson(res, 400, { error: "缺少有效的检索词 q（至少两个字符），例如 ?q=星空。", code: "BAD_INPUT" });
      return;
    }

    try {
      const out = await searchNasa(query, limit, page);
      sendJson(res, 200, {
        query,
        matched: out.matched,
        provider: out.matched ? "nasa" : null,
        refs: out.refs,
        cached: !!out.cached,
        // B.4 新增向后兼容字段（原有字段名称与含义不变）
        page,
        matchedCategory: out.category || null,
        // A.1 新增字段（原有字段全部保留、含义不变）
        verificationStatus: out.verificationStatus,
        verificationNote: out.verificationNote || null
      });
    } catch (e) {
      sendJson(res, e.statusCode || 500, { error: e.message, code: e.code || "UNKNOWN" });
    }
    return;
  }

  if (urlPath.startsWith("/api/")) {
    sendJson(res, 404, { error: "接口不存在" });
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res);
    return;
  }

  sendJson(res, 405, { error: "Method not allowed" });
});

// 哈希模式不启动 HTTP 服务：不 listen、不占端口，目标端口被占用时也能正常生成哈希。
if (HASH_MODE) runHashPasswordCli();
else server.listen(PORT, HOST, () => {
  const cfg = aiConfig();
  console.log("FrameFlow 已启动： http://localhost:" + PORT);
  if (!cfg.apiKey) {
    console.log("AI 状态：未配置 —— 请在 .env 里填写 LLM_API_KEY=方舟API Key（AK/SK 不能用于方舟推理）");
  } else if (!cfg.model) {
    console.log("AI 状态：已检测到 API Key，但还缺 LLM_MODEL");
  } else {
    console.log("AI 状态：已配置（模型 " + cfg.model + "）");
  }
  // 只打印状态，绝不打印密码、哈希、签名密钥或 Cookie
  console.log(GUARD.ready
    ? "访问保护：已启用（scrypt 口令校验 + 签名 Cookie，会话有效期 " + Math.round(GUARD.ttlSec / 3600) + " 小时，会话版本 " + GUARD.sessionVersion + "）"
    : "访问保护：未配置 FF_PASSWORD_HASH / FF_SESSION_SECRET —— 已拒绝所有请求（fail-closed）");
});
