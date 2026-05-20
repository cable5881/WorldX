/**
 * 地图生成 Web 服务器
 * 独立入口，不影响原有 CLI pipeline。
 * 启动后访问 http://localhost:3456 即可使用。
 */
import dotenv from "dotenv";
import { createServer } from "http";
import { writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, statSync } from "fs";
import { join, dirname, extname } from "path";
import { fileURLToPath } from "url";

// 必须先加载 .env，再动态 import pipeline 模块
// 因为 gemini-flash-img.mjs 等模块在加载时就读取 process.env 顶层常量
const __dirname = dirname(fileURLToPath(import.meta.url));
const WORLD_SEED_ROOT = join(__dirname, "../../..");
dotenv.config({ path: join(WORLD_SEED_ROOT, ".env") });

// 动态 import 确保 env 已加载后再读取顶层常量
const { generateMap } = await import("./steps/step1-generate-map.mjs");
const { compressMap } = await import("./steps/step2-compress.mjs");
const { resolveDesignedRegions, scaleRegions } = await import("./steps/step3-resolve-designed-regions.mjs");
const { locateElements, scaleElements } = await import("./steps/step3.2-locate-elements.mjs");
const { generateWalkableMap } = await import("./steps/step4-walkable-areas.mjs");
const { computeGrid } = await import("./steps/step5-compute-grid.mjs");
const { buildOutput } = await import("./steps/step6-build-output.mjs");
const { getImageSize } = await import("./utils/image-utils.mjs");
const { initLogger, log } = await import("./utils/logger.mjs");
const { getMapImageSizeLabel } = await import("./utils/generation-config.mjs");
const { normalizeWorldDesign } = await import("../../../orchestrator/src/world-design-utils.mjs");

const OUTPUT_DIR = process.env.MAP_OUTPUT_DIR || join(WORLD_SEED_ROOT, "output/maps");
const MAP_IMAGE_SIZE = getMapImageSizeLabel();
const PORT = parseInt(process.env.MAP_WEB_PORT || "3456", 10);

// 启动时打印配置，方便排查
console.log("[Config] IMAGE_GEN_PROVIDER:", process.env.IMAGE_GEN_PROVIDER || "(empty)");
console.log("[Config] IMAGE_GEN_BASE_URL:", process.env.IMAGE_GEN_BASE_URL || "(empty)");
console.log("[Config] IMAGE_GEN_MODEL   :", process.env.IMAGE_GEN_MODEL || "(empty)");
console.log("[Config] IMAGE_GEN_API_KEY :", process.env.IMAGE_GEN_API_KEY ? `***${process.env.IMAGE_GEN_API_KEY.slice(-6)}` : "EMPTY ← 问题所在!");

// ─── HTML 页面 ──────────────────────────────────────────────────────────────
const HTML_PATH = join(__dirname, "web-ui.html");

