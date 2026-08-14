// unit.test.mjs — M6-S2 watcher 改造最小单测（纯 mock，无需启动 profile）。
// 从部署副本导入（生产源码已 cp 同步，二者字节一致），其 @deepseek-ai 依赖在
// ~/.dsh/profiles/web/node_modules 下可解析。
// 覆盖：parseInherit / scoreKeyword / matchSession / estimateResumeTokens /
// driveAgent（create|resume 模式对齐）/ runTask 五路（create、live 复用、冷 resume、
// miss 回退、同会话 guard 回退）——重点验证 resume 分支不破坏 create 路径。
// 运行：node test/unit.test.mjs（0 退出 = 全过）
import {
  parseInherit, scoreKeyword, matchSession, estimateResumeTokens, driveAgent, runTask
} from "/home/taxol/.dsh/profiles/web/node_modules/dsh-kanban-watcher/lib/index.js";

let failures = 0;
const results = [];
function check(label, actual, expected) {
  const ok = Object.is(actual, expected)
    || (typeof expected === "string" ? String(actual) === expected : JSON.stringify(actual) === JSON.stringify(expected));
  results.push({ label, ok, actual, expected });
  if (!ok) { failures++; console.error("FAIL:", label, "\n  actual:  ", actual, "\n  expected:", expected); }
  else console.log("ok  :", label);
}

const CWD = "/home/taxol/DSH";
const SID = "session-hermes-t_abc-12345678";
const config = {
  cwd: CWD, taskTimeoutMs: 60000, permissionPreset: "hermes-trusted", resumeTokenWarning: 500000,
  modelMap: {
    "deepseek-v4-flash": { provider: "deepseek-official", model: "deepseek-v4-flash" },
    "__fallback__": { provider: "deepseek-official", model: "deepseek-v4-flash" }
  }
};

// ─────────────────────────── parseInherit ───────────────────────────
{
  check("parseInherit: 显式 session id", parseInherit({ title: "继续讨论", body: `[会话继承:${SID}]` }), { sessionId: SID });
  check("parseInherit: 关键词（标题里）", parseInherit({ title: "[会话继承:评估v1.3.4]", body: "" }), { keyword: "评估v1.3.4" });
  check("parseInherit: 关键词（body 里，带空格）", parseInherit({ title: "t", body: "[会话继承: T1 任务 ]" }), { keyword: "T1 任务" });
  check("parseInherit: 无标记", parseInherit({ title: "普通任务", body: "" }), null);
  check("parseInherit: 非 session- 前缀 id 视为关键词", parseInherit({ title: "x", body: "[会话继承:abc123]" }), { keyword: "abc123" });
  check("parseInherit: 空白关键词 trim 为空", parseInherit({ title: "x", body: "[会话继承: ]" }), { keyword: "" });
}

// ─────────────────────────── scoreKeyword ───────────────────────────
{
  check("scoreKeyword: 标题包含关键词=100", scoreKeyword("会话继承", "评估v1.3.4落点体系与会话继承实施"), 100);
  check("scoreKeyword: 多词关键词逐词覆盖=80", scoreKeyword("T1 任务", "T1任务带模型下发"), 80);
  check("scoreKeyword: 关键词包含标题=60", scoreKeyword("评估v1.3.4落点体系与会话继承实施全文", "会话继承实施"), 60);
  check("scoreKeyword: 编辑距离近似>0 且为低分", (() => { const s = scoreKeyword("评估v1.34", "评估v1.3.4落点体系"); return s > 0 && s <= 40; })(), true);
  check("scoreKeyword: 无匹配=0", scoreKeyword("xyz不存在", "评估v1.3.4落点体系"), 0);
  check("scoreKeyword: 空输入=0", scoreKeyword("", "标题"), 0);
}

