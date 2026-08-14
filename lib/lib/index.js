// dsh-kanban-watcher — 监听 Hermes kanban 看板、把任务交给 DSH Agent 执行的 Cordis 插件。
//
// 定位：DSH ↔ Hermes 双 Agent 协作管道的「执行侧」。Hermes 通过 /dsh-send 技能把任务
// 写入看板（board: dsh）并写触发文件唤醒本插件；插件认领 ready 任务 → 用 DSH 的
// agents.create 开启带 GUI 会话的 agent 执行 → 把结果回写看板（comment + complete），
// 并写 done 文件通知 Hermes 侧（外部事件注入）。
//
// M6-S2 会话继承（按 S1 spike 报告 §7 伪代码实施，依据 spikes/m6-resume/报告.md）：
//   任务正文携带 [会话继承:<关键词|session-id>] → matchSession 在同一工作区内命中历史会话：
//     - 会话在本进程 live（agents.get 命中）→ 方案 A：直接 followup 复用（E4 实证；
//       E1 实证 live 会话 resume 必撞 "while it is live" 冲突，必须先查 live）；
//     - 冷会话 → agents.resume 恢复后 followup（E2a/E2b 实证）；
//     - 未命中 / 同会话二次命中（会话级 guard）→ 回退 create（现状路径原样保留）。
//   resume 前有 token 规模护栏（预估 > resumeTokenWarning 时告警提示新建，E3 数字支撑）；
//   resume 会话 cwd 沿用原值（header 不可变，E2a 实证），与任务 --workspace 冲突只记日志；
//   结果回写不变，继承执行的结果额外带「继承会话: <sessionId>」（审计用）。
//
// 对 Hermes kanban CLI 的关键事实（均经实测确认，勿按直觉假设）：
//   - `list --json` 返回纯数组（不是 {tasks:[...]}）；`show --json` 返回
//     {task, comments, events}，取 `.task` 才是任务本体
//   - `claim <id>` 没有 --assignee（assignee 在 create 时固定）；`reclaim <id> [--reason]`
//   - `comment <id> <text...>` 是位置参数；`complete <id> --result <text>`
//   - `block <id> <reason...> --kind <capability|dependency|needs_input|transient>`
//   - 模型字段名是 model_override / provider_override（resolveModel 读取）
//   - 终态是 done（不是 completed）；只认领 status === "ready" 的任务
//   - 会话必须 attach 到工作区（workspaceRegistry），否则 GUI 侧边栏看不到该会话
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  watch as fsWatch, readdirSync, rmSync, readFileSync,
  mkdirSync, openSync, closeSync, writeSync, writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";

const name = "kanban-watcher";
const inject = ["agentDefaultModel", "agents", "sessions", "workspaceRegistry", "agentPresets", "permissionPresets"];

const Config = z.object({
  hermesBin: z.string().default("/home/taxol/.local/bin/hermes"),
  board: z.string().default("dsh"),
  assignee: z.string().default("dsh"),
  triggerDir: z.string().default("/home/taxol/.dsh/kanban-trigger"),
  // done 文件目录：Hermes 侧外部事件注入默认监听 ~/.dsh/kanban-done/，可用 HERMES_DONE_WATCH_DIR 覆盖
  doneDir: z.string().default("/home/taxol/.dsh/kanban-done"),
  pollIntervalMs: z.number().default(30000),
  taskTimeoutMs: z.number().default(600000),
  // watcher 会话专用权限预设：workspace-write + ask 会让白名单外路径（如 /mnt/c）被拒、
  // 无人应答的审批请求挂起死锁，故用 danger-full-access + never 的组合
  permissionPreset: z.string().default("hermes-trusted"),
  cwd: z.string().default("/home/taxol/DSH"),
  allowedOutputDirs: z.array(z.string()).default(["/home/taxol/DSH", "/mnt/c/Users/26501/Desktop"]),
  // schemastery 3.x 无 passthrough()（那是 zod API）；dict(any) 等价且更贴切
  modelMap: z.dict(z.any()).default({
    "deepseek-v4-flash": { provider: "deepseek-official", model: "deepseek-v4-flash" },
    "__fallback__": { provider: "deepseek-official", model: "deepseek-v4-flash" }
  }),
  // M6-S2 规模护栏阈值：resume 前估算（持久化最后 usage / tokenMeter.measure）超过该值 →
  // 日志告警并提示新建会话（E3 实测：27 万事件会话首请求 ≈39.5 万 token，护栏防成本/延迟尖峰）
  resumeTokenWarning: z.number().default(500000)
});

