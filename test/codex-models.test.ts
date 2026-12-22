import test from "node:test";
import assert from "node:assert/strict";
import { readCodexModels } from "../src/drivers/codex-models.ts";

test("the picker uses usable model slugs and projects only public menu fields", async () => {
  let calls = 0;
  const result = await readCodexModels({
    async request<T>(method: string, params?: unknown) {
      calls++;
      assert.equal(method,"model/list");
      assert.deepEqual(params,{includeHidden:false,limit:100});
      return {data:[
        {model:"gpt-a", id:"internal-id", displayName:"GPT A", isDefault:true, description:"never expose",
          supportedReasoningEfforts:[{reasoningEffort:"high"},{reasoningEffort:"ultra"}],defaultReasoningEffort:"ultra"},
        {model:"gpt-b", inputModalities:["text"]},
        {model:"gpt-b"},
        {model:"audio-only", inputModalities:["audio"]},
        {model:"unsupported", supportedReasoningEfforts:[{reasoningEffort:"minimal"}]},
        {model:"hidden", hidden:true},
        {model:"../../local"},
        {model:"a".repeat(101)}, null, {},
      ]} as T;
    },
  });
  assert.equal(calls,1);
  assert.deepEqual(result,[
    {id:"gpt-a", displayName:"GPT A", isDefault:true, efforts:["high"],defaultEffort:"high"},
    {id:"gpt-b", displayName:"gpt-b", isDefault:false,efforts:["low","medium","high","xhigh"],defaultEffort:"medium"},
  ]);
});

test("empty and cyclic model pages cannot replace the picker with a partial list", async () => {
  for (const reply of [{data:[]}, {data:[{model:"ok"}],nextCursor:"repeat"}]) {
    let calls = 0;
    await assert.rejects(readCodexModels({
      async request<T>() { calls++; return reply as T; },
    }));
    assert.ok(calls <= 2);
  }
});
