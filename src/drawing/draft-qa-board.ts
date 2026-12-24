import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface NormalizedFocusRegion {
  id: string;
  label: string;
  /** Normalized [x1, y1, x2, y2] in [0, 1] */
  box: [number, number, number, number];
}

export interface BuildDraftInspectionBoardOptions {
  draftPath: string;
  referencePath?: string;
  focusRegions?: unknown;
  outputDir: string;
  pythonBin?: string;
  timeoutMs?: number;
}

export interface DraftInspectionBoardResult {
  ok: boolean;
  boardPath?: string;
  regionsUsed: NormalizedFocusRegion[];
  draftWidth?: number;
  draftHeight?: number;
  hasReference?: boolean;
  error?: string;
}

const REGION_PRESETS: Record<string, { label: string; box: [number, number, number, number] }> = {
  head_crown: { label: "头顶颅冠/角根解剖区", box: [0.16, 0.0, 0.84, 0.44] },
  horns: { label: "头顶颅冠/角根解剖区", box: [0.16, 0.0, 0.84, 0.44] },
  top_head: { label: "头顶颅冠/耳朵发型区", box: [0.16, 0.0, 0.84, 0.44] },
  eyes: { label: "双眼瞳孔纹样/面部区", box: [0.20, 0.10, 0.80, 0.52] },
  face: { label: "面部五官与表情特写", box: [0.20, 0.10, 0.80, 0.52] },
  hands_prop: { label: "手部道具/手持物文字区", box: [0.16, 0.34, 0.84, 0.90] },
  text_label: { label: "局部文字/数字标牌特写", box: [0.16, 0.30, 0.84, 0.88] },
  text: { label: "局部文字/数字标牌特写", box: [0.16, 0.30, 0.84, 0.88] },
  left_subject: { label: "画面左侧主体 (VIEWER'S LEFT)", box: [0.0, 0.04, 0.52, 0.68] },
  viewer_left: { label: "画面左侧主体 (VIEWER'S LEFT)", box: [0.0, 0.04, 0.52, 0.68] },
  right_subject: { label: "画面右侧主体 (VIEWER'S RIGHT)", box: [0.48, 0.04, 1.0, 0.68] },
  viewer_right: { label: "画面右侧主体 (VIEWER'S RIGHT)", box: [0.48, 0.04, 1.0, 0.68] },
  center_detail: { label: "画面中心主体细节区", box: [0.20, 0.18, 0.80, 0.78] },
  center: { label: "画面中心主体细节区", box: [0.20, 0.18, 0.80, 0.78] },
  upper_half: { label: "上半身与头部全景特写", box: [0.08, 0.0, 0.92, 0.56] },
  lower_half: { label: "下半身与道具特写", box: [0.08, 0.44, 0.92, 1.0] },
};

function clampNormalizedBox(nums: number[]): [number, number, number, number] | null {
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return null;
  let [x1, y1, x2, y2] = nums as [number, number, number, number];
  // 兼容误传 0~100 或 0~1000 百分比坐标
  if (Math.max(x1, y1, x2, y2) > 1.5 && Math.max(x1, y1, x2, y2) <= 100) {
    x1 /= 100;
    y1 /= 100;
    x2 /= 100;
    y2 /= 100;
  } else if (Math.max(x1, y1, x2, y2) > 100 && Math.max(x1, y1, x2, y2) <= 1000) {
    x1 /= 1000;
    y1 /= 1000;
    x2 /= 1000;
    y2 /= 1000;
  }
  x1 = Math.max(0, Math.min(0.92, x1));
  y1 = Math.max(0, Math.min(0.92, y1));
  x2 = Math.max(x1 + 0.08, Math.min(1, x2));
  y2 = Math.max(y1 + 0.08, Math.min(1, y2));
  return [
    Number(x1.toFixed(4)),
    Number(y1.toFixed(4)),
    Number(x2.toFixed(4)),
    Number(y2.toFixed(4)),
  ];
}