let log = (...a) => console.log("[kanban-watcher]", ...a);

/** 超时包装：agent 审批无人应答时 whenIdle 可能永久挂起、拖死串行管道，必须硬超时兜底 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} (超时 ${Math.round(ms / 1000)}s)`)), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

/** 同步 sleep（Atomics.wait，主线程可用，无子进程开销） */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** hermes kanban CLI 封装：--json 输出解析为 JS 值；非 JSON（claim/reclaim/comment/complete/block 等文本输出）原样返回 */
function kanban(config, args) {
  const out = execFileSync(config.hermesBin, ["kanban", "--board", config.board, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  });
  try { return JSON.parse(out); }   // list/show --json
  catch { return out.trim(); }      // "Claimed ...", "Reclaimed ...", "Comment added ..." 等
}

/** 写操作重试（SQLite busy_timeout=5000ms 兜底后仍可能撞锁；busy/locked 重试） */
function kanbanRetry(config, args, attempts = 3) {
  for (let i = 1; ; i++) {
    try { return kanban(config, args); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (i >= attempts || !/busy|locked|database is locked/i.test(msg)) throw err;
      log("retry", args[0], "busy:", msg.slice(0, 80));
      sleepSync(2000);
    }
  }
}

/** 写 done 文件（Hermes 外部事件注入联动）：complete 成功后写 ~/.dsh/kanban-done/<id>.done，
 * Hermes 空闲循环发现后注入其当前会话；写失败静默降级（不影响看板回写） */
function writeDoneFile(config, task, result) {
  try {
    const dir = config.doneDir.startsWith("~/") ? join(homedir(), config.doneDir.slice(2)) : config.doneDir;
    mkdirSync(dir, { recursive: true });
    // 文件名用安全化 id（防路径分隔符/特殊字符），payload.id 保留原始 task.id 供 Hermes 展示
    const fileId = String(task.id).replace(/[^a-zA-Z0-9_-]/g, "");
    const payload = {
      id: task.id,
      title: task.title,
      result: (result || "").slice(0, 500),
      ts: Date.now(),
      status: "done"
    };
    writeFileSync(join(dir, `${fileId}.done`), JSON.stringify(payload));
    log("done file:", join(dir, `${fileId}.done`));
  } catch (err) {
    // 写失败不影响任务回写（comment/complete 已成功）
    log("done file write failed (ignored):", task.id, err instanceof Error ? err.message : String(err));
  }
}

/** 汇总一次执行的最后 assistant 文本与结束原因（与 headless 模式的 summarize 逻辑一致） */
function summarize(events, firstSeq) {
  let started = false, text = "", reason;
  for (const event of events) {
    if (event.seq < firstSeq) continue;
    if (event.type === "turn/start") { started = true; continue; }
    if (!started) continue;
    if (event.type === "assistant/message") {
      const joined = event.data.message.content
        .filter((b) => b.type === "text").map((b) => b.text).join("");
      if (joined !== "") text = joined;
    }
    if (event.type === "turn/end") reason = event.data.reason;
  }
  return { text, reason };
}

/** 模型翻译：读 task.model_override / provider_override（CLI 实测字段名） */
function resolveModel(config, task) {
  const spec = task.provider_override && task.model_override
    ? `${task.provider_override}/${task.model_override}`
    : (task.model_override || "");
  const hit = config.modelMap[spec] || config.modelMap[task.model_override] || config.modelMap["__fallback__"];
  return { ...hit, requested: spec || "(默认)" };
}

/** 把会话 attach 到 cwd 对应的工作区（实测：缺这一步 GUI 侧边栏看不到该会话） */
async function attachToWorkspace(registry, cwd, sessionId) {
  let ws = await registry.resolveByPath(cwd);
  if (!ws) ws = await registry.createCanonical(cwd, basename(cwd));
  await ws.attachSession(sessionId);
}

