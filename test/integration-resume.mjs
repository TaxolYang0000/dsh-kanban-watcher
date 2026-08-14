// integration-resume.mjs — M6-S2 watcher resume 分支集成测试（真实 profile + 真实会话）。
// 复用 spikes/m6-resume/harness 的方法：runProfile 启动与 GUI 相同的 web profile
// （仅 overlay 禁用 kanban-watcher 避免单例锁冲突、--port 0 避免端口冲突），
// 直接调用新 runTask 验证：
//   A) create 路径回归（无继承标记 → 现状行为不破坏）
//   B) resume 分支（显式 [会话继承:<克隆会话 id>] → 冷会话 resume + 真实 followup + 结果带 inheritedSession）
//   C) 继承 miss（不存在的关键词 → 回退 create）
// 测试会话用 EDA 存档克隆（spike E2b 同款技巧），全部清理（detach + shutdown 后删存档）。
// 运行：node test/integration-resume.mjs（0 退出 = 全过；耗时约 1-3 分钟，含真实 LLM 回合）
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { runProfile } from "/home/taxol/.hermes/node/lib/node_modules/@deepseek-ai/dsh/lib/profile-boot-BnJoK_kl.js";
import { loadLayeredEnv } from "/home/taxol/.hermes/node/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js";
import { runTask } from "/home/taxol/.dsh/profiles/web/node_modules/dsh-kanban-watcher/lib/index.js";

const CWD = "/home/taxol/DSH";
const SESS_ROOT = "/home/taxol/.dsh/sessions/--home-taxol-DSH--";
const EDA = "session-hermes-t_eda065fe-925123be";          // 已完成 watcher 会话（冷），克隆源
const OVERLAY = "/home/taxol/DSH/spikes/m6-resume/harness/spike-overlay.yml";
const TEST_PREFIX_CREATE = "session-hermes-t_selftest_create-";
const TEST_PREFIX_MISS = "session-hermes-t_selftest_miss-";

const config = {
  hermesBin: "/home/taxol/.local/bin/hermes",
  board: "dsh", assignee: "dsh",
  cwd: CWD,
  taskTimeoutMs: 240000,
  permissionPreset: "hermes-trusted",
  resumeTokenWarning: 500000,
  modelMap: {
    "deepseek-v4-flash": { provider: "deepseek-official", model: "deepseek-v4-flash" },
    "__fallback__": { provider: "deepseek-official", model: "deepseek-v4-flash" }
  }
};

let failures = 0;
const results = [];
function check(label, actual, expected) {
  const ok = Object.is(actual, expected)
    || (typeof expected === "string" ? String(actual) === expected : JSON.stringify(actual) === JSON.stringify(expected));
  results.push({ label, ok, actual, expected });
  if (!ok) { failures++; console.error("FAIL:", label, "\n  actual:  ", JSON.stringify(actual), "\n  expected:", JSON.stringify(expected)); }
  else console.log("ok  :", label);
}
const log = (...a) => console.log("[selftest]", ...a);

/** 与 dsh-session-persistence-jsonl 同款 zstd 帧扫描（仅用于克隆重写首帧 header） */
function scanZstdFrames(buffer) {
  const ZSTD_MAGIC = 0xfd2fb528;
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) break;
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = blockHeader >>> 1 & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error("corrupt frame");
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) break;
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/** 克隆 EDA 存档并重写首帧 header id（会话身份固化在头帧，直接改名会报 corrupt —— E2b 实证） */
function cloneArchive(srcId, dstId) {
  const src = join(SESS_ROOT, srcId, "session.jsonl.zstd");
  const dst = join(SESS_ROOT, dstId);
  mkdirSync(dst, { recursive: true });
  const buf = readFileSync(src);
  const frames = scanZstdFrames(buf);
  if (frames.length === 0) throw new Error("clone: no frames");
  const f0 = buf.subarray(frames[0].start, frames[0].end);
  const header = JSON.parse(zlib.zstdDecompressSync(f0).toString("utf8").trim());
  if (header.type !== "session") throw new Error("clone: first frame is not the session header");
  header.id = dstId;
  const newF0 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + "\n"), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 }
  });
  writeFileSync(join(dst, "session.jsonl.zstd"), Buffer.concat([newF0, buf.subarray(frames[0].end)]));
  return dst;
}