// ─────────────────────────── matchSession（mock ctx） ───────────────────────────
{
  const ws = { sessionIds: [SID, "session-hermes-t_xyz-87654321"], attachSession: async () => {} };
  const titles = [
    { sessionId: SID, status: "fulfilled", value: { title: { title: "评估v1.3.4落点体系与会话继承实施" } } },
    { sessionId: "session-hermes-t_xyz-87654321", status: "fulfilled", value: { title: { title: "插件分类与能力概述" } } }
  ];
  const mkCtx = (overrides = {}) => {
    const svcs = {
      workspaceRegistry: { resolveByPath: async () => ws },
      sessionQuery: { readTitleSnapshots: async () => titles },
      ...overrides
    };
    return { get: (k) => svcs[k] };
  };
  check("matchSession: 显式 id 在工作区内 → 直通", await matchSession(mkCtx(), CWD, { sessionId: SID }), SID);
  check("matchSession: 显式 id 不在工作区内 → null", await matchSession(mkCtx(), CWD, { sessionId: "session-hermes-t_other-00000000" }), null);
  check("matchSession: 关键词命中最佳标题", await matchSession(mkCtx(), CWD, { keyword: "会话继承" }), SID);
  check("matchSession: 关键词未命中 → null", await matchSession(mkCtx(), CWD, { keyword: "不存在的关键词xyz" }), null);
  check("matchSession: sessionQuery 缺失 → null（回退 create）", await matchSession(mkCtx({ sessionQuery: undefined }), CWD, { keyword: "会话继承" }), null);
  check("matchSession: workspace 不存在 → null", await matchSession(mkCtx({ workspaceRegistry: { resolveByPath: async () => null } }), CWD, { keyword: "会话继承" }), null);
  check("matchSession: readTitleSnapshots 抛错 → null", await matchSession(mkCtx({ sessionQuery: { readTitleSnapshots: async () => { throw new Error("boom"); } } }), CWD, { keyword: "会话继承" }), null);
}

// ─────────────────────────── estimateResumeTokens（mock） ───────────────────────────
{
  const mkCtx = (readSession) => {
    const svcs = { sessionQuery: { readSession } };
    return { get: (k) => svcs[k] };
  };
  check("estimateResumeTokens: 最后 usage 估算 = input+cacheRead+cacheWrite+output",
    await estimateResumeTokens(mkCtx(async () => ({ events: [
      { seq: 1, type: "user/message", data: {} },
      { seq: 2, type: "assistant/message", data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0 } } }
    ] })), SID), { totalTokens: 420, source: "last-usage" });
  check("estimateResumeTokens: 无 usage → null",
    await estimateResumeTokens(mkCtx(async () => ({ events: [{ seq: 1, type: "user/message", data: {} }] })), SID), null);
  check("estimateResumeTokens: 读失败 → null",
    await estimateResumeTokens(mkCtx(async () => { throw new Error("read fail"); }), SID), null);
  check("estimateResumeTokens: sessionQuery 缺失 → null", await estimateResumeTokens({ get: () => undefined }, SID), null);
}

