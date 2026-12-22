# qq-cortex 受控热插拔扩展目录 (`extensions/`)

将独立插件子目录放入本文件夹（例如 `extensions/trpg_dice/`），**无需重启守护进程**即可自动热挂载为 MCP 工具（也可在本地 WebUI「热讯、隧道与闹钟」页一键重载查看）。

## 安全边界
- 所有扩展脚本均在 **按当前 QQ 会话物理隔离的零网络沙箱**（Node 24 `--permission` 或 Python C 级审计钩子）中运行：
  - **只读可见范围**：当前扩展自身目录 `extensions/<id>/` + 本次隔离临时目录；
  - **严禁越权**：禁止联网、禁止启动子进程、禁止读取宿主 `config/`、`data/`、`memory/` 或其他群缓存；
  - **输出图片直发**：扩展脚本在当前工作目录（`process.env.OUTPUT_DIR`）生成的 `.png` / `.jpg` / `.gif` / `.webp` 会自动返回绝对路径，可供机器人直接调 `qq_send_image` 发送。
- 支持访问级别 `"access": "all"`（默认，群聊与私聊可用）或 `"access": "owner_only"`（硬件级锁死仅对配置中的主人 `owner_qq` 私聊开放）。

## 目录结构示例 (`extensions/trpg_dice/`)

1. `extension.json`：
```json
{
  "id": "trpg_dice",
  "name": "跑团检定骰子",
  "description": "多面骰表达式投掷与检定",
  "enabled": true,
  "access": "all",
  "tools": [
    {
      "name": "roll",
      "description": "执行多面骰表达式（如 3d6+2、d100）",
      "script": "roll.ts",
      "language": "typescript",
      "timeout_sec": 5,
      "inputSchema": {
        "type": "object",
        "properties": {
          "expr": { "type": "string", "description": "骰子表达式，如 3d6+2" }
        },
        "required": ["expr"]
      }
    }
  ]
}
```

2. `roll.ts`（通过 `process.env.EXTENSION_ARGS_JSON` 读取调用参数，打印结果到 `stdout`）：
```ts
const args = JSON.parse(process.env.EXTENSION_ARGS_JSON || "{}");
console.log("收到表达式:", args.expr);
```

3. 可选 `SKILL.md`：简短补充该扩展的触发时机或参数约定（500 字内）。