async function main() {
  const { ctx, shutdown } = await runProfile({
    environment: loadLayeredEnv("dsh"),
    profile: "web",
    patchFiles: [OVERLAY],
    args: ["--port", "0"]
  });
  await ctx.get("loader")?.await();
  log("profile booted; services:", ["agents", "sessions", "workspaceRegistry", "permissionPresets", "sessionQuery", "tokenMeter"]
    .map((k) => `${k}=${!!ctx.get(k)}`).join(" "));

  const agents = ctx.get("agents");
  const registry = ctx.get("workspaceRegistry");
  const createdIds = [];   // 需要清理的会话 id
  const attachedIds = [];

  try {
    const running = new Set();

    // 0) 预备：克隆 EDA → 测试继承会话，并 attach 到 CWD 工作区（与真实 watcher 会话同样的可见性路径）
    const cloneId = `session-selftest-${randomUUID().slice(0, 8)}`;
    cloneArchive(EDA, cloneId);
    createdIds.push(cloneId);
    let ws = await registry.resolveByPath(CWD);
    if (!ws) ws = await registry.createCanonical(CWD, "DSH");
    await ws.attachSession(cloneId);
    attachedIds.push(cloneId);
    log("clone attached:", cloneId);

    // A) create 路径回归：无继承标记 → 新会话、结果不带 inheritedSession
    {
      const task = {
        id: "t_selftest_create",
        title: "（watcher 自测）请只回复两个英文单词 selftest-ok。禁止使用任何工具，禁止写任何文件。",
        body: "",
        provider_override: "deepseek-official", model_override: "deepseek-v4-flash"
      };
      const before = new Set(readdirSync(SESS_ROOT));
      const outcome = await runTask(ctx, task, config, running);
      check("A-create: 结果文本非空且含 selftest-ok", /selftest-ok/i.test(outcome.text ?? ""), true);
      check("A-create: 结果不带 inheritedSession（create 路径回写不变）", outcome.inheritedSession, undefined);
      const newDir = readdirSync(SESS_ROOT).find((d) => d.startsWith(TEST_PREFIX_CREATE) && !before.has(d));
      check("A-create: 新建了 session-hermes-t_selftest_create-* 会话", newDir !== undefined, true);
      if (newDir) { createdIds.push(newDir); attachedIds.push(newDir); }
    }

    // B) resume 分支：显式 [会话继承:<克隆 id>] → 冷会话 resume + 真实 followup
    {
      const task = {
        id: "t_selftest_resume",
        title: "（watcher 自测）请只回复两个英文单词 resume-ok。禁止使用任何工具，禁止写任何文件。",
        body: `[会话继承:${cloneId}]`,
        provider_override: "deepseek-official", model_override: "deepseek-v4-flash"
      };
      const outcome = await runTask(ctx, task, config, running);
      check("B-resume: 结果文本非空且含 resume-ok", /resume-ok/i.test(outcome.text ?? ""), true);
      check("B-resume: 结果带 inheritedSession（审计标记）", outcome.inheritedSession, cloneId);
      const live = agents.get(cloneId);
      check("B-resume: 会话恢复为 live（agents.get 命中）", live !== undefined, true);
      check("B-resume: 会话事件续写（> 恢复时事件数）", live && live.session.events.length > 300, true);   // EDA 325 事件
    }

    // C) 继承 miss：不存在的关键词 → 回退 create（新会话、无 inheritedSession）
    {
      const task = {
        id: "t_selftest_miss",
        title: "（watcher 自测）请只回复两个英文单词 miss-ok。禁止使用任何工具，禁止写任何文件。",
        body: "[会话继承:zzz不存在的关键词xyz]",
        provider_override: "deepseek-official", model_override: "deepseek-v4-flash"
      };
      const before = new Set(readdirSync(SESS_ROOT));
      const outcome = await runTask(ctx, task, config, running);
      check("C-miss: 结果文本非空且含 miss-ok", /miss-ok/i.test(outcome.text ?? ""), true);
      check("C-miss: 结果不带 inheritedSession（回退 create）", outcome.inheritedSession, undefined);
      const newDir = readdirSync(SESS_ROOT).find((d) => d.startsWith(TEST_PREFIX_MISS) && !before.has(d));
      check("C-miss: 回退创建了 session-hermes-t_selftest_miss-* 会话", newDir !== undefined, true);
      if (newDir) { createdIds.push(newDir); attachedIds.push(newDir); }
    }
  } catch (err) {
    failures++;
    console.error("FATAL:", err instanceof Error ? err.stack : err);
  } finally {
    // 清理：先 detach（registry 仍可用），再 shutdown，最后删测试存档
    for (const id of attachedIds) {
      try {
        const ws = await registry.resolveByPath(CWD);
        await ws?.detachSession(id);
      } catch (e) { log("detach failed (ignored):", id, e instanceof Error ? e.message : String(e)); }
    }
    try { await shutdown.shutdown(0); } catch (e) { log("shutdown warn:", String(e)); }
    for (const id of createdIds) {
      try { rmSync(join(SESS_ROOT, id), { recursive: true, force: true }); } catch (e) { log("rm failed (ignored):", id); }
    }
    const outPath = new URL("./results-integration.json", import.meta.url).pathname;
    writeFileSync(outPath, JSON.stringify({ total: results.length, failures, results }, null, 2));
    console.log(`\nintegration-resume.mjs: ${results.length - failures}/${results.length} passed, failures=${failures} (results: ${outPath})`);
    process.exit(failures === 0 ? 0 : 1);
  }
}

main().catch((e) => { console.error("main crash", e); process.exit(1); });