// ─── 工具函数 ────────────────────────────────────────────────────────────────
function sendSSE(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// ─── 地图生成 pipeline（带进度推送） ─────────────────────────────────────────
async function runPipeline(userPrompt, res) {
  const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runDir = join(OUTPUT_DIR, runId);
  mkdirSync(runDir, { recursive: true });
  const logDir = process.env.MAP_LOG_DIR || runDir;
  mkdirSync(logDir, { recursive: true });

  initLogger(logDir, process.env.MAP_LOG_FILE_NAME || "map-pipeline.log");
  log("Pipeline", "start", `userPrompt: ${userPrompt}\nrunId: ${runId}\nmapImageSize: ${MAP_IMAGE_SIZE}`);

  const metadata = { runId, userPrompt, startedAt: new Date().toISOString(), steps: {} };
  const warnings = [];

  const save = (filename, data) => {
    const p = join(runDir, filename);
    if (Buffer.isBuffer(data)) writeFileSync(p, data);
    else writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data, null, 2));
    return p;
  };

  const worldDesign = normalizeWorldDesign({
    mapDescription: userPrompt,
    regions: [],
    worldActions: [],
    mapPlan: {},
  });

  try {
    // Step 1
    sendSSE(res, "progress", { step: 1, message: `正在生成 ${MAP_IMAGE_SIZE} 地图...` });
    const step1 = await generateMap(userPrompt, worldDesign, save, {});
    const originalMap = step1.buffer;
    save("01-original-map.png", originalMap);
    const origSize = await getImageSize(originalMap);
    metadata.steps.step1 = {
      imageSize: MAP_IMAGE_SIZE, width: origSize.width, height: origSize.height,
      bytes: originalMap.length, reviewPassed: step1.reviewPassed, attempts: step1.attempts,
    };
    sendSSE(res, "progress", { step: 1, message: "地图生成完成", done: true });
    // 发送预览信号（用路径，不发 base64 避免大包拆包问题）
    sendSSE(res, "preview", { runId, imageUrl: `/output/${runId}/01-original-map.png` });

    // Step 2
    sendSSE(res, "progress", { step: 2, message: "正在压缩地图..." });
    const { compressedMap, width: compressedWidth, height: compressedHeight, originalBytes, compressedBytes, strategy } = await compressMap(originalMap);
    save("02-compressed-map.png", compressedMap);
    metadata.steps.step2 = { width: compressedWidth, height: compressedHeight, originalBytes, compressedBytes, strategy };
    sendSSE(res, "progress", { step: 2, message: "压缩完成", done: true });

    // Step 3 + 3.2 + 4 并行
    sendSSE(res, "progress", { step: 3, message: "正在识别区域、元素和可行走区域（并行）..." });
    const [regionResult, elementResult, step4] = await Promise.all([
      resolveDesignedRegions(compressedMap, worldDesign, userPrompt, save),
      locateElements(compressedMap, worldDesign, userPrompt, save),
      generateWalkableMap(compressedMap, userPrompt, worldDesign, save),
    ]);

    save("03-designed-regions.json", regionResult.preparedRegions);
    save("03-regions.json", regionResult.regions);
    save("03-regions-annotated.png", regionResult.annotatedImage);
    save("03-elements.json", elementResult.elements);
    if (elementResult.annotatedImage && elementResult.elements.length > 0) {
      save("03.2-elements-annotated.png", elementResult.annotatedImage);
    }
    const walkableMap = step4.buffer;
    save("04-walkable-marked.png", walkableMap);
    metadata.steps.step3 = { regionCount: regionResult.regions.length, reviewPassed: regionResult.reviewPassed };
    metadata.steps.step3_2 = { elementCount: elementResult.elements.length, reviewPassed: elementResult.reviewPassed };
    metadata.steps.step4 = { bytes: walkableMap.length, reviewPassed: step4.reviewPassed };
    sendSSE(res, "progress", { step: 3, message: `区域(${regionResult.regions.length}) 元素(${elementResult.elements.length}) 可行走区域 完成`, done: true });

    // Step 5
    sendSSE(res, "progress", { step: 5, message: "正在计算网格..." });
    const { grid, gridWidth, gridHeight, tileSize } = await computeGrid(compressedMap, walkableMap, origSize.width);
    save("05-walkable-grid.json", { gridWidth, gridHeight, grid });
    metadata.steps.step5 = { gridWidth, gridHeight, tileSize };
    sendSSE(res, "progress", { step: 5, message: `网格 ${gridWidth}x${gridHeight} 完成`, done: true });

    // Step 6
    sendSSE(res, "progress", { step: 6, message: "正在构建最终输出..." });

    const fromCompressedToWorld = (coord) => Math.round(coord * (origSize.width / compressedWidth));
    const toWorldCoords = (obj) => ({
      ...obj,
      topLeft: { x: fromCompressedToWorld(obj.topLeft.x), y: fromCompressedToWorld(obj.topLeft.y) },
      bottomRight: { x: fromCompressedToWorld(obj.bottomRight.x), y: fromCompressedToWorld(obj.bottomRight.y) },
    });

    const worldRegions = regionResult.regions.filter((r) => r.topLeft && r.bottomRight).map(toWorldCoords);
    const worldElements = elementResult.elements.filter((e) => e.topLeft && e.bottomRight).map(toWorldCoords);

    const scaledRegions = scaleRegions(regionResult.regions, origSize.width, compressedWidth);
    const scaledElements = scaleElements(elementResult.elements, origSize.width, compressedWidth);

    const sharp = (await import("sharp")).default;
    const bgWidth = gridWidth * tileSize;
    const bgHeight = gridHeight * tileSize;
    const bgBuffer = await sharp(originalMap).resize(bgWidth, bgHeight, { fit: "fill" }).png().toBuffer();
    save("06-background.png", bgBuffer);

    const tmj = buildOutput({ grid, gridWidth, gridHeight, tileSize, regions: worldRegions, elements: worldElements, backgroundImage: "06-background.png" });
    save("06-final.tmj", tmj);
    save("06-regions-scaled.json", scaledRegions);
    save("06-elements-scaled.json", scaledElements);

    metadata.warnings = warnings;
    metadata.completedAt = new Date().toISOString();
    save("metadata.json", metadata);

    sendSSE(res, "progress", { step: 6, message: "输出构建完成", done: true });

    // 发送最终结果（只发元数据和路径，不发 base64 大包）
    sendSSE(res, "complete", {
      runId,
      grid: { width: gridWidth, height: gridHeight, tileSize },
      regions: scaledRegions.length,
      elements: scaledElements.length,
      mapImageUrl: `/output/${runId}/01-original-map.png`,
      walkableUrl: `/output/${runId}/04-walkable-marked.png`,
      backgroundUrl: `/output/${runId}/06-background.png`,
    });

  } catch (err) {
    console.error("Pipeline error:", err);
    sendSSE(res, "error", { message: err.message });
    metadata.error = err.message;
    metadata.warnings = warnings;
    save("metadata.json", metadata);
  }
}

