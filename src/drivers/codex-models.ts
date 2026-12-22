import { CODEX_CHAT_EFFORTS, CodexModelId } from "../config.ts";
import type { CodexClient } from "./codex-client.ts";
import type { CodexChatModel } from "./types.ts";

interface ModelEntry {
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  inputModalities?: string[];
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
}

// Only expose fields used by the picker. Model IDs must round-trip through config.toml.
export async function readCodexModels(client: Pick<CodexClient,"request">): Promise<CodexChatModel[]> {
  const models = new Map<string,CodexChatModel>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 6000;
  let cursor: string | undefined;
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || cursors.size >= 20) throw new Error("模型列表读取超时");
    const page = await client.request<{data: ModelEntry[]; nextCursor?: string | null}>(
      "model/list", { includeHidden:false, limit:100, ...(cursor ? {cursor} : {}) }, remaining,
    );
    if (!Array.isArray(page?.data)) throw new Error("模型列表格式无效");
    for (const m of page.data) {
      const parsed = CodexModelId.safeParse(m?.model);
      if (!parsed.success || !parsed.data || m.hidden || models.has(parsed.data)) continue;
      if (m.inputModalities && !m.inputModalities.includes("text")) continue;
      const efforts = CODEX_CHAT_EFFORTS.filter(e =>
        !m.supportedReasoningEfforts?.length || m.supportedReasoningEfforts.some(item => item?.reasoningEffort === e));
      if (!efforts.length) continue;
      const id = parsed.data;
      const displayName = typeof m.displayName === "string" && m.displayName.trim().length <= 100
        ? m.displayName.trim() || id : id;
      const defaultEffort = efforts.find(e => e === m.defaultReasoningEffort)
        ?? (efforts.includes("medium") ? "medium" : efforts[0]);
      models.set(id, { id, displayName, isDefault:m.isDefault === true, efforts, defaultEffort });
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (typeof cursor !== "string" || cursors.has(cursor)) throw new Error("模型列表分页无效");
      cursors.add(cursor);
    }
  } while (cursor);
  if (!models.size) throw new Error("未取得可用于主对话的模型");
  return [...models.values()];
}