// ─────────────────────────── M6-S2 会话继承 ───────────────────────────

/** 解析任务正文的会话继承标记：返回 {sessionId}（显式 session id）或 {keyword}（关键词）；无标记返回 null */
function parseInherit(task) {
  const text = `${task.title ?? ""} ${task.body ?? ""}`;
  const m = text.match(/\[会话继承:([^\]]+)\]/);
  if (!m) return null;
  const kw = m[1].trim();
  return /^session-[A-Za-z0-9_-]+$/.test(kw) ? { sessionId: kw } : { keyword: kw };
}

/** Levenshtein 编辑距离（scoreKeyword 模糊匹配用；标题通常 <64 字符，O(n·m) 可接受） */
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/** 关键词-标题匹配打分（§7：包含=高、子串/编辑距离=低、无=0）：
 * 标题包含关键词=100；多词关键词逐词包含按覆盖率 ≤80；关键词包含标题=60；编辑距离近似 ≤40；无=0 */
function scoreKeyword(keyword, title) {
  if (!keyword || !title) return 0;
  const k = String(keyword).trim().toLowerCase();
  const t = String(title).toLowerCase();
  if (!k || !t) return 0;
  if (t.includes(k)) return 100;
  const tokens = k.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const hit = tokens.filter((tok) => t.includes(tok)).length;
    if (hit > 0) return Math.round((hit / tokens.length) * 80);
  }
  if (k.length >= 2 && k.includes(t)) return 60;
  // 编辑距离模糊：把关键词与标题每个相近长度子串比较，取最优相似度（近似命中 = 低分）
  let bestSim = 0;
  const klen = k.length;
  const lo = Math.max(1, klen - 2), hi = klen + 2;
  for (let start = 0; start < t.length; start++) {
    const maxLen = Math.min(hi, t.length - start);
    for (let len = lo; len <= maxLen; len++) {
      const dist = levenshtein(k, t.slice(start, start + len));
      const sim = 1 - dist / Math.max(klen, len);
      if (sim > bestSim) bestSim = sim;
      if (bestSim >= 1) break;
    }
    if (bestSim >= 1) break;
  }
  return bestSim >= 0.6 ? Math.round(40 * bestSim) : 0;
}

/** 继承候选匹配：同一工作区会话 → readTitleSnapshots 标题模糊匹配（openAt:never 下可用，E6 实证）；
 * 显式 session-id 直通（仅限目标工作区内，防跨工作区误继承）；未命中返回 null → 调用方回退 create */
async function matchSession(ctx, workdir, inherit) {
  const registry = ctx.get("workspaceRegistry");
  const sessionQuery = ctx.get("sessionQuery");
  if (!registry || !sessionQuery) return null;   // 服务缺失 → 未命中（回退 create，不改变现状）
  let ws = null;
  try {
    ws = await registry.resolveByPath(workdir);
  } catch (err) {
    log("matchSession resolveByPath failed (fallback create):", err instanceof Error ? err.message : String(err));
    return null;
  }
  if (!ws) return null;
  const ids = ws.sessionIds || [];
  if (inherit.sessionId) return ids.includes(inherit.sessionId) ? inherit.sessionId : null;
  if (ids.length === 0) return null;
  let best = null, bestScore = 0;
  try {
    const titles = await sessionQuery.readTitleSnapshots(ids);
    for (const r of titles) {
      if (!r || r.status !== "fulfilled") continue;
      const t = r.value?.title?.title ?? null;   // SessionTitleObservation.value.title.title
      if (!t) continue;
      const score = scoreKeyword(inherit.keyword, t);
      if (score > bestScore) { bestScore = score; best = r.sessionId; }
    }
  } catch (err) {
    log("matchSession readTitleSnapshots failed (fallback create):", err instanceof Error ? err.message : String(err));
    return null;
  }
  return bestScore > 0 ? best : null;
}

/** 规模护栏（resume 前估算，E3 数字支撑）：冷读持久化日志最后一条 provider usage
 * （input + cacheRead + cacheWrite + output，与 E3 tokenMeter.totalTokens 同口径），
 * 近似下一请求的 token 规模；存档无 usage 或读失败返回 null（由 resume 后 measure 兜底） */
