import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment, type ParsedInboundMessage } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { compactTranscriptForMemoryDistill } from "../src/scheduler/sleep-runner.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "private:88990011",
    turnId: "turn_pfile_1",
    procGen: "pg_pfile_1",
    conversationId: "conv_pfile_12345678",
    isGroup: false,
    triggerMsgId: "99001",
    triggerSenderId: "88990011",
    triggeredByHumanAt: false,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("1. Persona prompt stays strictly under 2,000 body chars with 0 '呀' and documents private file edit workflow", () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const raw = fs.readFileSync(personaPath, "utf8");
  const fmMatch = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fmMatch, "persona frontmatter must exist");
  const body = raw.slice(fmMatch[0].length).trim();
  const bodyChars = [...body].length;
  assert.ok(bodyChars < 2000, `persona body must stay < 2000 chars, got ${bodyChars}`);
  assert.equal((raw.match(/呀/g) ?? []).length, 0, "persona must contain 0 '呀'");
  assert.ok(body.includes("qq_prepare_file"), "persona must mention qq_prepare_file");
  assert.ok(body.includes("qq_send_private_file"), "persona must mention qq_send_private_file");
});

test("2. Inbound private file registration, qq_prepare_file UTF-8 preview, cross-user isolation, and direct text modification return", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-pfile-txt-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    cfgMgr.snapshot.config.script_sandbox.access_mode = "all";
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const getUrlPayloads: Array<Record<string, unknown>> = [];
    const sampleMarkdown = "# 周报初稿\n- 已完成：接口联调\n- 待处理：压测报告\n";

    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.endsWith("/get_private_file_url")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        getUrlPayloads.push(body);
        return new Response(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: { url: "http://127.0.0.1:19999/mock_download/weekly.md" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr === "http://127.0.0.1:19999/mock_download/weekly.md") {
        return new Response(Buffer.from(sampleMarkdown, "utf8"), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      fetchImpl: mockFetch,
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    const uploadedPrivateFiles: Array<Record<string, unknown>> = [];
    const sentPrivateSegments: Array<{ uid: string; segments: OneBotSegment[] }> = [];
    onebot.callApi = (async (endpoint: string, payload: Record<string, unknown>) => {
      if (endpoint === "/upload_private_file") {
        uploadedPrivateFiles.push(payload);
        return { ok: true, data: { file_id: "out_fid_1001" } };
      }
      return { ok: true, data: {} };
    }) as typeof onebot.callApi;
    onebot.sendPrivateSegments = async (uid: string, segments: OneBotSegment[]) => {
      sentPrivateSegments.push({ uid, segments });
      return { ok: true, messageId: `pm_${sentPrivateSegments.length}` };
    };

    const scriptRunner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir,
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      scriptRunner,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });
    const guard = new PreToolGuard(agentHome);

    // Emit inbound private file with traversal/reserved name + inbound group file
    const inboundMsgs: ParsedInboundMessage[] = [];
    onebot.on("inboundMessage", (m: ParsedInboundMessage) => inboundMsgs.push(m));

    await (onebot as unknown as { handleRawEvent: (s: string) => Promise<void> }).handleRawEvent(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        sub_type: "friend",
        message_id: 50001,
        user_id: 88990011,
        sender: { user_id: 88990011, nickname: "测试好友A" },
        message: [
          {
            type: "file",
            data: {
              name: "../../CON<weekly>.md",
              file_id: "in_fid_weekly_1",
              file_hash: "sha_weekly_hash",
              file_size: Buffer.byteLength(sampleMarkdown, "utf8"),
            },
          },
        ],
        time: 1735000000,
      }),
    );

    await (onebot as unknown as { handleRawEvent: (s: string) => Promise<void> }).handleRawEvent(
      JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 200000002,
        message_id: 50002,
        user_id: 88990011,
        sender: { user_id: 88990011, nickname: "测试好友A" },
        message: [
          {
            type: "file",
            data: { name: "群共享表格.xlsx", file_id: "grp_fid_1", file_size: 4096 },
          },
        ],
        time: 1735000005,
      }),
    );

    assert.equal(inboundMsgs.length, 2);
    const privMsg = inboundMsgs[0]!;
    const grpMsg = inboundMsgs[1]!;
    assert.equal(privMsg.mediaIds.length, 1);
    const filId = privMsg.mediaIds[0]!;
    assert.ok(filId.startsWith("fil_"), `expected fil_ prefix, got ${filId}`);
    assert.ok(privMsg.renderedText.includes("查看或修改前请先调 qq_prepare_file"));
    assert.ok(!privMsg.renderedText.includes(".."), "traversal segments must be stripped");

    // Group file must NOT register fil_xxx
    assert.equal(grpMsg.mediaIds.length, 0);
    assert.ok(grpMsg.renderedText.includes('[群文件: "群共享表格.xlsx"'));

    // PreToolGuard & Router must block qq_prepare_file and qq_send_private_file in group chat
    const groupTurn = makeTurn({ scopeKey: "group:200000002", isGroup: true });
    assert.equal(
      guard.evaluate(
        groupTurn,
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "bot-agy", ToolName: "qq_prepare_file" },
          },
        },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );
    assert.equal(
      guard.evaluate(
        groupTurn,
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "bot-agy", ToolName: "qq_send_private_file" },
          },
        },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );
    const grpPrep = await router.dispatchToolCall(groupTurn, "qq_prepare_file", { file_id: filId });
    assert.equal(grpPrep.isError, true);

    // Cross-user private chat (User B = 77665544) trying to prepare User A's filId -> DENIED
    const otherPrivTurn = makeTurn({
      scopeKey: "private:77665544",
      triggerSenderId: "77665544",
    });
    const crossPrep = await router.dispatchToolCall(otherPrivTurn, "qq_prepare_file", {
      file_id: filId,
    });
    assert.equal(crossPrep.isError, true);

    // User A (88990011) prepares their own private file -> succeeds & previews UTF-8 content
    const userATurn = makeTurn({ scopeKey: "private:88990011", triggerSenderId: "88990011" });
    assert.equal(
      guard.evaluate(
        userATurn,
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "bot-agy", ToolName: "qq_prepare_file" },
          },
        },
        cfgMgr.snapshot.config,
      ).decision,
      "allow",
    );
    const prepRes = await router.dispatchToolCall(userATurn, "qq_prepare_file", { file_id: filId });
    assert.equal(prepRes.isError, false, prepRes.text);
    assert.ok(prepRes.text.includes("# 周报初稿"));
    assert.equal(getUrlPayloads.length, 1);
    assert.equal(getUrlPayloads[0]!.user_id, 88990011);
    assert.equal(getUrlPayloads[0]!.file_id, "in_fid_weekly_1");
    assert.equal(getUrlPayloads[0]!.file_hash, "sha_weekly_hash");

    const pathMatch = prepRes.text.match(/- 本地隔离路径:\s*(.+)/);
    assert.ok(pathMatch, "local path must be returned");
    const materializedPath = pathMatch[1]!.trim();
    assert.ok(fs.existsSync(materializedPath));

    // PreToolGuard allows read_file on User A's materialized file for User A, but DENIES for User B!
    assert.equal(
      guard.evaluate(
        userATurn,
        { toolCall: { name: "read_file", args: { Path: materializedPath } } },
        cfgMgr.snapshot.config,
      ).decision,
      "allow",
    );
    assert.equal(
      guard.evaluate(
        otherPrivTurn,
        { toolCall: { name: "read_file", args: { Path: materializedPath } } },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );

    // Security rejections on qq_send_private_file:
    // (a) Host file escape -> DENIED
    const hostEscape = await router.dispatchToolCall(userATurn, "qq_send_private_file", {
      file_path: path.join(PROJECT_ROOT, "config", "config.example.toml"),
    });
    assert.equal(hostEscape.isError, true);

    // (b) Another user's script_sandbox file -> DENIED
    const otherUserSbxDir = path.join(agentHome, "script_sandbox", "private_77665544", "run_x");
    fs.mkdirSync(otherUserSbxDir, { recursive: true });
    const otherUserOut = path.join(otherUserSbxDir, "secret.txt");
    fs.writeFileSync(otherUserOut, "other user data", "utf8");
    const crossSendDeny = await router.dispatchToolCall(userATurn, "qq_send_private_file", {
      file_path: otherUserOut,
    });
    assert.equal(crossSendDeny.isError, true);

    // (c) Private key leak in inline content -> DENIED
    const keyLeakDeny = await router.dispatchToolCall(userATurn, "qq_send_private_file", {
      file_name: "leak.pem",
      content: ["-----BEGIN", "RSA PRIVATE KEY-----\nabc\n-----END", "RSA PRIVATE KEY-----"].join(" "),
    });
    assert.equal(keyLeakDeny.isError, true);

    // Valid direct text modification & send-back with caption!
    const modifiedMd = "# 周报终稿\n- 已完成：接口联调、压测报告通过\n- 下周计划：灰度上线\n";
    const sendOk = await router.dispatchToolCall(userATurn, "qq_send_private_file", {
      file_name: "../周报_终稿.md",
      content: modifiedMd,
      caption: "按你的要求把压测结果和下周灰度计划补好发回来啦！",
    });
    assert.equal(sendOk.isError, false, sendOk.text);
    assert.equal(uploadedPrivateFiles.length, 1);
    const up = uploadedPrivateFiles[0]!;
    assert.equal(up.user_id, 88990011);
    assert.equal(up.name, "周报_终稿.md");
    assert.equal(up.upload_file, true);
    assert.ok(String(up.file).startsWith("file:///"));
    const sentDiskPath = fileURLToPath(String(up.file));
    assert.equal(fs.readFileSync(sentDiskPath, "utf8"), modifiedMd);
    assert.equal(sentPrivateSegments.length, 1);
    assert.equal(sentPrivateSegments[0]!.uid, "88990011");

    // Duplicate upload of identical filename+size in the same turn -> idempotency blocked
    const dupDeny = await router.dispatchToolCall(userATurn, "qq_send_private_file", {
      file_name: "周报_终稿.md",
      content: modifiedMd,
    });
    assert.equal(dupDeny.isError, true);

    // Sleep memory transcript compaction formats inbound & outbound private file records cleanly
    const recent = db.getRecentMessages("private:88990011", 10);
    const compacted = compactTranscriptForMemoryDistill(recent, {
      ownerQq: cfgMgr.snapshot.config.bot.owner_qq,
    });
    assert.ok(compacted.includes('[已发回修改后文件: "周报_终稿.md"]'), compacted);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("3. End-to-end sandbox modification of Excel (.xlsx) and Word (.docx) files and private file delivery", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-pfile-office-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    cfgMgr.snapshot.config.script_sandbox.access_mode = "all";
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const uploadedFiles: Array<{ name: string; diskPath: string; userId: number }> = [];
    onebot.callApi = (async (endpoint: string, payload: Record<string, unknown>) => {
      if (endpoint === "/upload_private_file") {
        uploadedFiles.push({
          name: String(payload.name),
          diskPath: fileURLToPath(String(payload.file)),
          userId: Number(payload.user_id),
        });
        return { ok: true, data: { file_id: `out_office_${uploadedFiles.length}` } };
      }
      return { ok: true, data: {} };
    }) as typeof onebot.callApi;

    const scriptRunner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir,
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      scriptRunner,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    const userTurn = makeTurn({
      scopeKey: "private:88990011",
      turnId: "turn_office_1",
      triggerSenderId: "88990011",
    });

    // Step A: Generate seed .xlsx and .docx fixtures using the sandbox itself, then copy them into media_cache as user's inbound files
    const seedRes = await router.dispatchToolCall(userTurn, "sandbox_run_script", {
      language: "python",
      code: `
import openpyxl
import docx
import pypdf
import csv

winapi_blocked = False
try:
    import _winapi
except ImportError:
    winapi_blocked = True
assert winapi_blocked, "_winapi must stay blocked"

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "预算表"
ws.append(["项目", "金额"])
ws.append(["服务器", 120])
ws.append(["域名", 230])
wb.save("seed_budget.xlsx")

doc = docx.Document()
doc.add_heading("活动方案（初稿）", level=1)
doc.add_paragraph("状态：初稿待确认")
doc.save("seed_plan.docx")
print("SEED_OK")
`,
    });
    assert.equal(seedRes.isError, false, seedRes.text);
    const seedXlsxMatch = seedRes.text.match(/([^\r\n]+seed_budget\.xlsx)/);
    const seedDocxMatch = seedRes.text.match(/([^\r\n]+seed_plan\.docx)/);
    assert.ok(seedXlsxMatch && seedDocxMatch, seedRes.text);
    const extractPath = (line: string) => {
      const idx = line.indexOf("): ");
      return (idx >= 0 ? line.slice(idx + 3) : line).trim();
    };

    const userCacheDir = path.join(agentHome, "media_cache", "private_88990011", "files");
    fs.mkdirSync(userCacheDir, { recursive: true });
    const inXlsx = path.join(userCacheDir, "fil_xlsx_01_budget.xlsx");
    const inDocx = path.join(userCacheDir, "fil_docx_01_plan.docx");
    fs.copyFileSync(extractPath(seedXlsxMatch[1]!), inXlsx);
    fs.copyFileSync(extractPath(seedDocxMatch[1]!), inDocx);

    db.upsertMediaItem({
      media_id: "fil_xlsx_01",
      scope_key: "private:88990011",
      kind: "file",
      md5: "",
      file_ref: "fid_x1",
      file_name: "budget.xlsx",
      file_hash: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: fs.statSync(inXlsx).size,
      duration_sec: 0,
      local_path: inXlsx,
      created_ms: Date.now(),
    });
    db.upsertMediaItem({
      media_id: "fil_docx_01",
      scope_key: "private:88990011",
      kind: "file",
      md5: "",
      file_ref: "fid_d1",
      file_name: "plan.docx",
      file_hash: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: fs.statSync(inDocx).size,
      duration_sec: 0,
      local_path: inDocx,
      created_ms: Date.now(),
    });

    // Step B: qq_prepare_file returns tailored openpyxl & python-docx instructions
    const prepXlsx = await router.dispatchToolCall(userTurn, "qq_prepare_file", {
      file_id: "fil_xlsx_01",
    });
    assert.equal(prepXlsx.isError, false, prepXlsx.text);
    assert.ok(prepXlsx.text.includes("openpyxl"));

    const prepDocx = await router.dispatchToolCall(userTurn, "qq_prepare_file", {
      file_id: "fil_docx_01",
    });
    assert.equal(prepDocx.isError, false, prepDocx.text);
    assert.ok(prepDocx.text.includes("python-docx"));

    // Step C: Modify both .xlsx and .docx inside isolated sandbox_run_script using input_media_ids
    const editRes = await router.dispatchToolCall(userTurn, "sandbox_run_script", {
      language: "python",
      input_media_ids: ["fil_xlsx_01", "fil_docx_01"],
      code: `
import json, os
import openpyxl
import docx
import pypdf
import csv

winapi_blocked = False
try:
    import _winapi
except ImportError:
    winapi_blocked = True
assert winapi_blocked, "_winapi must stay blocked"

inputs = json.loads(os.environ["INPUT_FILES_JSON"])

wb = openpyxl.load_workbook(inputs["fil_xlsx_01"])
ws = wb["预算表"]
total = sum(row[1] for row in ws.iter_rows(min_row=2, values_only=True))
ws.append(["总计", total])
wb.save("budget_modified.xlsx")

doc = docx.Document(inputs["fil_docx_01"])
for p in doc.paragraphs:
    if "初稿" in p.text:
        p.text = p.text.replace("初稿", "终稿（已审定）")
doc.add_paragraph("备注：预算总额 350 元已核对无误")
doc.save("plan_modified.docx")

# Read back immediately to verify integrity
wb2 = openpyxl.load_workbook("budget_modified.xlsx")
rows2 = list(wb2["预算表"].iter_rows(values_only=True))
doc2 = docx.Document("plan_modified.docx")
paras2 = [p.text for p in doc2.paragraphs]
print("XLSX_LAST_ROW=" + json.dumps(rows2[-1], ensure_ascii=False))
print("DOCX_PARAS=" + json.dumps(paras2, ensure_ascii=False))
`,
    });
    assert.equal(editRes.isError, false, editRes.text);
    assert.ok(editRes.text.includes('XLSX_LAST_ROW=["总计", 350]'), editRes.text);
    assert.ok(editRes.text.includes("终稿（已审定）"), editRes.text);

    const outXlsxLine = editRes.text.match(/([^\r\n]+budget_modified\.xlsx)/);
    const outDocxLine = editRes.text.match(/([^\r\n]+plan_modified\.docx)/);
    assert.ok(outXlsxLine && outDocxLine, editRes.text);

    // Step D: Send both modified Office files back to the private QQ user via qq_send_private_file!
    const sendXlsx = await router.dispatchToolCall(userTurn, "qq_send_private_file", {
      file_path: extractPath(outXlsxLine[1]!),
      file_name: "预算表_已加总计.xlsx",
    });
    assert.equal(sendXlsx.isError, false, sendXlsx.text);

    const sendDocx = await router.dispatchToolCall(userTurn, "qq_send_private_file", {
      file_path: extractPath(outDocxLine[1]!),
      file_name: "活动方案_终稿.docx",
    });
    assert.equal(sendDocx.isError, false, sendDocx.text);

    assert.equal(uploadedFiles.length, 2);
    assert.equal(uploadedFiles[0]!.name, "预算表_已加总计.xlsx");
    assert.equal(uploadedFiles[0]!.userId, 88990011);
    assert.ok(fs.statSync(uploadedFiles[0]!.diskPath).size > 1000);

    assert.equal(uploadedFiles[1]!.name, "活动方案_终稿.docx");
    assert.equal(uploadedFiles[1]!.userId, 88990011);
    assert.ok(fs.statSync(uploadedFiles[1]!.diskPath).size > 1000);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