// ─── HTTP 服务器 ─────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // 首页
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readFileSync(HTML_PATH, "utf-8"));
    return;
  }

  // 生成地图 API (SSE)
  if (req.method === "POST" && req.url === "/api/generate") {
    let body;
    try {
      body = await parseBody(req);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    const prompt = body.prompt?.trim();
    if (!prompt) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "prompt is required" }));
      return;
    }

    // SSE 响应
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });

    console.log(`\n[Web] 开始生成地图: "${prompt}"`);
    await runPipeline(prompt, res);
    res.end();
    return;
  }

  // 历史记录 API
  if (req.method === "GET" && req.url === "/api/runs") {
    const runsFile = join(OUTPUT_DIR, "runs.json");
    let runs = [];
    if (existsSync(runsFile)) {
      try { runs = JSON.parse(readFileSync(runsFile, "utf-8")); } catch {}
    }
    // 附上每个 run 的 metadata
    const result = runs.reverse().slice(0, 20).map((runId) => {
      const metaPath = join(OUTPUT_DIR, runId, "metadata.json");
      let meta = { runId };
      if (existsSync(metaPath)) {
        try { meta = { ...JSON.parse(readFileSync(metaPath, "utf-8")), runId }; } catch {}
      }
      return meta;
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  // 静态输出文件服务：/output/{runId}/{filename}
  if (req.method === "GET" && req.url.startsWith("/output/")) {
    const rel = decodeURIComponent(req.url.slice("/output/".length));
    // 安全检查：防止路径穿越
    const fullPath = join(OUTPUT_DIR, rel);
    if (!fullPath.startsWith(OUTPUT_DIR)) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    serveStaticFile(fullPath, res);
    return;
  }

  // 404
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

// ─── 静态文件服务：/output/* → output/maps/* ────────────────────────────────
function serveStaticFile(filePath, res) {
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".json": "application/json", ".tmj": "application/json", ".html": "text/html",
  };
  const mime = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  res.end(readFileSync(filePath));
}

server.listen(PORT, () => {
  console.log(`\n🗺️  地图生成 Web 服务已启动`);
  console.log(`   访问: http://localhost:${PORT}`);
  console.log(`   使用 MAP_WEB_PORT 环境变量可自定义端口\n`);
});