// ─────────────────────────── driveAgent（create/resume 对齐 + cwd 特判） ───────────────────────────
{
  const calls = { preset: 0, followup: 0, flush: 0, attach: 0, dispose: 0, attachCwd: null };
  const ws = { attachSession: async () => { calls.attach++; } };
  const mkCtx = () => {
    const svcs = {
      sessions: { flush: async () => { calls.flush++; } },
      workspaceRegistry: {
        resolveByPath: async (cwd) => { calls.attachCwd = cwd; return ws; },
        createCanonical: async () => ws
      },
      permissionPresets: { set: async () => { calls.preset++; } }
    };
    return { get: (k) => svcs[k] };
  };
  const mkAgent = (headerCwd) => ({
    session: { seq: 10, events: [], header: { cwd: headerCwd } },
    whenIdle: async () => {},
    followup: () => { calls.followup++; },
    dispose: async () => { calls.dispose++; }
  });
  const task = { id: "t_drive", title: "hello", body: "", model_override: "deepseek-v4-flash" };
  let ctx, outcome;

  ctx = mkCtx();
  outcome = await driveAgent(ctx, config, task, mkAgent(CWD), SID, CWD, "create");
  check("driveAgent(create): 权限预设 + followup + flush + attach 各一次", [calls.preset, calls.followup, calls.flush, calls.attach], [1, 1, 1, 1]);
  check("driveAgent(create): 结果不带 inheritedSession", outcome.inheritedSession, undefined);
  check("driveAgent(create): attach 用 workdir", calls.attachCwd, CWD);

  // resume 模式 + cwd 不一致 → attach 用会话 cwd，且结果带 inheritedSession
  calls.preset = calls.followup = calls.flush = calls.attach = 0;
  calls.attachCwd = null;
  ctx = mkCtx();
  outcome = await driveAgent(ctx, config, task, mkAgent("/mnt/c/Users/26501/Desktop"), SID, CWD, "resume");
  check("driveAgent(resume): 结果带 inheritedSession（审计用）", outcome.inheritedSession, SID);
  check("driveAgent(resume): attach 用会话 cwd（cwd 特判）", calls.attachCwd, "/mnt/c/Users/26501/Desktop");
  check("driveAgent(resume): 正常完成不 dispose", calls.dispose, 0);

  // 超时路径：followup 后的第二次 whenIdle 挂起（审批无人应答场景）→ withTimeout 抛错 → dispose
  calls.dispose = 0;
  let releaseGate;
  const gate = new Promise((res) => { releaseGate = res; });
  let whenIdleCalls = 0;
  const hangSecond = () => { whenIdleCalls++; return whenIdleCalls === 1 ? Promise.resolve() : gate; };
  const hangAgent = { ...mkAgent(CWD), whenIdle: hangSecond };
  let threw = null;
  try { await driveAgent(mkCtx(), { ...config, taskTimeoutMs: 50 }, task, hangAgent, SID, CWD, "create"); }
  catch (e) { threw = e; }
  releaseGate();   // 释放内部 whenIdle，避免 unsettled top-level await（node 22 exit 13）
  check("driveAgent: 超时抛错并 dispose", (threw !== null && calls.dispose === 1), true);
}