async function estimateResumeTokens(ctx, sessionId) {
  try {
    const sessionQuery = ctx.get("sessionQuery");
    if (!sessionQuery || typeof sessionQuery.readSession !== "function") return null;
    const snap = await sessionQuery.readSession(sessionId);   // 只读，不置 live
    const events = snap?.events ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const usage = (ev.type === "assistant/message" && ev.data?.usage) ? ev.data.usage
        : (ev.type === "assistant/chunk" && ev.data?.chunk?.type === "usage") ? ev.data.chunk.usage
        : null;
      if (!usage) continue;
      return {
        totalTokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0),
        source: "last-usage"
      };
    }
    return null;
  } catch (err) {
    log("resume guard estimate failed (ignored):", sessionId, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** 统一驱动：live 复用 / 冷 resume / create 三路共用（与现状 create 后驱动逻辑逐行对齐）。
 * mode: "create" | "resume" | "live-reuse"。继承路径（mode !== "create"）的结果带
 * inheritedSession（审计用），attach 用会话自身 cwd（resume/live 会话 cwd 沿用原值，E2a 实证不可变）。 */
async function driveAgent(ctx, config, task, agent, sessionId, workdir, mode) {
  const sessions = ctx.get("sessions");
  const registry = ctx.get("workspaceRegistry");
  await agent.whenIdle();
  // 首轮前把会话固定到 watcher 专用权限预设（danger-full-access + never）：
  // 白名单落点免审批写、需要升级的请求快速失败而不是挂起等审批
  try {
    await ctx.get("permissionPresets").set(agent.session, config.permissionPreset);
  } catch (err) {
    log("permissionPreset set failed", task.id, err instanceof Error ? err.message : String(err));
  }
  const firstSeq = agent.session.seq;
  const resolved = resolveModel(config, task);
  const body = typeof task.body === "string" && task.body.trim() ? `\n\n【补充】\n${task.body}` : "";
  agent.followup(createUserMessage({
    content: [{
      type: "text",
      text: `这是由 Hermes 布置的任务（看板 ${task.id}）。实际使用模型：${resolved.provider}/${resolved.model}。` +
            `\n\n${task.title}${body}`
    }],
    source: { kind: "user" }
  }));
  try {
    await withTimeout(agent.whenIdle(), config.taskTimeoutMs, `task ${task.id} 执行超时`);
  } catch (err) {
    // 超时/挂起（如审批无人应答）：释放 agent 会话，避免拖死串行管道
    try { await agent.dispose?.(); } catch { /* 忽略 */ }
    throw err;
  }
  await sessions.flush(agent.session);
  // cwd 特判（M6-S2）：resume/live 会话 cwd 沿用原值（header 不可变），与任务 workspace 冲突只记日志
  const sessionCwd = agent.session.header?.cwd ?? workdir;
  if (mode !== "create" && sessionCwd !== workdir) {
    log("resume cwd 特判:", task.id, `任务 workspace "${workdir}" ≠ 会话 cwd "${sessionCwd}"（按会话 cwd 执行）`);
  }
  await attachToWorkspace(registry, sessionCwd, sessionId);
  const outcome = summarize(agent.session.events, firstSeq);
  if (mode !== "create") {
    outcome.inheritedSession = sessionId;   // 审计用：结果里带「继承会话: <sessionId>」
    log("runTask done (mode", mode + ")", task.id, "session", sessionId, "reason", outcome.reason?.kind);
  } else {
    log("runTask done", task.id, "reason", outcome.reason?.kind);
  }
  return outcome;
}

/** create 分支（现状逻辑原样保留）：新会话 + 首轮驱动（GUI 里"新对话"的来源） */
async function createAndDrive(ctx, config, task, resolved, workdir) {
  const agents = ctx.get("agents");
  const agentPresets = ctx.get("agentPresets");
  const sessionId = SessionId(`session-hermes-${String(task.id).replace(/[^a-zA-Z0-9_-]/g, "")}-${randomUUID().slice(0, 8)}`);
  const { agent } = await agents.create({
    sessionId,
    meta: { cwd: workdir },
    agentOptions: { provider: resolved.provider, model: resolved.model },
    setup: async (agentCtx) => {
      installModelSelection(agentCtx, { current: { provider: resolved.provider, model: resolved.model }, assembled: void 0 });
      // 实测：未挂 preset 的 agent 工具层为空（dsh-agent-presets 会发出警告）——
      // 挂 standard preset 后 bash/fs 等工具才真实可用
      await agentPresets.mount(agentCtx, "standard");
    }
  });
  return driveAgent(ctx, config, task, agent, sessionId, workdir, "create");
}

/** 继承分支：live 复用（方案 A，E4 实证）→ 冷会话 resume（E2 实证）；resume 前规模护栏；
 * resume 失效（live 冲突/会话不存在/存档损坏）→ 回退 create，避免任务被卡死 */
async function resumeOrReuse(ctx, config, task, resolved, workdir, sessionId) {
  const agents = ctx.get("agents");
  const agentPresets = ctx.get("agentPresets");
  const live = agents.get(sessionId);   // 方案 A：live 会话直接复用（E1 实证 live 态 resume 必撞冲突，必须先查）
  if (live) {
    log("resume: live 复用（方案A）", task.id, sessionId);
    return driveAgent(ctx, config, task, live, sessionId, workdir, "live-reuse");
  }
  log("resume: 冷会话", task.id, sessionId);
  // 规模护栏：resume 前估算（持久化最后 usage）；无 usage 存档则 resume 后 measure 兜底
  const preEstimate = await estimateResumeTokens(ctx, sessionId);
  if (preEstimate !== null && preEstimate.totalTokens > config.resumeTokenWarning) {
    log("resume guard:", sessionId, `预估 ${preEstimate.totalTokens} tokens > ${config.resumeTokenWarning}`,
      "——首请求成本/延迟高，建议新建会话；本次仍按继承执行");
  }
  let agent;
  try {
    ({ agent } = await agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: resolved.provider, model: resolved.model },   // 模型翻译（E5 实证：同模型沿用、换模型立即切换）
      setup: async (agentCtx) => {
        installModelSelection(agentCtx, { current: { provider: resolved.provider, model: resolved.model }, assembled: void 0 });
        // 与 create 分支同款 setup：standard preset 挂载后 bash/fs 等工具才可用
        await agentPresets.mount(agentCtx, "standard");
      }
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/while it is live|no such session|not found|cannot find|does not exist|corrupt/i.test(msg)) {
      log("resume failed → 回退 create:", task.id, sessionId, msg.slice(0, 120));
      return createAndDrive(ctx, config, task, resolved, workdir);
    }
    throw err;
  }
  if (preEstimate === null) {
    // 兜底：存档无 usage → resume 后、首请求前用 tokenMeter.measure 精确估算（E3 同款路径）
    try {
      const tokenMeter = ctx.get("tokenMeter");
      const m = tokenMeter?.measure?.(agent.session);
      if (m && m.totalTokens > config.resumeTokenWarning) {
        log("resume guard:", sessionId, `measure ${m.totalTokens} tokens > ${config.resumeTokenWarning}`,
          "——建议新建会话；本次仍按继承执行");
      }
    } catch (err) {
      log("resume guard measure failed (ignored):", err instanceof Error ? err.message : String(err));
    }
  }
  return driveAgent(ctx, config, task, agent, sessionId, workdir, "resume");
}

/** 会话级 guard 用的 key：与任务 id 同存一个 running Set（"session:" 前缀与任务 id 不会碰撞） */
function sessionKey(sessionId) { return `session:${sessionId}`; }

/** 单任务执行（M6-S2 改造）：带继承分支（resume / live 复用），未命中或同会话二次命中回退 create；
 * running 集合补记 sessionId（会话级 guard，防同会话双开） */
async function runTask(ctx, task, config, running = new Set()) {
  const agents = ctx.get("agents");
  const defaultModel = ctx.get("agentDefaultModel");
  const sessions = ctx.get("sessions");
  const registry = ctx.get("workspaceRegistry");
  const agentPresets = ctx.get("agentPresets");
  if (!agents || !defaultModel || !sessions || !registry || !agentPresets) {
    throw new Error("missing services: " + JSON.stringify({
      agents: !!agents, defaultModel: !!defaultModel, sessions: !!sessions,
      registry: !!registry, agentPresets: !!agentPresets
    }));
  }

  await ctx.get("loader")?.await();
  const resolved = resolveModel(config, task);
  // workspace 字段实测为 workspace_kind + workspace_path（create --json），无 task.workspace
  const workdir = task.workspace_kind === "dir" && task.workspace_path
    ? task.workspace_path
    : (typeof task.workspace === "string" && task.workspace.startsWith("dir:") ? task.workspace.slice(4) : config.cwd);
  log("runTask", task.id, "model", resolved.provider + "/" + resolved.model, "cwd", workdir);

  // M6-S2 会话继承分支
  const inherit = parseInherit(task);
  if (inherit) {
    const sessionId = await matchSession(ctx, workdir, inherit);
    if (sessionId) {
      if (running.has(sessionKey(sessionId))) {
        // 会话级 guard：同一 session 已被正在执行的任务占用 → 跳过继承，回退 create（防双开）
        log("会话级 guard:", task.id, `会话 ${sessionId} 已被正在执行的任务占用（同会话二次继承）→ 回退 create`);
      } else {
        running.add(sessionKey(sessionId));
        try {
          return await resumeOrReuse(ctx, config, task, resolved, workdir, sessionId);
        } finally {
          running.delete(sessionKey(sessionId));
        }
      }
    } else {
      log("resume miss → 回退 create:", task.id, inherit.keyword ? `关键词 "${inherit.keyword}"` : `会话 ${inherit.sessionId}`);
    }
  }

  // create 分支（现状逻辑原样保留）
  return createAndDrive(ctx, config, task, resolved, workdir);
}

/** 单轮队列处理：认领所有 ready 任务并串行执行 */
async function drainOnce(ctx, config, running) {
  const list = kanban(config, ["list", "--json", "--assignee", config.assignee]);
  const tasks = Array.isArray(list) ? list : [];
  for (const t of tasks) {
    if (running.has(t.id) || t.status !== "ready") continue;
    running.add(t.id);
    try {
      kanbanRetry(config, ["claim", t.id]);                     // claim 无 --assignee（create 时固定）
      const shown = kanbanRetry(config, ["show", t.id, "--json"]);
      const task = (shown && shown.task) || shown || t;         // show 容器取 .task
      const outcome = await runTask(ctx, task, config, running);

      const result = (outcome.text || "").trim().replace(/\s+/g, " ").slice(0, 500);
      const resolved = resolveModel(config, task);
      // M6-S2：继承执行的结果额外带「继承会话: <sessionId>」（审计用；create 任务无此字段，回写不变）
      const inheritNote = outcome.inheritedSession ? `\n继承会话: ${outcome.inheritedSession}` : "";
      kanbanRetry(config, ["comment", t.id,
        `[DSH] 完成于 ${new Date().toLocaleString()}；实际模型 ${resolved.provider}/${resolved.model}。\n${result}${inheritNote}`]);
      kanbanRetry(config, ["complete", t.id, "--result",
        result + (outcome.inheritedSession ? ` 继承会话: ${outcome.inheritedSession}` : "")]);
      writeDoneFile(config, task, result);   // Hermes 外部事件注入联动：done 文件的 result 与 complete --result 同源
      log("done", t.id, resolved.provider + "/" + resolved.model, outcome.reason?.kind);
    } catch (err) {
      // 错误上报：comment + block --kind（Hermes 侧 /inbox 可见）
      const msg = err instanceof Error ? err.message : String(err);
      log("error", t.id, msg);
      // 认领/读取失败且非本 watcher 的活（已被他人 claim、任务消失、非 ready 等）→ 跳过，绝不 block 别人的任务
      // 实测错误形态：cannot claim <id>: status=done/running lock=... ；no such task: <id>
      if (/cannot claim|no such task|not ready|already claimed|claimed by|not found|unknown task|no longer/i.test(msg)) {
        log("skip (not claimable)", t.id, msg.slice(0, 120));
      } else {
        try {
          kanbanRetry(config, ["comment", t.id, `[DSH] 失败于 ${new Date().toLocaleString()}：${msg.slice(0, 500)}`]);
          // 错误上报场景（超时/模型报错/沙箱拦截）本质是能力/环境问题 → --kind capability
          kanbanRetry(config, ["block", t.id, "watcher 执行失败", "--kind", "capability"]);
        } catch (e2) {
          log("error(comment failed)", t.id, e2 instanceof Error ? e2.message : String(e2));
        }
      }
    } finally {
      running.delete(t.id);
    }
  }
}

/** 崩溃恢复：启动时把 running 且非本次活动任务 reclaim 回 ready */
function recoverStaleTasks(config) {
  try {
    const list = kanban(config, ["list", "--json", "--assignee", config.assignee, "--status", "running"]);
    const stale = Array.isArray(list) ? list : [];
    for (const t of stale) {
      log("recover", t.id, "退回 ready（上次执行中断）");
      kanbanRetry(config, ["reclaim", t.id, "--reason", "watcher 重启，上次执行中断"]);
    }
  } catch (err) {
    log("recover error", err instanceof Error ? err.message : String(err));
  }
}

function apply(ctx, config) {
  // 日志接入 cordis logger：模块级 log 注入，kanbanRetry 等同步函数同样生效
  log = (...a) => ctx.logger?.("kanban-watcher")?.info?.(...a) ?? console.log("[kanban-watcher]", ...a);
  const running = new Set();
  let disposed = false;
  let busy = false;

  async function tick() {
    if (busy || disposed) return;
    busy = true;
    try { await drainOnce(ctx, config, running); }
    catch (err) { log("tick error", err instanceof Error ? err.message : String(err)); }
    finally { busy = false; }
  }

  // 0) singleton lock：PID + 存活检查（崩溃后残留可回收；EPERM/解析失败保守视为存活）
  const lockPath = join(dirname(config.triggerDir), "kanban-watcher.lock");
  mkdirSync(dirname(lockPath), { recursive: true });
  let lockFd = null;
  try {
    lockFd = openSync(lockPath, "wx");
    writeSync(lockFd, String(process.pid));
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    let holderAlive = true;
    try {
      const pid = Number(readFileSync(lockPath, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 0);
      else holderAlive = false;
    } catch (e) {
      if (e.code === "ESRCH") holderAlive = false;
    }
    if (!holderAlive) {
      log("recovering stale lock:", lockPath);
      rmSync(lockPath, { force: true });
      lockFd = openSync(lockPath, "wx");
      writeSync(lockFd, String(process.pid));
    } else {
      log("fatal: another watcher instance is alive (lock:", lockPath, "); exiting");
      process.exit(1);
    }
  }

  // 1) 崩溃恢复（启动扫描一次）
  try { recoverStaleTasks(config); } catch (e) { log("recover fatal", String(e)); }

  // 2) 触发文件事件驱动唤醒 + 启动清理残留触发
  mkdirSync(config.triggerDir, { recursive: true });
  const watcher = fsWatch(config.triggerDir, { persistent: true }, () => { void tick(); });
  for (const f of readdirSync(config.triggerDir)) {
    if (f.endsWith(".trigger")) rmSync(join(config.triggerDir, f), { force: true });
  }

  // 3) 低频兜底轮询（fs.watch 事件可能合并/丢失）
  const timer = setInterval(() => void tick(), config.pollIntervalMs);
  timer.unref?.();

  log("started", config.board, "triggerDir:", config.triggerDir);

  // 4) 清理
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    watcher.close?.();
    try { closeSync(lockFd); rmSync(lockPath, { force: true }); } catch { /* 忽略 */ }
  };
  ctx.on?.("dispose", cleanup);
  return cleanup;
}

// 额外导出内部函数：供测试（plugins/dsh-kanban-watcher/test/）与后续审计直接调用，不影响 cordis 加载
export { Config, apply, inject, name, parseInherit, scoreKeyword, matchSession, estimateResumeTokens, driveAgent, createAndDrive, resumeOrReuse, runTask };
