/**
 * Live subscription smoke test. Only the OneBot HTTP peer is simulated.
 * Uses a synthetic conversation and a disposable DB. Never connects to QQ.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parse } from "smol-toml";
import { scopeToSafeDir, type ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager, detectValidImageBufferExt } from "../src/drawing/image-provider.ts";
import { CodexDriver } from "../src/drivers/codex-driver.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";

const root = path.resolve(import.meta.dirname, "..");
const cfgPath = fs.existsSync(path.join(root, "config", "config.toml"))
  ? path.join(root, "config", "config.toml")
  : path.join(root, "config", "config.example.toml");
const cfg = parse(fs.readFileSync(cfgPath, "utf8"));
const network = cfg.network as Record<string, string>;
const channel = new DrawingManager(root, {allowLegacySeed:false}).getPublicFallbacks()
  .find(c => c.enabled && c.protocol === "grok_cli" && c.baseUrl === "grok://cli");
assert.ok(channel?.supportsEdit, "需要启用支持改图的官方 Grok CLI 通道");
const scope = "group:10001";
const hash = (b:Buffer) => createHash("sha256").update(b).digest("hex");
const dir = path.join(root, "data", "verification");
fs.mkdirSync(dir, {recursive:true});
const output = fs.mkdtempSync(path.join(dir, "grok-"));
console.log("回传文件目录", output);
const tmp = fs.mkdtempDisposableSync(path.join(root, ".bot-agy-real-draw-"));
const db = new RuntimeDB(":memory:", "codex");
const home = path.join(tmp.path, "agent-home");
const cache = path.join(home, "media_cache", scopeToSafeDir(scope));
fs.mkdirSync(cache, {recursive:true});
const received: {quote:string; text:string; image?:Buffer; time:number}[] = [];
const server = http.createServer(async (req,res) => {
  try {
    assert.equal(req.method,"POST");
    assert.equal(req.url,"/send_group_msg");
    assert.ok(!req.headers.authorization);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const {group_id, message} = JSON.parse(Buffer.concat(chunks).toString("utf8")) as
      {group_id:number; message:OneBotSegment[]};
    assert.equal(group_id,10001);
    assert.equal(message[0].type,"reply");
    const quote = String(message[0].data.id);
    const images = message.filter(s => s.type === "image");
    assert.ok(images.length <= 1);
    const text = message.filter(s=>s.type==="text").map(s=>s.data.text).join("").trim();
    let image:Buffer|undefined;
    if (images.length) {
      const file = String(images[0].data.file);
      assert.ok(file.startsWith("base64://"));
      image = Buffer.from(file.slice(9),"base64");
      assert.ok(detectValidImageBufferExt(image));
    }
    received.push({quote,text,image,time:Date.now()});
    console.log("OneBot 模拟端收到", quote, image ? image.length + " bytes" : text.slice(0,65));
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({status:"ok",retcode:0,data:{message_id:9000+received.length}}));
  } catch {
    res.writeHead(400).end();
  }
});
server.listen(0,"127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const configMgr = {
  rootDir: tmp.path, resolveSnowLumaToken: () => "",
  snapshot: { version:1, personaText:"你是小助手，正在和群友聊天。简短自然地回答，明确委托要调用对应的分身动作。",
    config:{
      bot: {self_qq:"10002",owner_qq:"30001",primary_name:"小助手"},
      network: {proxy_url:network.proxy_url,no_proxy:network.no_proxy,ntqq_data_dir:"",
        snowluma_http:"http://127.0.0.1:"+addr.port, outbound_enabled:true},
      models: {turn_timeout_ms:90000},
      codex: {bin:"codex",model:"",reasoning_effort:"medium", ...(cfg.codex as object)},
      gate: {blocked_groups:[],silent_groups:[],nsfw_sticker_blocked_groups:[]},
      drawing: {enabled:true,provider:"grok_first",disabled_groups:[],strict_sfw_groups:[],group_cooldown_sec:0},
      limits: {group_max_chars:700,group_max_bubbles:1,max_media_bytes:24*1024*1024,group_max_web_search_per_turn:0},
    }},
} as unknown as ConfigManager;
const mediaResolver = new MediaResolver({configMgr,db,agentHomeDir:home});
const onebot = new OneBotClient({configMgr,db,mediaResolver}); // no WS start
const drawingMgr = new DrawingManager(tmp.path,{allowLegacySeed:false,
  fetchFn:async()=>{throw new Error("禁止使用备用 API");}});
drawingMgr.saveFallbacksFromWebUi([{id:"grok_cli_direct",protocol:"grok_cli",model:channel.model,
  timeoutSec:channel.timeoutSec,supportsEdit:true}]);
let reference:Buffer|undefined;
let calls = 0;
let finishedAt = 0;
const run = drawingMgr.runFallbackChain.bind(drawingMgr);
drawingMgr.runFallbackChain = async (request,config,filter) => {
  assert.equal(request.backend,"codex");
  assert.ok(request.signal);
  assert.equal(++calls,reference ? 2 : 1);
  const refs = request.referenceImagePaths ?? [];
  assert.equal(refs.length,reference ? 1 : 0);
  if (reference) {
    assert.equal(path.dirname(refs[0]),cache);
    assert.equal(hash(fs.readFileSync(refs[0])),hash(reference));
  }
  console.log("调用官方 Grok CLI",channel.model,refs.length ? "image_edit" : "image_gen","参考图",refs.length);
  const result = await run(request,config,filter);
  finishedAt = Date.now();
  console.log("Grok 完成", {ok:result.ok,ms:Math.round(result.durationMs),attempts:result.attempts?.length,
    originalRejected:!!result.attempts?.some(a=>a.skippedAsOriginal)});
  if (!result.ok) {
    const why = result.error ?? "";
    console.log("失败类别", /限额|limit|quota/i.test(why) ? "额度" : /未产出/.test(why) ? "无图片" :
      /Command failed/.test(why) ? "进程退出" : /未修改/.test(why) ? "退回原图" : "其他");
  }
  return result;
};
const qq = new QqMcpService({configMgr,db,onebot,mediaResolver,drawingMgr,stickersDir:path.join(tmp.path,"stickers")});
const router = new DaemonMcpRouter({qqMcp:qq,lifeMcp:{} as never,memoryMcp:{} as never});
const tools = router.getTools().filter(t=>["qq_send_message","qq_draw_fallback","qq_prepare_media"].includes(t.name));
router.getTools = () => tools;
const driver = new CodexDriver({
  configMgr:{...configMgr,rootDir:root} as ConfigManager, db, router, agentHomeDir:home,
  sendImages:qq.deliverTaskImages.bind(qq),
  checkDraw:(turn,prompt)=>drawingMgr.checkQuota(turn,configMgr.snapshot.config,prompt,{isBuiltinAgy:false}).allowed,
});
async function ask(id:string, question:string, mediaId?:string) {
  db.insertMessage({scope_key:scope,platform_msg_id:id,sender_id:"20001",sender_name:"测试",
    raw_text:question,rendered_text:question,media_json:JSON.stringify(mediaId?[mediaId]:[]),is_self:0,is_bot:0,ts_ms:Date.now()});
  const auth:ActiveTurnAuth = {scopeKey:scope,turnId:"check_"+id,triggerMsgId:id,triggerSenderId:"20001",
    isGroup:true,triggeredByHumanAt:true,targetIsPeerBot:false,webSearchCount:0,usedBrowserSubagent:false,
    outboundBubbles:0,outboundChars:0,configVersion:1,cancelled:false,procGen:"",conversationId:"",
    taskSources:[{msgId:id,senderId:"20001",direct:true,humanAt:true}]};
  const r = await driver.executeTurn(scope,"【本轮新增未读】[msg_id="+id+"] 测试(20001) @你 "+question, auth);
  console.log("主会话",id,r.monologueText,r.durationMs,"ms");
  assert.equal(r.error,undefined);
  return r.monologueText;
}

async function verify(id:string, question:string, mediaId?:string) {
  const start = Date.now();
  const name = mediaId ? "edit" : "draw";
  const relevant = () => received.filter(r=>r.quote===id);
  const action = await ask(id,question,mediaId);
  assert.ok(action.endsWith("qq_draw_fallback"));
  assert.match(relevant()[0]?.text ?? "",mediaId ? /分身.*改图/ : /分身.*画图/);
  if (!mediaId && driver.tasks.pool.stats().running) {
    await ask("102","小助手，你还在吗？就回我「在呢」两个字，继续让分身画，不要重新派任务。");
  }
  while(driver.tasks.pool.list(scope).length) {
    assert.ok(Date.now()-start < 300000,"等待任务超时");
    await pause(100);
  }
  const replies = relevant();
  assert.equal(replies.length,2,"应有一次接单和一次回送");
  const bytes = replies[1].image;
  assert.ok(bytes && !replies[0].image, "未收到最终图片");
  assert.ok(replies[0].time < finishedAt);
  const row = db.listGeneratedImages().find(r=>hash(fs.readFileSync(r.file_path))===hash(bytes));
  assert.ok(row && row.scope_key===scope && row.sender_id==="20001" && row.provider.startsWith("fallback:grok_cli_direct("));
  if (reference) assert.notEqual(hash(reference),hash(bytes));
  const file = path.join(output,name+"."+detectValidImageBufferExt(bytes));
  fs.writeFileSync(file,bytes,{flag:"wx"});
  console.log("图片回传验证通过", {name,ackMs:replies[0].time-start,totalMs:replies[1].time-start,sha256:hash(bytes)});
  if (!mediaId) {
    const chat = received.find(r=>r.quote==="102");
    console.log("同群聊天在绘图完成前回送",!!chat && chat.time < finishedAt);
  }
  return bytes;
}

try {
  reference = await verify("101","小助手，帮我画一张方形手办摄影图。一只薄荷绿色的小猫陶瓷手办戴着鲜黄色的针织围巾，头上没有帽子，坐在木桌上，旁边有两本旧书。柔和的窗光，浅景深，正面全身，背景简洁，无字。");
  const {mediaId} = mediaResolver.registerInboundMedia(scope,{kind:"image",sizeBytes:reference.length});
  const local = path.join(cache,mediaId+"."+detectValidImageBufferExt(reference));
  fs.writeFileSync(local,reference,{flag:"wx"});
  db.upsertMediaItem({...db.getMediaItem(mediaId,scope)!,local_path:local});
  await verify("103","小助手，帮我改这张图。把小猫的黄色围巾换成亮蓝色，再给它戴一顶红色毛线帽。保留小猫的姿势、造型、书本、光线和原有构图。使用这张图作为改图参考。[图片 media_id="+mediaId+"]",mediaId);
  assert.equal(calls,2);
  assert.equal(received.filter(r=>r.image).length,2);
  assert.equal(db.listGeneratedImages().length,2);
  console.log("真实生图和改图均已回传，未连接 QQ。");
} finally {
  await driver.shutdown();
  server.close();
  db.close();
  tmp.remove();
}