// ─────────────────────────── runTask 五路（mock ctx） ───────────────────────────
{
  const mkFakeAgent = () => ({
    session: { seq: 10, events: [], header: { cwd: CWD } },
    whenIdle: async () => {},
    followup: () => {},
    dispose: async () => {}
  });
  const newCallLog = () => ({ create: 0, resume: 0, get: 0, flush: 0, attach: 0, preset: 0, followup: 0 });
  const mkCtx = (log, overrides = {}) => {
    const ws = { sessionIds: [SID], attachSession: async () => { log.attach++; } };
    const agents = {
      create: async (opts) => { log.create++; ctx._createdOpts = opts; return { agent: mkFakeAgent() }; },
      resume: async (opts) => { log.resume++; ctx._resumeOpts = opts; return { agent: mkFakeAgent() }; },
      get: () => { log.get++; return overrides.liveAgent; }
    };
    const svcs = {
      agents,
      agentDefaultModel: {},
      sessions: { flush: async () => { log.flush++; } },
      workspaceRegistry: { resolveByPath: async () => ws, createCanonical: async () => ws },
      agentPresets: { mount: async () => {} },
      permissionPresets: { set: async () => { log.preset++; } },
      loader: { await: async () => {} },
      sessionQuery: overrides.sessionQuery ?? { readTitleSnapshots: async () => [{ sessionId: SID, status: "fulfilled", value: { title: { title: "评估v1.3.4落点体系与会话继承实施" } } }] },
      tokenMeter: overrides.tokenMeter,
      ...overrides   // 允许测试覆盖 agents 等 svc（如 resume 抛 live 冲突）
    };
    const ctx = { get: (k) => svcs[k] };
    return ctx;
  };

  // 1) create 路径（无继承标记）：agents.create 一次；sessionQuery/tokenMeter 完全不触碰
  let log = newCallLog();
  let ctx = mkCtx(log, {
    sessionQuery: { readTitleSnapshots: async () => { throw new Error("create 路径不应触碰 sessionQuery"); } },
    tokenMeter: { measure: () => { throw new Error("create 路径不应触碰 tokenMeter"); } }
  });
  let outcome = await runTask(ctx, { id: "t_create", title: "普通任务", body: "" }, config);
  check("runTask(create): agents.create 恰好一次", log.create, 1);
  check("runTask(create): 新会话 id 形如 session-hermes-t_create-", String(ctx._createdOpts.sessionId).startsWith("session-hermes-t_create-"), true);
  check("runTask(create): agentOptions 走模型翻译", ctx._createdOpts.agentOptions, { provider: "deepseek-official", model: "deepseek-v4-flash" });
  check("runTask(create): setup 挂 standard preset + 模型选择", typeof ctx._createdOpts.setup, "function");
  check("runTask(create): resume/get 未触碰", [log.resume, log.get], [0, 0]);
  check("runTask(create): 结果不带 inheritedSession", outcome.inheritedSession, undefined);

  // 2) 继承 miss（关键词无匹配）→ 回退 create
  log = newCallLog();
  ctx = mkCtx(log, { sessionQuery: { readTitleSnapshots: async () => [{ sessionId: SID, status: "fulfilled", value: { title: { title: "评估v1.3.4" } } }] } });
  outcome = await runTask(ctx, { id: "t_miss", title: "x", body: "[会话继承:不存在的关键词xyz]" }, config);
  check("runTask(miss): 回退 create（create 1 次、resume 0 次）", [log.create, log.resume], [1, 0]);

  // 3) 继承命中 + live（方案 A）：agents.get 命中 → followup 复用，不 create 不 resume
  log = newCallLog();
  const liveAgent = mkFakeAgent();
  ctx = mkCtx(log, { liveAgent });
  outcome = await runTask(ctx, { id: "t_live", title: "x", body: `[会话继承:${SID}]` }, config);
  check("runTask(live-reuse): create/resume 均 0 次、get 命中", [log.create, log.resume, log.get], [0, 0, 1]);
  check("runTask(live-reuse): 结果带 inheritedSession", outcome.inheritedSession, SID);

  // 4) 继承命中 + 冷会话：agents.resume 带 resumeSessionId + agentOptions
  log = newCallLog();
  ctx = mkCtx(log);
  outcome = await runTask(ctx, { id: "t_resume", title: "x", body: `[会话继承:${SID}]` }, config);
  check("runTask(resume): agents.resume 恰好一次、create 0 次", [log.resume, log.create], [1, 0]);
  check("runTask(resume): resumeSessionId 正确", ctx._resumeOpts.resumeSessionId, SID);
  check("runTask(resume): agentOptions 显式传模型（模型翻译）", ctx._resumeOpts.agentOptions, { provider: "deepseek-official", model: "deepseek-v4-flash" });
  check("runTask(resume): setup 与 create 同款（standard preset）", typeof ctx._resumeOpts.setup, "function");
  check("runTask(resume): 结果带 inheritedSession", outcome.inheritedSession, SID);

  // 5) 同会话二次命中（会话级 guard）：running 已占用 → 回退 create
  log = newCallLog();
  ctx = mkCtx(log);
  const running = new Set([`session:${SID}`]);   // 模拟已被另一任务占用
  outcome = await runTask(ctx, { id: "t_guard", title: "x", body: `[会话继承:${SID}]` }, config, running);
  check("runTask(guard): 跳过继承 → create 1 次、resume 0 次", [log.create, log.resume], [1, 0]);

  // 6) resume 失败（live 冲突形态错误）→ 回退 create
  log = newCallLog();
  ctx = mkCtx(log, {
    agents: {
      create: async (opts) => { log.create++; return { agent: mkFakeAgent() }; },
      resume: async () => { log.resume++; throw new Error('cannot prepare session "x" while it is live'); },
      get: () => undefined
    }
  });
  outcome = await runTask(ctx, { id: "t_liveconflict", title: "x", body: `[会话继承:${SID}]` }, config);
  check("runTask(resume 撞 live 冲突): 回退 create", [log.create, log.resume], [1, 1]);
}

// ─────────────────────────── 汇总 ───────────────────────────
const outPath = new URL("./results-unit.json", import.meta.url).pathname;
const { writeFileSync } = await import("node:fs");
writeFileSync(outPath, JSON.stringify({ total: results.length, failures, results }, null, 2));
console.log(`\nunit.test.mjs: ${results.length - failures}/${results.length} passed, failures=${failures} (results: ${outPath})`);
process.exit(failures === 0 ? 0 : 1);