export function normalizeFocusRegions(raw: unknown): NormalizedFocusRegion[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string" && raw.trim()
      ? [raw.trim()]
      : [];

  const parsed: NormalizedFocusRegion[] = [];
  for (const item of list) {
    if (parsed.length >= 3) break;
    if (typeof item === "string") {
      const clean = item.trim();
      const key = clean.toLowerCase().replace(/[\s-]+/g, "_");
      const preset = REGION_PRESETS[key];
      if (preset) {
        if (!parsed.some((p) => p.label === preset.label)) {
          parsed.push({
            id: `#${parsed.length + 1}`,
            label: preset.label,
            box: [...preset.box] as [number, number, number, number],
          });
        }
        continue;
      }
      const boxMatch = clean.match(
        /^\s*(?:([a-zA-Z0-9_\u4e00-\u9fa5\s/()'-]{1,28})\s*[:=]\s*)?\[?\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\]?\s*$/,
      );
      if (boxMatch) {
        const customLabel = (boxMatch[1] ?? "").trim() || `自定义特写区 ${parsed.length + 1}`;
        const box = clampNormalizedBox([
          Number(boxMatch[2]),
          Number(boxMatch[3]),
          Number(boxMatch[4]),
          Number(boxMatch[5]),
        ]);
        if (box) {
          parsed.push({
            id: `#${parsed.length + 1}`,
            label: customLabel,
            box,
          });
        }
      }
      continue;
    }
    if (Array.isArray(item) && item.length === 4) {
      const box = clampNormalizedBox(item.map((v) => Number(v)));
      if (box) {
        parsed.push({
          id: `#${parsed.length + 1}`,
          label: `自定义特写区 ${parsed.length + 1}`,
          box,
        });
      }
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const rawPreset = String(obj.preset ?? obj.region ?? obj.name ?? "").trim();
      if (rawPreset) {
        const key = rawPreset.toLowerCase().replace(/[\s-]+/g, "_");
        const preset = REGION_PRESETS[key];
        if (preset) {
          parsed.push({
            id: `#${parsed.length + 1}`,
            label: String(obj.label ?? preset.label).trim().slice(0, 32) || preset.label,
            box: [...preset.box] as [number, number, number, number],
          });
          continue;
        }
      }
      if (Array.isArray(obj.box) && obj.box.length === 4) {
        const box = clampNormalizedBox(obj.box.map((v) => Number(v)));
        if (box) {
          parsed.push({
            id: `#${parsed.length + 1}`,
            label:
              String(obj.label ?? `自定义特写区 ${parsed.length + 1}`)
                .trim()
                .slice(0, 32) || `自定义特写区 ${parsed.length + 1}`,
            box,
          });
        }
      }
    }
  }

  if (parsed.length === 0) {
    parsed.push(
      {
        id: "#1",
        label: REGION_PRESETS.head_crown!.label,
        box: [...REGION_PRESETS.head_crown!.box] as [number, number, number, number],
      },
      {
        id: "#2",
        label: REGION_PRESETS.center_detail!.label,
        box: [...REGION_PRESETS.center_detail!.box] as [number, number, number, number],
      },
    );
  }
  return parsed;
}

const QA_BOARD_PYTHON_SCRIPT = `
import json, os, sys
from PIL import Image, ImageDraw, ImageFont, ImageOps

spec = json.loads(os.environ["QA_BOARD_SPEC_JSON"])
draft_path = spec["draftPath"]
ref_path = spec.get("referencePath") or ""
out_path = spec["outPath"]
regions = spec.get("regions") or []

def load_rgb(p):
    with Image.open(p) as im:
        try:
            im = ImageOps.exif_transpose(im)
        except Exception:
            pass
        if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
            rgba = im.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (30, 34, 44))
            bg.paste(rgba, mask=rgba.split()[3])
            return bg
        return im.convert("RGB")

def load_font(size):
    candidates = [
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for fp in candidates:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()

draft = load_rgb(draft_path)
dw, dh = draft.size
ref_img = None
if ref_path and os.path.exists(ref_path):
    try:
        ref_img = load_rgb(ref_path)
    except Exception:
        ref_img = None

font_title = load_font(18)
font_badge = load_font(15)
font_small = load_font(13)

PANEL_H = 540
HEADER_H = 34
PAD = 14

def fit_height(im, target_h, max_w=640):
    w, h = im.size
    scale = target_h / max(1, h)
    nw = max(80, int(round(w * scale)))
    nh = target_h
    if nw > max_w:
        scale2 = max_w / nw
        nw = max_w
        nh = max(80, int(round(nh * scale2)))
    return im.resize((nw, nh), Image.Resampling.LANCZOS)

def stamp_lr_banners(canvas_im):
    out = canvas_im.copy()
    d = ImageDraw.Draw(out)
    w, h = out.size
    d.rectangle([4, 4, min(w - 4, 154), 28], fill=(10, 44, 66))
    d.rectangle([max(4, w - 160), 4, w - 4, 28], fill=(68, 36, 10))
    d.text((10, 7), "<- L 画面左(Viewer L)", fill=(110, 235, 255), font=font_small)
    d.text((max(8, w - 154), 7), "画面右(Viewer R) R ->", fill=(255, 210, 110), font=font_small)
    return out

COLORS = [
    (0, 230, 255),
    (255, 190, 40),
    (255, 95, 180),
]

draft_preview = stamp_lr_banners(fit_height(draft, PANEL_H, 620))
dpw, dph = draft_preview.size
dp_draw = ImageDraw.Draw(draft_preview)

zoom_tiles = []
ZOOM_W = 460
for idx, reg in enumerate(regions[:3]):
    color = COLORS[idx % len(COLORS)]
    x1, y1, x2, y2 = reg["box"]
    rx1 = max(0, min(dw - 4, int(round(x1 * dw))))
    ry1 = max(0, min(dh - 4, int(round(y1 * dh))))
    rx2 = max(rx1 + 4, min(dw, int(round(x2 * dw))))
    ry2 = max(ry1 + 4, min(dh, int(round(y2 * dh))))

    # 在草稿全景图上画出放大取样框
    px1 = int(round(x1 * dpw))
    py1 = int(round(y1 * dph))
    px2 = max(px1 + 8, int(round(x2 * dpw)))
    py2 = max(py1 + 8, int(round(y2 * dph)))
    for t in range(3):
        dp_draw.rectangle([px1 + t, py1 + t, px2 - t, py2 - t], outline=color)
    dp_draw.rectangle([px1, max(28, py1), min(dpw - 2, px1 + 36), max(28, py1) + 22], fill=color)
    dp_draw.text((px1 + 5, max(28, py1) + 2), reg["id"], fill=(12, 16, 22), font=font_badge)

    # 从全尺寸原草稿直接裁切并高倍 Lanczos 放大特写
    crop = draft.crop((rx1, ry1, rx2, ry2))
    cw, ch = crop.size
    max_tile_h = 260 if len(regions) <= 2 else 176
    scale = min(ZOOM_W / max(1, cw), max_tile_h / max(1, ch))
    zw = max(120, int(round(cw * scale)))
    zh = max(80, int(round(ch * scale)))
    zoom_im = crop.resize((zw, zh), Image.Resampling.LANCZOS)
    zoom_tiles.append((reg["id"], reg["label"], color, zoom_im, round((dw * scale) / max(1, dpw), 1)))

ref_preview = stamp_lr_banners(fit_height(ref_img, PANEL_H, 500)) if ref_img is not None else None

cols = []
if ref_preview is not None:
    cols.append(("REF 原设定/参考图", (170, 210, 255), ref_preview))
cols.append((f"DRAFT 待检草稿 ({dw}x{dh})", (140, 255, 190), draft_preview))

zoom_col_w = ZOOM_W + 8
zoom_col_h = sum(t[3].size[1] + HEADER_H + 8 for t in zoom_tiles)
board_h = max(PANEL_H + HEADER_H + PAD * 2 + 28, zoom_col_h + PAD * 2 + 28)
left_cols_w = sum(c[2].size[0] + PAD for c in cols)
board_w = PAD + left_cols_w + zoom_col_w + PAD

board = Image.new("RGB", (board_w, board_h), (20, 24, 32))
bd = ImageDraw.Draw(board)
bd.rectangle([0, 0, board_w, 28], fill=(30, 36, 48))
bd.text(
    (PAD, 5),
    "QA ZOOM-CROP BOARD | 必检: [1]解剖生长位置&画面左右(Viewer L/R)  [2]有无特征串色传染  [3]数字/文字有无拼错(如502 vs 50Z)",
    fill=(235, 240, 250),
    font=font_small,
)

cur_x = PAD
top_y = 28 + PAD // 2
for title, tcolor, pim in cols:
    bd.rectangle([cur_x, top_y, cur_x + pim.size[0], top_y + HEADER_H - 4], fill=(34, 42, 56))
    bd.text((cur_x + 8, top_y + 5), title, fill=tcolor, font=font_title)
    board.paste(pim, (cur_x, top_y + HEADER_H))
    bd.rectangle(
        [cur_x, top_y + HEADER_H, cur_x + pim.size[0], top_y + HEADER_H + pim.size[1]],
        outline=(70, 82, 104),
    )
    cur_x += pim.size[0] + PAD

zy = top_y
for zid, zlabel, zcolor, zim, mag in zoom_tiles:
    bd.rectangle([cur_x, zy, cur_x + zim.size[0], zy + HEADER_H - 4], fill=(34, 42, 56))
    bd.rectangle([cur_x, zy, cur_x + 6, zy + HEADER_H - 4], fill=zcolor)
    bd.text((cur_x + 12, zy + 6), f"ZOOM {zid} (~{max(2.0, mag):.1f}x): {zlabel}", fill=zcolor, font=font_badge)
    board.paste(zim, (cur_x, zy + HEADER_H - 2))
    for t in range(2):
        bd.rectangle(
            [cur_x + t, zy + HEADER_H - 2 + t, cur_x + zim.size[0] - t, zy + HEADER_H - 2 + zim.size[1] - t],
            outline=zcolor,
        )
    zy += HEADER_H + zim.size[1] + 10

board.save(out_path, format="JPEG", quality=90, subsampling=0)
sys.stdout.write(json.dumps({"ok": True, "width": dw, "height": dh, "hasRef": ref_preview is not None}))
`;

/**
 * 生成【原图对照 + 画面左右标尺 + 2.5x 局部高倍放大特写】单张并排质检板 (`qa_board_*.jpg`)：
 * 让视觉模型只需 1 次 `read_file` 即可同时看清原设定解剖特征、画面真实左右与局部文字/瞳纹特写，彻底打破缩略全图的确认偏误幻觉。
 */
export async function buildDraftInspectionBoard(
  opts: BuildDraftInspectionBoardOptions,
): Promise<DraftInspectionBoardResult> {
  const regionsUsed = normalizeFocusRegions(opts.focusRegions);
  if (!opts.draftPath || !fs.existsSync(opts.draftPath)) {
    return {
      ok: false,
      regionsUsed,
      error: "待检草稿图片文件不存在",
    };
  }

  fs.mkdirSync(opts.outputDir, { recursive: true });
  const fileName = `qa_board_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.jpg`;
  const outPath = path.join(opts.outputDir, fileName);
  const pythonBin = String(opts.pythonBin ?? "").trim() || process.env.QQ_CORTEX_PYTHON_BIN || "python";

  try {
    const { stdout } = await execFileAsync(pythonBin, ["-I", "-c", QA_BOARD_PYTHON_SCRIPT], {
      timeout: opts.timeoutMs ?? 12_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        PYTHONIOENCODING: "utf-8",
        QA_BOARD_SPEC_JSON: JSON.stringify({
          draftPath: opts.draftPath,
          referencePath:
            opts.referencePath && fs.existsSync(opts.referencePath) ? opts.referencePath : "",
          outPath,
          regions: regionsUsed,
        }),
      },
    });

    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 64) {
      return {
        ok: false,
        regionsUsed,
        error: "质检拼图未成功写出文件",
      };
    }

    let parsed: { width?: number; height?: number; hasRef?: boolean } = {};
    try {
      parsed = JSON.parse(String(stdout ?? "").trim()) as {
        width?: number;
        height?: number;
        hasRef?: boolean;
      };
    } catch {
      /* ignore stdout parse notice */
    }

    return {
      ok: true,
      boardPath: outPath,
      regionsUsed,
      draftWidth: parsed.width,
      draftHeight: parsed.height,
      hasReference: Boolean(parsed.hasRef),
    };
  } catch (err) {
    return {
      ok: false,
      regionsUsed,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
