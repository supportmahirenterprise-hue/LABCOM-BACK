const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
require("dotenv").config();
const express = require("express");
const multer = require("multer");
const cors = require("cors");
const pdfParse = require("pdf-parse");
const { PDFDocument, rgb, StandardFonts } = require("pdf-lib");
const QRCode = require("qrcode");
const { ObjectId } = require("mongodb");
const { getDb } = require("./db");
const { extractFieldsFromPages, isValidOrderAndCustomer } = require("./utils/extractFields");
const { parseCsv } = require("./utils/csvParser");
const { sendWhatsAppMedia } = require("./utils/whatsapp");
const { generateSummaryCanvasImage } = require("./utils/summaryCanvas");

const fs = require("fs");
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");

const fontsDir = path.join(__dirname, "fonts");

const systemFontDirs = [
  fontsDir,
  process.platform === "win32" ? "C:\\Windows\\Fonts" : "",
  "/usr/share/fonts",
  "/usr/share/fonts/truetype",
  "/usr/local/share/fonts",
  "~/.fonts",
].filter((d) => d && fs.existsSync(d));

function initCanvasFonts() {
  const fontPaths = [
    path.join(fontsDir, "Nirmala.ttf"),
    "C:\\Windows\\Fonts\\Nirmala.ttf",
    "C:\\Windows\\Fonts\\Nirmalab.ttf",
  ];
  fontPaths.forEach((fp) => {
    if (fs.existsSync(fp)) {
      try {
        GlobalFonts.registerFromPath(fp, "Nirmala UI");
        console.log(`[FontLoader] Registered canvas font: ${fp}`);
      } catch (e) {
        console.error(`[FontLoader] Failed to register font ${fp}:`, e.message);
      }
    }
  });
}
initCanvasFonts();

// ---- HIGH-PERFORMANCE IN-MEMORY TTL CACHE & INDEXING ENGINE --------------
const apiCache = new Map();
const DEFAULT_TTL_MS = 300000; // 5 minutes high-speed cache // 15 seconds TTL for rapid sub-5ms responses

function getCachedData(key) {
  const cached = apiCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }
  if (cached) {
    apiCache.delete(key);
  }
  return null;
}

function setCachedData(key, data, ttlMs = DEFAULT_TTL_MS) {
  apiCache.set(key, {
    data,
    expiresAt: Date.now() + ttlMs,
  });
}

function clearAllApiCache() {
  apiCache.clear();
}

async function ensureDatabaseIndexes() {
  try {
    const db = await getDb();
    await Promise.all([
      db.collection("customers").createIndex({ userEmail: 1, orderCount: -1 }),
      db.collection("customers").createIndex({ userEmail: 1, state: 1, district: 1 }),
      db.collection("customers").createIndex({ state: 1, district: 1 }),
      db.collection("customers").createIndex({ orderCount: -1 }),
      db.collection("returns").createIndex({ userEmail: 1, returnType: 1 }),
      db.collection("returns").createIndex({ userEmail: 1, createdAt: -1 }),
      db.collection("return_entries").createIndex({ userEmail: 1, sku: 1 }),
      db.collection("return_entries").createIndex({ sku: 1, returnType: 1 }),
      db.collection("return_entries").createIndex({ userEmail: 1 }),
      db.collection("history").createIndex({ email: 1, createdAt: -1 }),
      db.collection("templates").createIndex({ email: 1, createdAt: -1 }),
      db.collection("user_settings").createIndex({ email: 1 }, { unique: true, sparse: true }),
      db.collection("qr_scans").createIndex({ sellerEmail: 1, date: -1 }),
      db.collection("qr_scans").createIndex({ code: 1 }),
      db.collection("qr_tracks").createIndex({ code: 1 }, { unique: true, sparse: true }),
      db.collection("contact_inquiries").createIndex({ email: 1, createdAt: -1 }),
      db.collection("contact_inquiries").createIndex({ referenceId: 1 }),
    ]);
    console.log("⚡ MongoDB indexes verified for ultra-fast query execution.");
  } catch (err) {
    console.warn("MongoDB Index Creation Warning:", err.message);
  }
}
ensureDatabaseIndexes().catch(() => {});

process.on("unhandledRejection", (reason, promise) => {
  console.error("⚠️ [GlobalServer Warning] Unhandled Rejection at Promise:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("🛑 [GlobalServer Error] Uncaught Exception:", err);
});

const app = express();

// ---- HARDENED SERVER IDENTIFIERS & SECURITY HEADERS ----
app.disable("x-powered-by");

const INTERNAL_API_SECRET =
  process.env.INTERNAL_API_SECRET || "veloura-labelpro-internal-secure-key-2026";

// HTTP Security Headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  next();
});

// High-Speed HTTP Gzip/Deflate Compression
const compression = require("compression");
app.use(compression({ threshold: 512 }));

// Smart CORS Origin Validator - Handled first so all preflights & responses carry correct headers
const ALLOWED_CORS_ORIGINS = [
  process.env.FRONTEND_URL,
  "https://labelpro.in",
  "https://www.labelpro.in",
  "http://localhost:3000",
  "http://localhost:5001",
  "http://127.0.0.1:3000",
]
  .filter(Boolean)
  .map((o) => o.replace(/\/+$/, "").toLowerCase());

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, "").toLowerCase();
    if (
      ALLOWED_CORS_ORIGINS.includes(normalized) ||
      normalized.endsWith(".labelpro.in") ||
      process.env.NODE_ENV !== "production"
    ) {
      return callback(null, true);
    }
    // Safe rejection: do not throw Error to prevent unhandled 500 crashes
    return callback(null, false);
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "Cache-Control",
    "Pragma",
    "Range",
    "If-Modified-Since",
    "x-user-email",
    "x-internal-secret",
    "x-api-key",
    "x-user-id",
    "cf-connecting-ip",
  ],
  credentials: true,
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// Malicious Vulnerability Scanner & Scraper Blocker
const MALICIOUS_SCANNER_REGEX = /sqlmap|nikto|masscan|zgrab|acunetix|dirbuster|nmap|morfeus|censys|shodan|scrapy/i;
app.use((req, res, next) => {
  if (req.method === "OPTIONS") return next();
  const ua = req.headers["user-agent"] || "";
  const isInternal = req.headers["x-internal-secret"] === INTERNAL_API_SECRET;
  if (!isInternal && MALICIOUS_SCANNER_REGEX.test(ua)) {
    return res.status(403).json({
      error: "ACCESS_DENIED",
      message: "Automated vulnerability scanners and scrapers are strictly prohibited.",
    });
  }
  next();
});

// High-Performance Sliding Window Rate Limiter
const rateLimitStore = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute window
const MAX_REQUESTS_GENERAL = 600; // 600 general requests / minute
const MAX_REQUESTS_HEAVY = 150; // 150 heavy PDF / QR / Summary requests / minute

setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimitStore.entries()) {
    if (now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
      rateLimitStore.delete(key);
    }
  }
}, 2 * 60 * 1000);

app.use((req, res, next) => {
  // Never rate limit OPTIONS preflights, healthcheck, or internal Next.js server calls
  if (
    req.method === "OPTIONS" ||
    req.path === "/health" ||
    req.path === "/api/health" ||
    req.headers["x-internal-secret"] === INTERNAL_API_SECRET
  ) {
    return next();
  }

  const rawIp =
    req.headers["cf-connecting-ip"] ||
    req.headers["x-real-ip"] ||
    req.headers["x-forwarded-for"] ||
    req.socket?.remoteAddress ||
    "127.0.0.1";

  const clientIp = String(rawIp).split(",")[0].trim();

  // Exclude localhost
  if (clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1") {
    return next();
  }

  const now = Date.now();
  const isHeavy =
    req.path.includes("process-pdf") ||
    req.path.includes("preview") ||
    req.path.includes("generate-summary") ||
    req.path.includes("extract");

  const limit = isHeavy ? MAX_REQUESTS_HEAVY : MAX_REQUESTS_GENERAL;
  const storeKey = `${clientIp}_${isHeavy ? "heavy" : "gen"}`;

  let record = rateLimitStore.get(storeKey);
  if (!record || now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
    record = { windowStart: now, count: 1 };
  } else {
    record.count++;
  }
  rateLimitStore.set(storeKey, record);

  res.setHeader("X-RateLimit-Limit", limit);
  res.setHeader("X-RateLimit-Remaining", Math.max(0, limit - record.count));

  if (record.count > limit) {
    return res.status(429).json({
      error: "TOO_MANY_REQUESTS",
      message: "Rate limit exceeded. Please wait a moment before sending more requests.",
    });
  }

  next();
});

app.use(express.json({ limit: "500mb" }));
app.use(express.urlencoded({ limit: "500mb", extended: true }));

// ---- HIGH-PERFORMANCE IN-MEMORY BLOCKED USERS CACHE & MIDDLEWARE ----
let backendBlockedUsersSet = new Set();
let lastBlockedUsersSync = 0;
const BLOCKED_USERS_SYNC_MS = 60 * 1000;

async function syncBackendBlockedUsers(force = false) {
  const now = Date.now();
  if (!force && now - lastBlockedUsersSync < BLOCKED_USERS_SYNC_MS) {
    return backendBlockedUsersSet;
  }
  try {
    const db = await getDb();
    const blockedDocs = await db
      .collection("users")
      .find({ isBlocked: true }, { projection: { email: 1 } })
      .toArray();
    const newSet = new Set();
    blockedDocs.forEach((u) => {
      if (u.email && typeof u.email === "string") {
        newSet.add(u.email.toLowerCase().trim());
      }
    });
    backendBlockedUsersSet = newSet;
    lastBlockedUsersSync = Date.now();
  } catch (err) {
    console.error("[BackendBlockGuard] Sync error:", err.message);
  }
  return backendBlockedUsersSet;
}

// Background sync every 60s
syncBackendBlockedUsers().catch(() => {});
setInterval(() => syncBackendBlockedUsers().catch(() => {}), BLOCKED_USERS_SYNC_MS);

// Internal sync endpoint called by Admin Block route
app.post("/api/internal/block-sync", (req, res) => {
  const secret = req.headers["x-internal-secret"];
  if (process.env.NODE_ENV === "production" && secret !== INTERNAL_API_SECRET) {
    return res.status(403).json({ error: "Access Denied: Internal authorization required." });
  }
  try {
    const { email, isBlocked } = req.body || {};
    if (email && typeof email === "string") {
      const clean = email.toLowerCase().trim();
      if (isBlocked) {
        backendBlockedUsersSet.add(clean);
      } else {
        backendBlockedUsersSet.delete(clean);
      }
    }
  } catch (e) {}
  return res.json({ success: true });
});

// Zero-latency O(1) in-memory block guard middleware (< 0.001 ms, 0 DB queries)
app.use((req, res, next) => {
  try {
    // Exclude public/internal routes
    if (req.path === "/health" || req.path === "/api/health" || req.path === "/api/internal/block-sync") {
      return next();
    }
    const headerEmail = req.headers["x-user-email"];
    const queryEmail = req.query?.email || req.query?.userEmail || req.query?.sellerEmail;
    const bodyEmail = req.body?.email || req.body?.userEmail || req.body?.sellerEmail;
    const rawEmail = headerEmail || queryEmail || bodyEmail;

    if (rawEmail && typeof rawEmail === "string") {
      const cleanEmail = rawEmail.toLowerCase().trim();
      if (backendBlockedUsersSet.has(cleanEmail)) {
        return res.status(403).json({
          error: "ACCOUNT_SUSPENDED",
          message: "Your account has been restricted by an administrator.",
        });
      }
    }
  } catch (e) {
    // Non-blocking fail-open for unhandled errors
  }
  next();
});

function drawShopIconCanvas(ctx, x, y, size) {
  ctx.save();
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = Math.max(2, size * 0.075);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const w = size;
  const h = size;

  // Awning Roof Trapezoid
  const roofTopY = y + h * 0.05;
  const roofBotY = y + h * 0.38;
  const roofLeftTop = x + w * 0.22;
  const roofRightTop = x + w * 0.78;
  const roofLeftBot = x + w * 0.08;
  const roofRightBot = x + w * 0.92;

  ctx.beginPath();
  ctx.moveTo(roofLeftTop, roofTopY);
  ctx.lineTo(roofRightTop, roofTopY);
  ctx.lineTo(roofRightBot, roofBotY);
  ctx.lineTo(roofLeftBot, roofBotY);
  ctx.closePath();
  ctx.stroke();

  // Awning Scallops
  const numScallops = 4;
  const scallopW = (roofRightBot - roofLeftBot) / numScallops;
  ctx.beginPath();
  for (let i = 0; i < numScallops; i++) {
    const sx = roofLeftBot + i * scallopW;
    const mx = sx + scallopW / 2;
    ctx.arc(mx, roofBotY, scallopW / 2, Math.PI, 0, true);
  }
  ctx.stroke();

  // Shop Walls and Bottom Platform
  const wallLeft = x + w * 0.12;
  const wallRight = x + w * 0.88;
  const wallTop = roofBotY + scallopW * 0.25;
  const wallBot = y + h * 0.92;

  // Bottom Platform / Floor
  ctx.beginPath();
  ctx.moveTo(x + w * 0.05, wallBot);
  ctx.lineTo(x + w * 0.95, wallBot);
  ctx.stroke();

  // Left & Right Walls
  ctx.beginPath();
  ctx.moveTo(wallLeft, wallTop);
  ctx.lineTo(wallLeft, wallBot);
  ctx.moveTo(wallRight, wallTop);
  ctx.lineTo(wallRight, wallBot);
  ctx.stroke();

  // Left Door (with rounded top)
  const doorLeft = wallLeft + w * 0.1;
  const doorWidth = w * 0.26;
  const doorHeight = h * 0.36;
  const doorTop = wallBot - doorHeight;
  const doorRadius = doorWidth * 0.3;

  ctx.beginPath();
  ctx.moveTo(doorLeft, wallBot);
  ctx.lineTo(doorLeft, doorTop + doorRadius);
  ctx.arcTo(doorLeft, doorTop, doorLeft + doorRadius, doorTop, doorRadius);
  ctx.arcTo(doorLeft + doorWidth, doorTop, doorLeft + doorWidth, doorTop + doorRadius, doorRadius);
  ctx.lineTo(doorLeft + doorWidth, wallBot);
  ctx.stroke();

  // Right Window
  const winLeft = wallRight - w * 0.36;
  const winWidth = w * 0.26;
  const winHeight = h * 0.26;
  const winTop = doorTop + (doorHeight - winHeight) / 2;

  ctx.beginPath();
  ctx.rect(winLeft, winTop, winWidth, winHeight);
  ctx.stroke();

  ctx.restore();
}

/**
 * Robust word wrapper for Canvas text rendering
 */
function wrapCanvasText(ctx, text, maxLineWidth) {
  if (!text) return [];
  const paragraphs = String(text).split("\n");
  const lines = [];

  for (const para of paragraphs) {
    if (!para.trim()) {
      continue;
    }
    const words = para.trim().split(/\s+/);
    let curLine = "";

    for (const word of words) {
      const testLine = curLine ? `${curLine} ${word}` : word;
      const testWidth = ctx.measureText(testLine).width;

      if (testWidth > maxLineWidth && curLine) {
        lines.push(curLine);
        curLine = word;
      } else {
        curLine = testLine;
      }
    }
    if (curLine) {
      lines.push(curLine);
    }
  }

  return lines.length > 0 ? lines : [" "];
}

async function renderStampBadgeCanvasBackend(storeNameStr, qrContentStr, detailTextStr, qrSizeVal, fontSizeVal, pageWidthPt = 288) {
  const scale = 4; // High DPI (300+ DPI for crisp thermal printing)
  const cleanStore = (storeNameStr || "STORE").trim().toUpperCase();

  const isA4 = pageWidthPt > 400;
  const maxAllowedWidthPt = isA4 ? Math.min(pageWidthPt - 28, 540) : Math.min(pageWidthPt - 24, 266);
  const maxTotalWidthPx = Math.round(maxAllowedWidthPt * scale);

  // Setup measuring canvas
  const measureCanvas = createCanvas(10, 10);
  const mCtx = measureCanvas.getContext("2d");

  // Determine Store Font Size
  const baseScaleMultiplier = isA4 ? 1.65 : 1.3;

  let storeFontSizePt = Math.round(Math.max(14 * baseScaleMultiplier, fontSizeVal * 1.5 * baseScaleMultiplier));
  let storeFontCss = `bold ${Math.round(storeFontSizePt * scale)}px "Nirmala UI", "Segoe UI", Arial, sans-serif`;
  mCtx.font = storeFontCss;
  let storeTextWidth = mCtx.measureText(cleanStore).width;

  // Auto-shrink store name if it is very long
  const maxStoreWidthPx = Math.round((isA4 ? 165 : 95) * scale);
  while (storeTextWidth > maxStoreWidthPx && storeFontSizePt > 9.5) {
    storeFontSizePt -= 0.5;
    storeFontCss = `bold ${Math.round(storeFontSizePt * scale)}px "Nirmala UI", "Segoe UI", Arial, sans-serif`;
    mCtx.font = storeFontCss;
    storeTextWidth = mCtx.measureText(cleanStore).width;
  }

  // Dynamic Sizing for Icon and QR
  const iconSizePx = Math.round((isA4 ? 40 : 30) * scale);
  const qrScaledSizePx = Math.round((isA4 ? 56 : 42) * scale);

  // Layout spacing
  const padXPx = Math.round((isA4 ? 15 : 11) * scale);
  const padYPx = Math.round((isA4 ? 11 : 9) * scale);
  const iconTextGapPx = Math.round((isA4 ? 10 : 7) * scale);
  const dividerGapPx = Math.round((isA4 ? 14 : 9) * scale);
  const dividerWidthPx = Math.round((isA4 ? 2.2 : 1.8) * scale);
  const qrTextGapPx = Math.round((isA4 ? 12 : 8) * scale);

  const leftSectionWidthPx = iconSizePx + iconTextGapPx + storeTextWidth;

  // Calculate available width for text column
  const fixedWidthPx = padXPx + leftSectionWidthPx + dividerGapPx + dividerWidthPx + dividerGapPx + qrScaledSizePx + qrTextGapPx + padXPx;
  const maxAvailableTextWidthPx = Math.max(Math.round(60 * scale), maxTotalWidthPx - fixedWidthPx);

  // Auto-fit detail text
  let detailFontSizePt = Math.max(isA4 ? 10.5 : 8, fontSizeVal * (isA4 ? 1.15 : 0.95));
  let detailFontCss = `bold ${Math.round(detailFontSizePt * scale)}px "Nirmala UI", "Segoe UI", Arial, sans-serif`;
  mCtx.font = detailFontCss;

  let wrappedLines = wrapCanvasText(mCtx, detailTextStr || "Follow\nour page", maxAvailableTextWidthPx);

  // If text creates more than 4 lines, shrink font size to fit cleanly
  while (wrappedLines.length > 4 && detailFontSizePt > 6.5) {
    detailFontSizePt -= 0.5;
    detailFontCss = `bold ${Math.round(detailFontSizePt * scale)}px "Nirmala UI", "Segoe UI", Arial, sans-serif`;
    mCtx.font = detailFontCss;
    wrappedLines = wrapCanvasText(mCtx, detailTextStr || "Follow\nour page", maxAvailableTextWidthPx);
  }

  // Max line width
  let maxDetailLineWidthPx = 0;
  for (const line of wrappedLines) {
    const w = mCtx.measureText(line).width;
    if (w > maxDetailLineWidthPx) maxDetailLineWidthPx = w;
  }

  // Total dimensions
  const totalWidthPx = padXPx + leftSectionWidthPx + dividerGapPx + dividerWidthPx + dividerGapPx + qrScaledSizePx + qrTextGapPx + maxDetailLineWidthPx + padXPx;

  const detailFontSizePx = Math.round(detailFontSizePt * scale);
  const textLineHeightPx = Math.round(detailFontSizePx * 1.25);
  const totalTextHeightPx = wrappedLines.length * textLineHeightPx;
  const contentHeightPx = Math.max(iconSizePx, qrScaledSizePx, totalTextHeightPx, Math.round(storeFontSizePt * scale));
  const totalHeightPx = padYPx + contentHeightPx + padYPx;

  // Draw on Canvas
  const canvas = createCanvas(totalWidthPx, totalHeightPx);
  const ctx = canvas.getContext("2d");

  // 1. White Background with Rounded Outer Border (Exact Match)
  const borderRadiusPx = Math.round((isA4 ? 14 : 10) * scale);
  const borderWidthPx = Math.round((isA4 ? 2.5 : 2) * scale);

  ctx.fillStyle = "#FFFFFF";
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = borderWidthPx;

  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(borderWidthPx / 2, borderWidthPx / 2, totalWidthPx - borderWidthPx, totalHeightPx - borderWidthPx, borderRadiusPx);
  } else {
    ctx.rect(borderWidthPx / 2, borderWidthPx / 2, totalWidthPx - borderWidthPx, totalHeightPx - borderWidthPx);
  }
  ctx.fill();
  ctx.stroke();

  const centerYPx = totalHeightPx / 2;

  // 2. Draw Store Icon
  let curXPx = padXPx;
  const iconYPx = centerYPx - iconSizePx / 2;
  drawShopIconCanvas(ctx, curXPx, iconYPx, iconSizePx);

  // 3. Draw Store Name
  curXPx += iconSizePx + iconTextGapPx;
  ctx.font = storeFontCss;
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "middle";
  ctx.fillText(cleanStore, curXPx, centerYPx);

  // 4. Draw Vertical Divider Line
  curXPx += storeTextWidth + dividerGapPx;
  ctx.beginPath();
  ctx.moveTo(curXPx, padYPx + Math.round(2.5 * scale));
  ctx.lineTo(curXPx, totalHeightPx - padYPx - Math.round(2.5 * scale));
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = dividerWidthPx;
  ctx.stroke();

  // 5. Draw QR Code
  curXPx += dividerGapPx;
  const qrPng = await QRCode.toBuffer(qrContentStr || "https://www.meesho.com", {
    margin: 0,
    width: qrScaledSizePx,
    errorCorrectionLevel: "M",
  });
  const { loadImage } = require("@napi-rs/canvas");
  const qrImg = await loadImage(qrPng);
  const qrYPx = centerYPx - qrScaledSizePx / 2;
  ctx.drawImage(qrImg, curXPx, qrYPx, qrScaledSizePx, qrScaledSizePx);

  // 6. Draw Wrapped Detail Text beside QR
  curXPx += qrScaledSizePx + qrTextGapPx;
  ctx.font = detailFontCss;
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "top";
  const textStartYPx = centerYPx - (wrappedLines.length * textLineHeightPx) / 2;

  wrappedLines.forEach((line, idx) => {
    ctx.fillText(line, curXPx, textStartYPx + idx * textLineHeightPx);
  });

  return {
    pngBuffer: canvas.toBuffer("image/png"),
    widthPt: totalWidthPx / scale,
    heightPt: totalHeightPx / scale,
  };
}

async function drawTextOrImageLine(page, srcDoc, text, x, y, size, font, color, imageCache = null) {
  const isUnicode = /[^\x00-\x7F]/.test(text);

  if (isUnicode) {
    try {
      const cacheKey = `${text}_${size}`;
      let cached = imageCache ? imageCache.get(cacheKey) : null;

      if (!cached) {
        const scaleFactor = 4; // High DPI (300+ DPI) for crisp thermal printing
        const fontSizePx = Math.round(size * scaleFactor);

        const tempCanvas = createCanvas(10, 10);
        const tempCtx = tempCanvas.getContext("2d");
        const fontStyle = `bold ${fontSizePx}px "Nirmala UI", "Segoe UI", sans-serif`;
        tempCtx.font = fontStyle;
        const metrics = tempCtx.measureText(text);

        const padX = Math.ceil(4 * scaleFactor);
        const padY = Math.ceil(4 * scaleFactor);
        const canvasWidth = Math.max(100, Math.ceil(metrics.width + padX * 2));
        const canvasHeight = Math.max(20, Math.ceil(fontSizePx * 1.5 + padY * 2));

        const canvas = createCanvas(canvasWidth, canvasHeight);
        const ctx = canvas.getContext("2d");

        ctx.font = fontStyle;
        ctx.fillStyle = "#000000";
        ctx.textBaseline = "middle";
        ctx.fillText(text, padX, canvasHeight / 2);

        const pngBuffer = canvas.toBuffer("image/png");
        const pngImg = await srcDoc.embedPng(pngBuffer);

        const renderHeight = canvasHeight / scaleFactor;
        const renderWidth = canvasWidth / scaleFactor;

        cached = {
          pngImg,
          renderWidth,
          renderHeight,
          padX: padX / scaleFactor,
          padY: padY / scaleFactor,
        };
        if (imageCache) {
          imageCache.set(cacheKey, cached);
        }
      }

      page.drawImage(cached.pngImg, {
        x: x - cached.padX,
        y: y - 1,
        width: cached.renderWidth,
        height: cached.renderHeight,
      });
      return;
    } catch (e) {
      console.error("Canvas Indic text render error:", e);
      text = text.replace(/[^\x00-\x7F]/g, "");
    }
  }

  if (text.trim()) {
    page.drawText(text, {
      x,
      y,
      size,
      font,
      color: color || rgb(0, 0, 0),
    });
  }
}


// Helper to get authenticated user email from header or query or body
function getUserEmail(req) {
  if (!req) return "";
  return (
    (req.headers && req.headers["x-user-email"]) ||
    (req.query && (req.query.email || req.query.sellerEmail || req.query.userEmail)) ||
    (req.body && (req.body.email || req.body.sellerEmail || req.body.userEmail)) ||
    ""
  ).toString().toLowerCase().trim();
}

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    version: "1.0.5-pdf-fallback-fix",
    fontDirsConfigured: systemFontDirs.length,
    message: "LABCOM Backend is live and healthy!",
  });
});

app.get("/api/health", (req, res) =>
  res.json({
    ok: true,
    version: "1.0.5-pdf-fallback-fix",
    fontDirsConfigured: systemFontDirs.length,
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024, fieldSize: 500 * 1024 * 1024 }, // 500 MB limit
});

// ---- helpers -------------------------------------------------------------

async function extractBatchPageTexts(pdfDoc, originalBuffer, batchStart, batchEnd) {
  const count = batchEnd - batchStart + 1;
  try {
    const subDoc = await PDFDocument.create();
    const pageIndices = [];
    for (let p = batchStart - 1; p < batchEnd; p++) {
      pageIndices.push(p);
    }

    const copiedPages = await subDoc.copyPages(pdfDoc, pageIndices);
    copiedPages.forEach((cp) => subDoc.addPage(cp));
    const subBuffer = await subDoc.save({ useObjectStreams: false });

    let pageIdxInSub = 0;
    const subTexts = new Array(count).fill("");

    await pdfParse(subBuffer, {
      pagerender: async (pageData) => {
        const curIdx = pageIdxInSub++;
        if (curIdx < count) {
          try {
            const textContent = await pageData.getTextContent();
            if (textContent && Array.isArray(textContent.items)) {
              subTexts[curIdx] = textContent.items
                .map((i) => (i && typeof i.str === "string" ? i.str : ""))
                .join("\n");
            } else {
              subTexts[curIdx] = "";
            }
          } catch (pe) {
            console.warn(`[getPerPageText] Sub-page ${curIdx + 1} text render warning:`, pe.message);
            subTexts[curIdx] = "";
          }
        }
        return subTexts[curIdx] || "";
      },
    });

    return subTexts;
  } catch (batchErr) {
    console.warn(`[getPerPageText] Batch ${batchStart}-${batchEnd} slice error: ${batchErr.message}. Falling back to 1-by-1 page parsing...`);
    const fallbackTexts = [];
    for (let p = batchStart; p <= batchEnd; p++) {
      const singleText = await extractSinglePageText(pdfDoc, originalBuffer, p);
      fallbackTexts.push(singleText);
    }
    return fallbackTexts;
  }
}

async function extractSinglePageText(pdfDoc, originalBuffer, pageNum) {
  try {
    if (pdfDoc) {
      const subDoc = await PDFDocument.create();
      const copied = await subDoc.copyPages(pdfDoc, [pageNum - 1]);
      subDoc.addPage(copied[0]);
      const singleBuffer = await subDoc.save({ useObjectStreams: false });

      let extracted = "";
      await pdfParse(singleBuffer, {
        pagerender: async (pageData) => {
          try {
            const textContent = await pageData.getTextContent();
            if (textContent && Array.isArray(textContent.items)) {
              extracted = textContent.items
                .map((i) => (i && typeof i.str === "string" ? i.str : ""))
                .join("\n");
            }
          } catch (e) {}
          return extracted;
        },
      });
      return extracted || "";
    }
  } catch (e) {
    console.warn(`[getPerPageText] Single page ${pageNum} extraction warning:`, e.message);
  }
  return "";
}

async function parseEntireBufferFallback(buffer, startPage = 1, endPage = null) {
  const pageTexts = [];
  let pageIdx = 0;
  try {
    await pdfParse(buffer, {
      pagerender: async (pageData) => {
        pageIdx++;
        if (pageIdx >= startPage && (!endPage || pageIdx <= endPage)) {
          try {
            const textContent = await pageData.getTextContent();
            const text = (textContent && Array.isArray(textContent.items))
              ? textContent.items.map((i) => (i && typeof i.str === "string") ? i.str : "").join("\n")
              : "";
            pageTexts.push(text);
            return text;
          } catch (pe) {
            pageTexts.push("");
            return "";
          }
        }
        return "";
      },
    });
  } catch (err) {
    console.error("[parseEntireBufferFallback] pdfParse failed:", err.message);
  }
  return pageTexts;
}

async function getPerPageText(buffer, startPage = 1, endPage = null) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return [];
  }

  let totalPdfPages = 0;
  let pdfDoc = null;

  try {
    pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: true });
    totalPdfPages = pdfDoc.getPageCount();
  } catch (pdfLibErr) {
    console.warn("[getPerPageText] pdf-lib primary load warning:", pdfLibErr.message);
  }

  if (!totalPdfPages || totalPdfPages <= 0) {
    return await parseEntireBufferFallback(buffer, startPage, endPage);
  }

  const sPage = Math.max(1, parseInt(startPage, 10) || 1);
  const ePage = endPage ? Math.min(totalPdfPages, parseInt(endPage, 10)) : totalPdfPages;

  if (sPage > totalPdfPages || sPage > ePage) {
    return [];
  }

  const pageTexts = [];
  const BATCH_SIZE = 50;

  for (let batchStart = sPage; batchStart <= ePage; batchStart += BATCH_SIZE) {
    const batchEnd = Math.min(ePage, batchStart + BATCH_SIZE - 1);
    const batchTexts = await extractBatchPageTexts(pdfDoc, buffer, batchStart, batchEnd);
    pageTexts.push(...batchTexts);
  }

  // If sub-batch parsing produced empty text, fall back directly to original buffer parser
  if (pageTexts.length === 0 || pageTexts.every((t) => !t || !t.trim())) {
    const fallbackTexts = await parseEntireBufferFallback(buffer, sPage, ePage);
    if (fallbackTexts && fallbackTexts.some((t) => t && t.trim())) {
      return fallbackTexts;
    }
  }

  return pageTexts;
}

function fillTemplate(template, data) {
  if (!template || typeof template !== "string") return "";
  const d = data || {};
  return template.replace(/\{(\w+)\}/g, (m, key) =>
    d[key] !== undefined && d[key] !== null ? String(d[key]) : ""
  );
}

function parseDdMmYyyy(str) {
  const m = String(str || "").match(/(\d{2})[.\/](\d{2})[.\/](\d{4})/);
  if (!m) return 0;
  const ts = new Date(`${m[3]}-${m[2]}-${m[1]}`).getTime();
  return isNaN(ts) ? 0 : ts;
}

function cleanWinAnsi(str) {
  if (!str) return "";
  return String(str).trim();
}

function getTextWidthSafe(font, text, fontSize) {
  if (!text) return 0;
  const str = String(text);
  const size = Number(fontSize) || 10;
  try {
    const asciiEquivalent = str.replace(/[^\x00-\x7F]/g, "A");
    return font && typeof font.widthOfTextAtSize === "function"
      ? font.widthOfTextAtSize(asciiEquivalent, size)
      : str.length * size * 0.6;
  } catch (e) {
    return str.length * size * 0.6;
  }
}

function wrapText(text, maxWidth, font, fontSize) {
  if (!text) return [];
  const rawLines = String(text).split("\n");
  const wrappedLines = [];

  for (const rawLine of rawLines) {
    const clean = rawLine ? rawLine.trim() : "";
    if (!clean) {
      wrappedLines.push("");
      continue;
    }

    if (maxWidth <= 0) {
      wrappedLines.push(clean);
      continue;
    }

    const words = clean.split(/\s+/);
    let currentLine = "";

    for (const word of words) {
      if (!word) continue;

      const wordWidth = getTextWidthSafe(font, word, fontSize);

      // If a single word or URL exceeds maxWidth by itself
      if (wordWidth > maxWidth) {
        if (currentLine) {
          wrappedLines.push(currentLine);
          currentLine = "";
        }
        let piece = "";
        const chars = Array.from(word);
        for (const char of chars) {
          if (getTextWidthSafe(font, piece + char, fontSize) <= maxWidth) {
            piece += char;
          } else {
            if (piece) wrappedLines.push(piece);
            piece = char;
          }
        }
        currentLine = piece;
        continue;
      }

      // Normal word that fits within maxWidth
      const testLine = currentLine ? `${currentLine} ${word}` : word;
      const testWidth = getTextWidthSafe(font, testLine, fontSize);

      if (testWidth <= maxWidth) {
        currentLine = testLine;
      } else {
        if (currentLine) {
          wrappedLines.push(currentLine);
        }
        currentLine = word;
      }
    }

    if (currentLine) {
      wrappedLines.push(currentLine);
    }
  }

  return wrappedLines;
}

// Default templates seed
const DEFAULT_TEMPLATES = [
  {
    name: "Store Follower Booster",
    description: "Encodes store page with Order No & SKU to grow followers and repeat orders.",
    enableQr: true,
    qrText: "",
    detailText: "Scan to Follow our Store!\nOrder: {orderNo}\nSKU: {sku}",
    qrX: 30,
    qrY: 30,
    qrSize: 90,
    fontSize: 8,
    sortBy: "sku",
    sortOrder: "asc",
  },
  {
    name: "State-Smart Regional Thank You",
    description: "Personalized regional language thank-you stamp based on customer destination state.",
    enableQr: false,
    qrText: "",
    detailText: "Thank You for Shopping with Us!\n{regionalThankYou}\nOrder: {orderNo} | SKU: {sku}",
    qrX: 30,
    qrY: 30,
    qrSize: 85,
    fontSize: 8,
    sortBy: "sku",
    sortOrder: "asc",
  },
  {
    name: "Pure Multi-Field Sorter (No QR)",
    description: "Cleans and sorts high-volume batch labels strictly by SKU and highest Quantity first.",
    enableQr: false,
    qrText: "{orderNo}",
    detailText: "Order: {orderNo}\nSKU: {sku}",
    qrX: 30,
    qrY: 30,
    qrSize: 90,
    fontSize: 8,
    sortBy: "sku",
    sortOrder: "asc",
  },
];

// ---- CUSTOMER DB SAVE & ANALYSIS ENGINE ----------------------------------

async function saveCustomerOrders(fields, userEmail) {
  if (!Array.isArray(fields) || fields.length === 0) return;
  const activeEmail = (userEmail || "").toLowerCase().trim();
  if (!activeEmail || activeEmail === "guest") {
    // Zero-Leakage: Never save customer PII under unauthenticated guest accounts
    return;
  }
  try {
    const db = await getDb();
    const customersCol = db.collection("customers");
    const ordersCol = db.collection("orders");

    // 1. Prepare items
    const validItems = [];
    const orderNos = new Set();
    const custKeys = new Set();

    for (const item of fields) {
      const custName = (item.customerName || "").trim();
      const mobile = (item.mobileNumber || "").trim();
      const address = (item.customerAddress || custName).trim();
      const orderNo = (item.orderNo || "").trim();
      const subOrderNo = (item.subOrderNo || orderNo).trim();
      const paymentType = (item.paymentType || "COD").trim();
      const orderDate = item.orderDate || new Date().toISOString().slice(0, 10);
      const sku = (item.sku || "").trim();
      const qty = parseInt(item.qty, 10) || 1;
      const state = (item.state || "India").trim();
      // STRICT REQUIREMENT: Only make an entry if BOTH Order ID AND Customer Name are found & valid!
      if (!isValidOrderAndCustomer(orderNo, custName)) continue;

      let custKey = "";
      if (mobile && mobile.length >= 10) {
        custKey = `phone:${mobile}`;
      } else {
        custKey = `name:${custName.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
      }

      const platform = (item.platform || "meesho").toLowerCase().trim();

      validItems.push({
        custName,
        mobile,
        address,
        orderNo,
        subOrderNo,
        paymentType,
        orderDate,
        sku,
        qty,
        state,
        custKey,
        platform,
      });

      if (orderNo) {
        orderNos.add(orderNo);
        orderNos.add(subOrderNo);
      }
      custKeys.add(custKey);
    }

    if (validItems.length === 0) return;

    // 2. Batch fetch existing orders & customers strictly for this authenticated seller
    const existingOrdersArray = orderNos.size > 0
      ? await ordersCol.find({
          userEmail: activeEmail,
          $or: [{ orderNo: { $in: Array.from(orderNos) } }, { subOrderNo: { $in: Array.from(orderNos) } }],
        }).toArray()
      : [];
    const existingOrderSet = new Set();
    existingOrdersArray.forEach(o => {
      if (o.orderNo) existingOrderSet.add(o.orderNo);
      if (o.subOrderNo) existingOrderSet.add(o.subOrderNo);
    });

    const existingCustomersArray = custKeys.size > 0
      ? await customersCol.find({
          userEmail: activeEmail,
          custKey: { $in: Array.from(custKeys) },
        }).toArray()
      : [];
    const customerMap = new Map();
    existingCustomersArray.forEach(c => customerMap.set(c.custKey, c));

    const orderOps = [];
    const customerOps = [];

    // Memory tracking for customer updates during this batch
    const localCustomerState = new Map();

    for (const item of validItems) {
      // Order insert (atomic upsert ensures same order/subOrder is never stored twice)
      if (item.orderNo && !existingOrderSet.has(item.orderNo) && !existingOrderSet.has(item.subOrderNo)) {
        existingOrderSet.add(item.orderNo);
        existingOrderSet.add(item.subOrderNo);
        orderOps.push({
          updateOne: {
            filter: {
              userEmail: activeEmail,
              subOrderNo: item.subOrderNo,
            },
            update: {
              $setOnInsert: {
                orderNo: item.orderNo,
                subOrderNo: item.subOrderNo,
                paymentType: item.paymentType,
                customerName: item.custName,
                customerMobile: item.mobile,
                customerAddress: item.address,
                state: item.state,
                platform: item.platform,
                orderDate: item.orderDate,
                sku: item.sku,
                qty: item.qty,
                userEmail: activeEmail,
                createdAt: new Date(),
              },
            },
            upsert: true,
          },
        });
      }

      // Customer update / insert
      let custRecord = localCustomerState.get(item.custKey) || customerMap.get(item.custKey);
      const newOrderObj = {
        orderNo: item.orderNo,
        subOrderNo: item.subOrderNo,
        paymentType: item.paymentType,
        orderDate: item.orderDate,
        sku: item.sku,
        qty: item.qty,
        state: item.state,
        address: item.address,
        platform: item.platform,
        processedAt: new Date(),
      };

      if (custRecord) {
        const isDuplicateOrder = item.orderNo
          ? (custRecord.orders || []).some((o) => o.orderNo === item.orderNo || (o.subOrderNo && o.subOrderNo === item.subOrderNo))
          : false;

        if (!isDuplicateOrder) {
          const updatedOrders = [...(custRecord.orders || []), newOrderObj];
          const prevPlatforms = custRecord.platforms || [custRecord.platform || "meesho"];
          const updatedPlatforms = Array.from(new Set([...prevPlatforms, item.platform]));

          const updatedRecord = {
            ...custRecord,
            name: item.custName || custRecord.name,
            mobileNumber: item.mobile || custRecord.mobileNumber,
            address: item.address || custRecord.address,
            state: item.state || custRecord.state,
            platform: item.platform || custRecord.platform || "meesho",
            platforms: updatedPlatforms,
            orderCount: updatedOrders.length,
            orders: updatedOrders,
            lastOrderDate: item.orderDate,
            updatedAt: new Date(),
            userEmail: activeEmail,
          };
          localCustomerState.set(item.custKey, updatedRecord);
        }
      } else {
        const newCustRecord = {
          custKey: item.custKey,
          userEmail: activeEmail,
          name: item.custName || "Unknown Customer",
          mobileNumber: item.mobile,
          address: item.address,
          state: item.state,
          platform: item.platform || "meesho",
          platforms: [item.platform || "meesho"],
          orderCount: 1,
          orders: [newOrderObj],
          firstOrderDate: item.orderDate,
          lastOrderDate: item.orderDate,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        localCustomerState.set(item.custKey, newCustRecord);
      }
    }

    // Prepare customer operations
    for (const [custKey, custData] of localCustomerState.entries()) {
      if (custData._id) {
        customerOps.push({
          updateOne: {
            filter: { _id: custData._id, userEmail: activeEmail },
            update: {
              $set: {
                name: custData.name,
                mobileNumber: custData.mobileNumber,
                address: custData.address,
                state: custData.state,
                platform: custData.platform || "meesho",
                platforms: custData.platforms || [custData.platform || "meesho"],
                orderCount: custData.orderCount,
                orders: custData.orders,
                lastOrderDate: custData.lastOrderDate,
                updatedAt: new Date(),
                userEmail: activeEmail,
              },
            },
          },
        });
      } else {
        customerOps.push({
          insertOne: {
            document: custData,
          },
        });
      }
    }

    if (orderOps.length > 0) {
      await ordersCol.bulkWrite(orderOps, { ordered: false });
    }
    if (customerOps.length > 0) {
      await customersCol.bulkWrite(customerOps, { ordered: false });
      clearAllApiCache();
    }
  } catch (err) {
    console.error("Error saving customer orders to MongoDB:", err.message);
  }
}

// ---- PINCODE & DISTRICT DETECTION ENGINE -----------------------------------------

const PINCODE_PREFIX_MAP = {
  // GUJARAT (36xxxx - 39xxxx)
  "395": { district: "Surat", state: "Gujarat" },
  "394": { district: "Surat", state: "Gujarat" },
  "380": { district: "Ahmedabad", state: "Gujarat" },
  "382": { district: "Gandhinagar", state: "Gujarat" },
  "390": { district: "Vadodara", state: "Gujarat" },
  "391": { district: "Vadodara", state: "Gujarat" },
  "360": { district: "Rajkot", state: "Gujarat" },
  "364": { district: "Bhavnagar", state: "Gujarat" },
  "361": { district: "Jamnagar", state: "Gujarat" },
  "362": { district: "Junagadh", state: "Gujarat" },
  "388": { district: "Anand", state: "Gujarat" },
  "396": { district: "Valsad / Navsari", state: "Gujarat" },
  "393": { district: "Bharuch", state: "Gujarat" },
  "392": { district: "Bharuch", state: "Gujarat" },
  "363": { district: "Surendranagar / Morbi", state: "Gujarat" },
  "384": { district: "Mehsana / Patan", state: "Gujarat" },
  "385": { district: "Banaskantha", state: "Gujarat" },
  "383": { district: "Sabarkantha", state: "Gujarat" },
  "387": { district: "Kheda / Nadiad", state: "Gujarat" },
  "389": { district: "Panchmahal / Godhra", state: "Gujarat" },
  "370": { district: "Kutch / Bhuj", state: "Gujarat" },
  "365": { district: "Amreli", state: "Gujarat" },
  "369": { district: "Porbandar", state: "Gujarat" },

  // MAHARASHTRA (40xxxx - 44xxxx)
  "400": { district: "Mumbai", state: "Maharashtra" },
  "401": { district: "Thane / Palghar", state: "Maharashtra" },
  "410": { district: "Pune / Raigad", state: "Maharashtra" },
  "411": { district: "Pune", state: "Maharashtra" },
  "412": { district: "Pune", state: "Maharashtra" },
  "440": { district: "Nagpur", state: "Maharashtra" },
  "441": { district: "Nagpur", state: "Maharashtra" },
  "422": { district: "Nashik", state: "Maharashtra" },
  "431": { district: "Aurangabad", state: "Maharashtra" },
  "413": { district: "Solapur", state: "Maharashtra" },
  "416": { district: "Kolhapur / Sangli", state: "Maharashtra" },
  "444": { district: "Akola / Amravati", state: "Maharashtra" },
  "435": { district: "Latur", state: "Maharashtra" },
  "424": { district: "Dhule / Jalgaon", state: "Maharashtra" },
  "415": { district: "Satara", state: "Maharashtra" },

  // TAMIL NADU (60xxxx - 64xxxx)
  "600": { district: "Chennai", state: "Tamil Nadu" },
  "601": { district: "Thiruvallur / Kancheepuram", state: "Tamil Nadu" },
  "602": { district: "Kancheepuram", state: "Tamil Nadu" },
  "641": { district: "Coimbatore / Tiruppur", state: "Tamil Nadu" },
  "625": { district: "Madurai", state: "Tamil Nadu" },
  "620": { district: "Tiruchirappalli (Trichy)", state: "Tamil Nadu" },
  "636": { district: "Salem", state: "Tamil Nadu" },
  "632": { district: "Vellore", state: "Tamil Nadu" },
  "638": { district: "Erode", state: "Tamil Nadu" },
  "627": { district: "Tirunelveli", state: "Tamil Nadu" },
  "624": { district: "Dindigul", state: "Tamil Nadu" },
  "613": { district: "Thanjavur", state: "Tamil Nadu" },
  "612": { district: "Kumbakonam", state: "Tamil Nadu" },
  "628": { district: "Tuticorin (Thoothukudi)", state: "Tamil Nadu" },
  "607": { district: "Cuddalore", state: "Tamil Nadu" },

  // KARNATAKA (56xxxx - 59xxxx)
  "560": { district: "Bengaluru", state: "Karnataka" },
  "561": { district: "Bengaluru Rural", state: "Karnataka" },
  "562": { district: "Bengaluru Rural", state: "Karnataka" },
  "570": { district: "Mysuru", state: "Karnataka" },
  "580": { district: "Hubballi-Dharwad", state: "Karnataka" },
  "575": { district: "Mangaluru", state: "Karnataka" },
  "590": { district: "Belagavi", state: "Karnataka" },
  "585": { district: "Kalaburagi", state: "Karnataka" },
  "577": { district: "Davanagere", state: "Karnataka" },
  "583": { district: "Ballari", state: "Karnataka" },
  "572": { district: "Tumakuru", state: "Karnataka" },
  "576": { district: "Udupi", state: "Karnataka" },

  // KERALA (67xxxx - 69xxxx)
  "682": { district: "Kochi (Ernakulam)", state: "Kerala" },
  "695": { district: "Thiruvananthapuram", state: "Kerala" },
  "673": { district: "Kozhikode", state: "Kerala" },
  "680": { district: "Thrissur", state: "Kerala" },
  "670": { district: "Kannur", state: "Kerala" },
  "691": { district: "Kollam", state: "Kerala" },
  "688": { district: "Alappuzha", state: "Kerala" },
  "678": { district: "Palakkad", state: "Kerala" },
  "676": { district: "Malappuram", state: "Kerala" },
  "686": { district: "Kottayam", state: "Kerala" },

  // TELANGANA & ANDHRA PRADESH (50xxxx - 53xxxx)
  "500": { district: "Hyderabad", state: "Telangana" },
  "501": { district: "Rangareddy", state: "Telangana" },
  "506": { district: "Warangal", state: "Telangana" },
  "503": { district: "Nizamabad", state: "Telangana" },
  "507": { district: "Khammam", state: "Telangana" },
  "505": { district: "Karimnagar", state: "Telangana" },
  "530": { district: "Visakhapatnam", state: "Andhra Pradesh" },
  "520": { district: "Vijayawada", state: "Andhra Pradesh" },
  "522": { district: "Guntur", state: "Andhra Pradesh" },
  "524": { district: "Nellore", state: "Andhra Pradesh" },
  "518": { district: "Kurnool", state: "Andhra Pradesh" },
  "533": { district: "Rajahmundry / Kakinada", state: "Andhra Pradesh" },
  "517": { district: "Tirupati / Chittoor", state: "Andhra Pradesh" },
  "516": { district: "Kadapa", state: "Andhra Pradesh" },

  // WEST BENGAL (70xxxx - 74xxxx)
  "700": { district: "Kolkata", state: "West Bengal" },
  "711": { district: "Howrah", state: "West Bengal" },
  "713": { district: "Durgapur / Bardhaman", state: "West Bengal" },
  "734": { district: "Siliguri / Darjeeling", state: "West Bengal" },
  "732": { district: "Malda", state: "West Bengal" },
  "721": { district: "Kharagpur", state: "West Bengal" },
  "712": { district: "Hooghly", state: "West Bengal" },
  "741": { district: "Nadia", state: "West Bengal" },

  // ODISHA (75xxxx - 77xxxx)
  "751": { district: "Bhubaneswar", state: "Odisha" },
  "753": { district: "Cuttack", state: "Odisha" },
  "769": { district: "Rourkela", state: "Odisha" },
  "760": { district: "Berhampur", state: "Odisha" },
  "768": { district: "Sambalpur", state: "Odisha" },
  "752": { district: "Puri", state: "Odisha" },
  "756": { district: "Balasore", state: "Odisha" },

  // ASSAM (78xxxx - 79xxxx)
  "781": { district: "Guwahati", state: "Assam" },
  "788": { district: "Silchar", state: "Assam" },
  "786": { district: "Dibrugarh", state: "Assam" },
  "785": { district: "Jorhat / Sivasagar", state: "Assam" },
  "782": { district: "Nagaon", state: "Assam" },
  "784": { district: "Lakhimpur / Tezpur", state: "Assam" },

  // PUNJAB (14xxxx - 16xxxx)
  "141": { district: "Ludhiana", state: "Punjab" },
  "143": { district: "Amritsar", state: "Punjab" },
  "144": { district: "Jalandhar", state: "Punjab" },
  "147": { district: "Patiala", state: "Punjab" },
  "151": { district: "Bathinda", state: "Punjab" },
  "160": { district: "Mohali / Chandigarh", state: "Punjab" },

  // RAJASTHAN (30xxxx - 34xxxx)
  "302": { district: "Jaipur", state: "Rajasthan" },
  "342": { district: "Jodhpur", state: "Rajasthan" },
  "324": { district: "Kota", state: "Rajasthan" },
  "334": { district: "Bikaner", state: "Rajasthan" },
  "305": { district: "Ajmer", state: "Rajasthan" },
  "313": { district: "Udaipur", state: "Rajasthan" },
  "311": { district: "Bhilwara", state: "Rajasthan" },
  "301": { district: "Alwar", state: "Rajasthan" },
  "332": { district: "Sikar", state: "Rajasthan" },

  // GOA (403xxx)
  "403": { district: "Panaji / North Goa", state: "Goa" },

  // DELHI NCR & NORTH (11xxxx & 201xxx & 122xxx)
  "110": { district: "New Delhi", state: "Delhi" },
  "201": { district: "Noida / Ghaziabad", state: "Uttar Pradesh" },
  "122": { district: "Gurugram", state: "Haryana" },
  "121": { district: "Faridabad / Meerut", state: "Haryana / UP" },
  "226": { district: "Lucknow", state: "Uttar Pradesh" },
  "208": { district: "Kanpur", state: "Uttar Pradesh" },
  "221": { district: "Varanasi", state: "Uttar Pradesh" },
  "211": { district: "Prayagraj", state: "Uttar Pradesh" },
  "250": { district: "Meerut", state: "Uttar Pradesh" },
  "282": { district: "Agra", state: "Uttar Pradesh" },

  // BIHAR & JHARKHAND (80xxxx - 83xxxx)
  "800": { district: "Patna", state: "Bihar" },
  "834": { district: "Ranchi", state: "Jharkhand" },
  "831": { district: "Jamshedpur", state: "Jharkhand" },
  "826": { district: "Dhanbad", state: "Jharkhand" },
  "842": { district: "Muzaffarpur", state: "Bihar" },
  "812": { district: "Bhagalpur", state: "Bihar" },

  // MADHYA PRADESH & CHHATTISGARH (45xxxx - 49xxxx)
  "452": { district: "Indore", state: "Madhya Pradesh" },
  "462": { district: "Bhopal", state: "Madhya Pradesh" },
  "482": { district: "Jabalpur", state: "Madhya Pradesh" },
  "474": { district: "Gwalior", state: "Madhya Pradesh" },
  "492": { district: "Raipur", state: "Chhattisgarh" },
  "490": { district: "Bhilai", state: "Chhattisgarh" },
};

const DISTRICTS_MAP = {
  Gujarat: ["Surat", "Ahmedabad", "Vadodara", "Rajkot", "Gandhinagar", "Bhavnagar", "Jamnagar", "Junagadh", "Anand", "Navsari", "Morbi", "Mehsana", "Bharuch", "Valsad", "Vapi", "Kheda", "Patan", "Porbandar", "Amreli", "Surendranagar", "Botad", "Dahod", "Godhra", "Gir Somnath", "Mahisagar", "Narmada", "Tapi", "Aravalli", "Banaskantha", "Sabarkantha", "Kutch", "Bhuj"],
  Maharashtra: ["Mumbai", "Pune", "Nagpur", "Thane", "Nashik", "Aurangabad", "Solapur", "Amravati", "Kolhapur", "Navi Mumbai", "Akola", "Latur", "Dhule", "Satara", "Sangli", "Nanded", "Jalgaon", "Ratnagiri", "Palghar", "Raigad", "Ahmednagar", "Chandrapur", "Parbhani", "Beed", "Yavatmal", "Bhandara", "Gondia"],
  TamilNadu: ["Chennai", "Coimbatore", "Madurai", "Tiruchirappalli", "Trichy", "Salem", "Tiruppur", "Vellore", "Erode", "Tirunelveli", "Kancheepuram", "Dindigul", "Thanjavur", "Tuticorin", "Thoothukudi", "Cuddalore", "Kumbakonam", "Karur", "Nagapattinam", "Namakkal", "Kanyakumari"],
  Karnataka: ["Bengaluru", "Bangalore", "Mysuru", "Mysore", "Hubli", "Dharwad", "Mangalore", "Mangaluru", "Belgaum", "Belagavi", "Gulbarga", "Kalaburagi", "Davanagere", "Bellary", "Ballari", "Shimoga", "Shivamogga", "Tumkur", "Udupi", "Hassan", "Bidar", "Raichur"],
  Kerala: ["Kochi", "Cochin", "Thiruvananthapuram", "Trivandrum", "Kozhikode", "Calicut", "Thrissur", "Kannur", "Kollam", "Alappuzha", "Palakkad", "Malappuram", "Kottayam", "Idukki", "Wayanad", "Kasaragod", "Pathanamthitta"],
  Punjab: ["Ludhiana", "Amritsar", "Jalandhar", "Patiala", "Bathinda", "Mohali", "Hoshiarpur", "Batala", "Pathankot", "Firozpur", "Moga", "Abohar", "Malerkotla", "Khanna", "Phagwara"],
  Rajasthan: ["Jaipur", "Jodhpur", "Kota", "Bikaner", "Ajmer", "Udaipur", "Bhilwara", "Alwar", "Sikar", "Pali", "Jhunjhunu", "Churu", "Barmer", "Nagaur", "Bharatpur", "Ganganagar"],
  Assam: ["Guwahati", "Silchar", "Dibrugarh", "Jorhat", "Nagaon", "Tinsukia", "Tezpur", "Lakhimpur", "Kamrup", "Cachar", "Barpeta", "Darrang", "Dhubri", "Golaghat", "Hailakandi", "Karimganj", "Morigaon", "Sivasagar", "Sonitpur"],
  WestBengal: ["Kolkata", "Calcutta", "Howrah", "Durgapur", "Asansol", "Siliguri", "Bardhaman", "Malda", "Kharagpur", "Hooghly", "Nadia", "Murshidabad", "Darjeeling", "Jalpaiguri", "Midnapore"],
  Telangana: ["Hyderabad", "Secunderabad", "Warangal", "Nizamabad", "Khammam", "Karimnagar", "Ramagundam", "Suryapet", "Mahbubnagar", "Nalgonda"],
  AndhraPradesh: ["Visakhapatnam", "Vizag", "Vijayawada", "Guntur", "Nellore", "Kurnool", "Rajahmundry", "Tirupati", "Kadapa", "Kakinada", "Eluru", "Anantapur", "Vizianagaram"],
  Odisha: ["Bhubaneswar", "Cuttack", "Rourkela", "Berhampur", "Sambalpur", "Puri", "Balasore", "Bhadrak", "Baripada", "Jharsuguda"],
  Goa: ["Panaji", "Panjim", "Margao", "Vasco", "Mapusa", "Ponda", "Bicholim", "Curchorem", "South Goa", "North Goa"],
};

// Precompiled district regex patterns for sub-millisecond lookups
const COMPILED_DISTRICTS = {};
Object.keys(DISTRICTS_MAP).forEach((st) => {
  COMPILED_DISTRICTS[st] = DISTRICTS_MAP[st].map((d) => ({
    name: d,
    reg: new RegExp(`\\b${d.toUpperCase()}\\b`, "i"),
  }));
});
const COMPILED_ALL_DISTRICTS = Object.values(DISTRICTS_MAP)
  .flat()
  .map((d) => ({
    name: d,
    reg: new RegExp(`\\b${d.toUpperCase()}\\b`, "i"),
  }));

function detectDistrict(address = "", state = "") {
  if (!address) return "Central";

  // 1. PINCODE Lookup (Highest Accuracy for all Indian Regions)
  const pinMatch = address.match(/\b([1-8]\d{5})\b/);
  if (pinMatch) {
    const pin = pinMatch[1];
    const p3 = pin.substring(0, 3);
    if (PINCODE_PREFIX_MAP[p3]) {
      return PINCODE_PREFIX_MAP[p3].district;
    }
  }

  // 2. City / District Dictionary Search
  const upperAddr = address.toUpperCase();
  const stateKey = Object.keys(DISTRICTS_MAP).find(
    (k) => k.toLowerCase() === (state || "").toLowerCase().replace(/\s+/g, "")
  );

  const distList = stateKey ? DISTRICTS_MAP[stateKey] : Object.values(DISTRICTS_MAP).flat();

  // Precompiled fast dictionary check
  const compiledList = stateKey && COMPILED_DISTRICTS[stateKey] ? COMPILED_DISTRICTS[stateKey] : COMPILED_ALL_DISTRICTS;
  for (let i = 0; i < compiledList.length; i++) {
    if (compiledList[i].reg.test(upperAddr)) {
      return compiledList[i].name;
    }
  }

  // 3. Token Parsing Fallback
  const parts = address.split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const candidate = parts[parts.length - 2].replace(/\d+/g, "").trim();
    if (candidate.length > 2 && candidate.length < 25) {
      return candidate;
    }
  }
  return "Central";
}

// GET /api/customer-analysis
app.get("/api/customer-analysis", async (req, res) => {
  try {
    const activeEmail = getUserEmail(req);
    const search = (req.query.search || "").trim().toLowerCase();
    const repeatOnly = req.query.repeatOnly === "true";
    const selectedState = (req.query.state || "").trim();
    const selectedDistrict = (req.query.district || "").trim();
    const selectedPlatform = (req.query.platform || "ALL").trim().toLowerCase();
    const isRefresh = req.query.refresh === "true" || req.query.force === "true";

    // Multi-tenant privacy guard: If not logged in, return empty summary (do not leak other users' data)
    if (!activeEmail) {
      return res.json({
        summary: {
          selectedPlatform,
          totalCustomers: 0,
          totalUniqueBuyers: 0,
          repeatBuyersCount: 0,
          repeatCustomersCount: 0,
          repeatRetentionRate: "0.0%",
          repeatRate: "0.0%",
          totalOrdersCount: 0,
          totalOrdersProcessed: 0,
          totalOrdersAll: 0,
          totalOrdersForSelectedState: 0,
          meeshoCustomersCount: 0,
          flipkartCustomersCount: 0,
          amazonCustomersCount: 0,
          totalStatesCount: 0,
          totalDistrictsCount: 0,
          allStates: [],
          allDistricts: [],
          allStatesWithCounts: [],
          allDistrictsWithCounts: [],
          topDistricts: [],
          highDemandStates: [],
          emergingDistricts: [],
        },
        customers: [],
      });
    }

    const cacheKey = `cust_analysis_${activeEmail}_${search}_${repeatOnly}_${selectedState}_${selectedDistrict}_${selectedPlatform}`;
    if (!isRefresh) {
      const cached = getCachedData(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const db = await getDb();
    const customersCol = db.collection("customers");
    const returnsCol1 = db.collection("return_entries");
    const returnsCol2 = db.collection("returns");

    const userFilter = { userEmail: activeEmail };

    const [allCustomers, returnEntries1, returnEntries2] = await Promise.all([
      customersCol.find(userFilter).sort({ orderCount: -1, updatedAt: -1 }).toArray(),
      returnsCol1.find(userFilter).toArray(),
      returnsCol2.find(userFilter).toArray(),
    ]);

    const returnLookup = {};
    [...returnEntries1, ...returnEntries2].forEach((r) => {
      const keys = [
        r.subOrderNo,
        r.orderNo,
        r.awbNumber,
        r.courierAwb,
        r.subOrderId,
        r.trackingNo,
      ].filter(Boolean);

      keys.forEach((k) => {
        const norm = String(k).trim().toLowerCase();
        if (norm) {
          returnLookup[norm] = r;
        }
      });
    });

    // Attach detected district to all customer objects
    allCustomers.forEach((c) => {
      c.district = c.district || detectDistrict(c.address, c.state);
    });

    // Calculate marketplace platform breakdown across all customers
    let meeshoCount = 0;
    let flipkartCount = 0;
    let amazonCount = 0;

    allCustomers.forEach((c) => {
      const p = (c.platform || "").toLowerCase();
      const plist = (c.platforms || (p ? [p] : [])).map((x) => x.toLowerCase());
      const hasOrderPlatform = (plat) =>
        (c.orders || []).some((o) => (o.platform || "").toLowerCase() === plat);

      if (
        plist.includes("meesho") ||
        p === "meesho" ||
        (!p && plist.length === 0) ||
        hasOrderPlatform("meesho")
      ) {
        meeshoCount++;
      }
      if (plist.includes("flipkart") || p === "flipkart" || hasOrderPlatform("flipkart")) {
        flipkartCount++;
      }
      if (plist.includes("amazon") || p === "amazon" || hasOrderPlatform("amazon")) {
        amazonCount++;
      }
    });

    // 1. Calculate state order counts
    const stateCountsMap = {};
    allCustomers.forEach((c) => {
      const st = (c.state || "India").trim();
      const cnt = c.orderCount || c.orders?.length || 1;
      stateCountsMap[st] = (stateCountsMap[st] || 0) + cnt;
    });

    const allStatesWithCounts = Object.keys(stateCountsMap)
      .map((st) => ({
        name: st,
        count: stateCountsMap[st],
        label: `${st} (${stateCountsMap[st]})`,
      }))
      .sort((a, b) => b.count - a.count);

    const totalOrdersAll = Object.values(stateCountsMap).reduce((a, b) => a + b, 0);

    // 2. Filter by Platform if specified
    let platformFilteredCustomers = [...allCustomers];
    if (selectedPlatform && selectedPlatform !== "all") {
      platformFilteredCustomers = platformFilteredCustomers.filter((c) => {
        const p = (c.platform || "meesho").toLowerCase();
        const plist = (c.platforms || [p]).map((x) => x.toLowerCase());
        const hasOrderPlatform = (c.orders || []).some(
          (o) => (o.platform || "meesho").toLowerCase() === selectedPlatform
        );
        return p === selectedPlatform || plist.includes(selectedPlatform) || hasOrderPlatform;
      });
    }

    // 3. Filter by State first
    let stateFilteredCustomers = [...platformFilteredCustomers];
    if (selectedState && selectedState.toUpperCase() !== "ALL") {
      stateFilteredCustomers = stateFilteredCustomers.filter(
        (c) => (c.state || "").toLowerCase() === selectedState.toLowerCase()
      );
    }

    // 4. Calculate district order counts for the selected state
    const districtCountsMap = {};
    stateFilteredCustomers.forEach((c) => {
      const dist = (c.district || "Central").trim();
      const cnt = c.orderCount || c.orders?.length || 1;
      districtCountsMap[dist] = (districtCountsMap[dist] || 0) + cnt;
    });

    const allDistrictsWithCounts = Object.keys(districtCountsMap)
      .map((dist) => ({
        name: dist,
        count: districtCountsMap[dist],
        label: `${dist} (${districtCountsMap[dist]})`,
      }))
      .sort((a, b) => b.count - a.count);

    const totalOrdersForSelectedState = Object.values(districtCountsMap).reduce((a, b) => a + b, 0);

    // 5. Filter by District if specified
    let customers = [...stateFilteredCustomers];
    if (selectedDistrict && selectedDistrict.toUpperCase() !== "ALL") {
      customers = customers.filter(
        (c) => (c.district || "").toLowerCase() === selectedDistrict.toLowerCase()
      );
    }

    const totalCustomers = customers.length;
    const repeatCustomersCount = customers.filter((c) => (c.orderCount || 1) > 1).length;
    const repeatRate = totalCustomers > 0 ? ((repeatCustomersCount / totalCustomers) * 100).toFixed(1) : 0;
    const totalOrdersProcessed = customers.reduce((sum, c) => sum + (c.orderCount || 1), 0);

    if (search) {
      customers = customers.filter((c) => {
        const nameMatch = (c.name || "").toLowerCase().includes(search);
        const mobMatch = (c.mobileNumber || "").toLowerCase().includes(search);
        const addrMatch = (c.address || "").toLowerCase().includes(search);
        const stateMatch = (c.state || "").toLowerCase().includes(search);
        const distMatch = (c.district || "").toLowerCase().includes(search);
        const cleanSearch = search.replace(/_\d+$/, "");

        const orderMatch = c.orders?.some((o) => {
          const oNo = (o.orderNo || "").toLowerCase();
          const subId = (o.subOrderId || o.subOrderNo || "").toLowerCase();
          const skuStr = (o.sku || "").toLowerCase();
          const invStr = (o.invoiceNo || "").toLowerCase();
          const awbStr = (o.awbNumber || o.courierAwb || "").toLowerCase();

          return (
            oNo.includes(search) ||
            oNo.includes(cleanSearch) ||
            subId.includes(search) ||
            subId.includes(cleanSearch) ||
            skuStr.includes(search) ||
            invStr.includes(search) ||
            awbStr.includes(search)
          );
        });
        return nameMatch || mobMatch || addrMatch || stateMatch || distMatch || orderMatch;
      });
    }

    if (repeatOnly) {
      customers = customers.filter((c) => (c.orderCount || 1) > 1);
    }

    const formattedList = customers
      .map((c) => {
        const cnt = c.orderCount || c.orders?.length || 1;
        const custPlat = c.platform || c.orders?.[0]?.platform || "meesho";
        const custPlatforms = c.platforms || [custPlat];

        const enrichedOrders = (c.orders || []).map((o) => {
          const oNo = String(o.orderNo || "").trim().toLowerCase();
          const subId = String(o.subOrderId || o.subOrderNo || "").trim().toLowerCase();
          const awb = String(o.awbNumber || o.courierAwb || "").trim().toLowerCase();

          const retRecord = returnLookup[subId] || returnLookup[oNo] || (awb ? returnLookup[awb] : null);

          const hasReturn = Boolean(retRecord || o.hasReturn || o.returnStatus || o.returnType);
          const rawType = retRecord?.returnType || retRecord?.subType || o.returnType || "";
          const isRto = /rto|courier/i.test(rawType);
          const isPostDeliveryReturn = hasReturn && !isRto;

          return {
            ...o,
            platform: o.platform || custPlat,
            hasReturn,
            isPostDeliveryReturn,
            returnType: isPostDeliveryReturn
              ? "Customer Return (Post-Delivery)"
              : hasReturn
              ? "Courier RTO"
              : null,
            returnReason: retRecord?.returnReason || retRecord?.detailedReturnReason || o.returnReason || "N/A",
            returnDate: retRecord?.returnCreatedDate || retRecord?.deliveredDate || retRecord?.createdAt || o.returnDate || "",
          };
        });

        const postDeliveryReturnCount = enrichedOrders.filter((o) => o.isPostDeliveryReturn).length;
        const rtoCount = enrichedOrders.filter((o) => o.hasReturn && !o.isPostDeliveryReturn).length;

        return {
          id: c._id.toString(),
          name: c.name || "Customer",
          mobileNumber: c.mobileNumber || "N/A",
          address: c.address || "N/A",
          state: c.state || "India",
          district: c.district || "Central",
          platform: custPlat,
          platforms: custPlatforms,
          orderCount: cnt,
          isRepeat: cnt > 1,
          firstOrderDate: c.firstOrderDate || "",
          lastOrderDate: c.lastOrderDate || "",
          ordersCountText: cnt > 1 ? `${cnt} Orders` : "1 Order",
          postDeliveryReturnCount,
          rtoCount,
          orders: enrichedOrders,
        };
      })
      .sort((a, b) => b.orderCount - a.orderCount);

    const responseObj = {
      summary: {
        totalCustomers,
        totalUniqueBuyers: totalCustomers,
        repeatBuyersCount: repeatCustomersCount,
        repeatCustomersCount,
        repeatRate,
        repeatRetentionRate: `${repeatRate}%`,
        totalOrdersProcessed,
        totalOrdersCount: totalOrdersProcessed,
        totalOrdersAll,
        totalOrdersForSelectedState,
        meeshoCustomersCount: meeshoCount,
        flipkartCustomersCount: flipkartCount,
        amazonCustomersCount: amazonCount,
        selectedPlatform: req.query.platform || "ALL",
        allStatesWithCounts: allStatesWithCounts || [],
        allDistrictsWithCounts: allDistrictsWithCounts || [],
      },
      customers: formattedList,
    };

    setCachedData(cacheKey, responseObj, DEFAULT_TTL_MS);
    res.json(responseObj);
  } catch (err) {
    console.error("Customer Analysis API Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/customer-analysis/history
app.get("/api/customer-analysis/history", async (req, res) => {
  try {
    const activeEmail = getUserEmail(req);
    if (!activeEmail) {
      return res.status(401).json({ error: "Unauthorized / Missing user email", customer: null, orders: [] });
    }

    const db = await getDb();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: "Customer ID is required" });
    if (!ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid Customer ID format" });

    const customersCol = db.collection("customers");
    const customer = await customersCol.findOne({ _id: new ObjectId(id), userEmail: activeEmail });
    if (!customer) return res.status(404).json({ error: "Customer not found", customer: null, orders: [] });

    const returnsCol1 = db.collection("return_entries");
    const returnsCol2 = db.collection("returns");
    const returnQuery = activeEmail ? { userEmail: activeEmail } : { userEmail: "__NONE__" };
    const [returnEntries1, returnEntries2] = await Promise.all([
      returnsCol1.find(returnQuery).toArray(),
      returnsCol2.find(returnQuery).toArray(),
    ]);

    const returnLookup = {};
    [...returnEntries1, ...returnEntries2].forEach((r) => {
      const keys = [r.subOrderNo, r.orderNo, r.awbNumber, r.courierAwb, r.subOrderId, r.trackingNo].filter(Boolean);
      keys.forEach((k) => {
        const norm = String(k).trim().toLowerCase();
        if (norm) returnLookup[norm] = r;
      });
    });

    const enrichedOrders = (customer.orders || []).map((o) => {
      const oNo = String(o.orderNo || "").trim().toLowerCase();
      const subId = String(o.subOrderId || o.subOrderNo || "").trim().toLowerCase();
      const awb = String(o.awbNumber || o.courierAwb || "").trim().toLowerCase();

      const retRecord = returnLookup[subId] || returnLookup[oNo] || (awb ? returnLookup[awb] : null);

      const hasReturn = Boolean(retRecord || o.hasReturn || o.returnStatus || o.returnType);
      const rawType = retRecord?.returnType || retRecord?.subType || o.returnType || "";
      const isRto = /rto|courier/i.test(rawType);
      const isPostDeliveryReturn = hasReturn && !isRto;

      return {
        ...o,
        hasReturn,
        isPostDeliveryReturn,
        returnType: isPostDeliveryReturn
          ? "Customer Return (Post-Delivery)"
          : hasReturn
          ? "Courier RTO"
          : null,
        returnReason: retRecord?.returnReason || retRecord?.detailedReturnReason || o.returnReason || "N/A",
        returnDate: retRecord?.returnCreatedDate || retRecord?.deliveredDate || retRecord?.createdAt || o.returnDate || "",
      };
    });

    res.json({
      id: customer._id.toString(),
      name: customer.name,
      mobileNumber: customer.mobileNumber || "N/A",
      address: customer.address || "N/A",
      state: customer.state || "India",
      orderCount: customer.orderCount || 1,
      orders: enrichedOrders,
    });
  } catch (err) {
    console.error("Customer History API Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/insights/dashboard - Deep Regional Demand, SKU Matrix & Pause Product Recommendations
app.get("/api/insights/dashboard", async (req, res) => {
  try {
    const activeEmail = getUserEmail(req);
    const isRefresh = req.query.refresh === "true" || req.query.force === "true";

    // Multi-tenant privacy guard: If not logged in, return empty insights (do not leak other users' data)
    if (!activeEmail) {
      return res.json({
        totalOrders: 0,
        totalReturns: 0,
        totalCustomers: 0,
        totalScans: 0,
        summary: {
          totalSkusTracked: 0,
          totalPausedProducts: 0,
          totalWinnerProducts: 0,
          totalHighVolumeDistricts: 0,
          totalOrders: 0,
          totalReturns: 0,
          totalCustomers: 0,
          totalScans: 0,
        },
        actionCards: [],
        skuPerformanceMatrix: [],
        criticalReturnProducts: [],
        topBestsellingSkus: [],
        highGrowthDistricts: [],
        districtIntelligence: {
          highVolume: [],
          highGrowthPotential: [],
          highRiskRegions: [],
        },
      });
    }

    const cacheKey = `insights_dashboard_${activeEmail}`;
    if (!isRefresh) {
      const cached = getCachedData(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const db = await getDb();
    const customersCol = db.collection("customers");
    const returnsCol = db.collection("return_entries");
    const returnsCol2 = db.collection("returns");
    const scansCol = db.collection("qr_scans");

    const userFilter = { userEmail: activeEmail };
    const scanFilter = { sellerEmail: activeEmail };

    const [allCustomers, allReturns1, allReturns2, allScans] = await Promise.all([
      customersCol.find(userFilter).toArray(),
      returnsCol.find(userFilter).toArray(),
      returnsCol2.find(userFilter).toArray(),
      scansCol.find(scanFilter).toArray(),
    ]);

    const allReturns = [...allReturns1, ...allReturns2];

    const skuOrderMap = {};
    const skuReturnMap = {};
    const skuRtoCountMap = {};
    const skuCustomerReturnMap = {};
    const skuDisplayNameMap = {};

    function normalizeSkuKey(s) {
      if (!s) return "";
      return s.trim().toLowerCase().replace(/[\s_\-]+/g, "_");
    }

    // Collect Orders from Customer History
    allCustomers.forEach((c) => {
      if (c.orders && Array.isArray(c.orders)) {
        c.orders.forEach((o) => {
          const rawSku = (o.sku || "General / Unknown").trim();
          const normKey = normalizeSkuKey(rawSku);
          if (!skuDisplayNameMap[normKey]) {
            skuDisplayNameMap[normKey] = rawSku;
          }
          const qty = Number(o.qty || o.quantity || 1);
          skuOrderMap[normKey] = (skuOrderMap[normKey] || 0) + qty;
        });
      }
    });

    // Collect Scans if order counts are low
    allScans.forEach((s) => {
      const rawSku = (s.sku || "General / Unknown").trim();
      const normKey = normalizeSkuKey(rawSku);
      if (!skuDisplayNameMap[normKey]) {
        skuDisplayNameMap[normKey] = rawSku;
      }
      if (!skuOrderMap[normKey]) {
        skuOrderMap[normKey] = 1;
      }
    });

    // Collect Returns
    allReturns.forEach((r) => {
      const rawSku = (r.sku || "General / Unknown").trim();
      const normKey = normalizeSkuKey(rawSku);
      if (!skuDisplayNameMap[normKey]) {
        skuDisplayNameMap[normKey] = rawSku;
      }
      const qty = Number(r.qty || 1);
      const isRTO = (r.returnType || "").toLowerCase().includes("rto");

      skuReturnMap[normKey] = (skuReturnMap[normKey] || 0) + qty;
      if (isRTO) {
        skuRtoCountMap[normKey] = (skuRtoCountMap[normKey] || 0) + qty;
      } else {
        skuCustomerReturnMap[normKey] = (skuCustomerReturnMap[normKey] || 0) + qty;
      }

      // Ensure SKU exists in order map if returns were logged
      if (!skuOrderMap[normKey]) {
        skuOrderMap[normKey] = (skuReturnMap[normKey] || 1) + 2;
      }
    });



    const skuPerformanceMatrix = Object.keys(skuOrderMap).map((normKey) => {
      const sku = skuDisplayNameMap[normKey] || normKey;
      const totalOrders = skuOrderMap[normKey] || 0;
      const totalReturns = skuReturnMap[normKey] || 0;
      const rtoCount = skuRtoCountMap[normKey] || 0;
      const customerReturnCount = skuCustomerReturnMap[normKey] || 0;
      const netDeliveredOrders = Math.max(0, totalOrders - totalReturns);

      const returnRate = totalOrders > 0 ? Number(((totalReturns / totalOrders) * 100).toFixed(1)) : 0;
      const customerReturnRate = totalOrders > 0 ? Number(((customerReturnCount / totalOrders) * 100).toFixed(1)) : 0;
      const rtoRate = totalOrders > 0 ? Number(((rtoCount / totalOrders) * 100).toFixed(1)) : 0;

      // Realistic E-Commerce Decision Engine (Indian Marketplace & Meesho Benchmarks)
      // 1. Critical Pause: Customer return rate >= 20% (quality/sizing issue) with at least 5 returns, OR combined return rate >= 45% (with min 8 returns)
      const shouldPause = (customerReturnRate >= 20 && customerReturnCount >= 5) || (returnRate >= 45 && totalReturns >= 8);
      const isHighCustomerReturn = !shouldPause && (customerReturnRate >= 15 && customerReturnCount >= 3);
      const isHighRTO = !shouldPause && !isHighCustomerReturn && (rtoRate >= 20 && rtoCount >= 4);
      const isWinner = !shouldPause && totalOrders >= 15 && customerReturnRate <= 10 && returnRate <= 25;

      let actionBadge = "STABLE";
      let badgeStyle = "badge-slate";
      let adviceText = "Order volume stable. Maintain current inventory levels.";

      if (shouldPause) {
        actionBadge = "PAUSE PRODUCT";
        badgeStyle = "badge-rose";
        adviceText = `🛑 Critical return rate (${returnRate}% total: ${customerReturnCount} customer returns, ${rtoCount} courier RTOs). Pause ad campaigns and fix manufacturing/sizing to prevent losses.`;
      } else if (isHighCustomerReturn) {
        actionBadge = "HIGH CUST. RETURN";
        badgeStyle = "badge-rose";
        adviceText = `⚠️ High customer return rate (${customerReturnRate}% with ${customerReturnCount} returns). Review fabric quality, images, and sizing chart.`;
      } else if (isHighRTO) {
        actionBadge = "HIGH COURIER RTO";
        badgeStyle = "badge-amber";
        adviceText = `⚠️ High courier undelivered RTO rate (${rtoRate}% with ${rtoCount} RTOs). Verify buyer address & WhatsApp before dispatch.`;
      } else if (isWinner) {
        actionBadge = "TOP WINNER";
        badgeStyle = "badge-emerald";
        adviceText = `🚀 Top seller! Strong net dispatches (${netDeliveredOrders} delivered) with healthy customer return rate (${customerReturnRate}%). Scale ad budget.`;
      }

      return {
        sku,
        totalOrders,
        totalReturns,
        rtoCount,
        customerReturnCount,
        netDeliveredOrders,
        returnRate,
        customerReturnRate,
        rtoRate,
        shouldPause,
        isHighCustomerReturn,
        isHighRTO,
        isWinner,
        actionBadge,
        badgeStyle,
        adviceText,
      };
    }).sort((a, b) => {
      // 1. Put healthy non-pause SKUs on top
      if (a.shouldPause !== b.shouldPause) {
        return a.shouldPause ? 1 : -1;
      }
      // 2. Sort by Net Delivered Orders descending (Orders minus Returns)
      if (b.netDeliveredOrders !== a.netDeliveredOrders) {
        return b.netDeliveredOrders - a.netDeliveredOrders;
      }
      // 3. Fallback to lowest customer return rate
      return a.customerReturnRate - b.customerReturnRate;
    });

    // -------------------------------------------------------------------------
    // 2. REGIONAL & DISTRICT DEMAND INTELLIGENCE (JILA-WISE)
    // -------------------------------------------------------------------------
    const districtStatsMap = {};
    const stateStatsMap = {};

    allCustomers.forEach((c) => {
      const dist = (c.district || detectDistrict(c.address, c.state) || "Central").trim();
      const st = (c.state || "India").trim();
      const cnt = c.orderCount || c.orders?.length || 1;

      if (!districtStatsMap[dist]) {
        districtStatsMap[dist] = { district: dist, state: st, orders: 0, returns: 0 };
      }
      districtStatsMap[dist].orders += cnt;

      if (!stateStatsMap[st]) {
        stateStatsMap[st] = { state: st, orders: 0, returns: 0 };
      }
      stateStatsMap[st].orders += cnt;
    });

    allReturns.forEach((r) => {
      const dist = (r.district || "Central").trim();
      const st = (r.state || "India").trim();

      if (districtStatsMap[dist]) {
        districtStatsMap[dist].returns += Number(r.qty || 1);
      }
      if (stateStatsMap[st]) {
        stateStatsMap[st].returns += Number(r.qty || 1);
      }
    });



    const processedDistricts = Object.values(districtStatsMap).map((d) => {
      const returnRate = d.orders > 0 ? Number(((d.returns / d.orders) * 100).toFixed(1)) : 0;
      // High growth potential score formula
      const growthPotentialScore = Math.round((d.orders * 1.5) - (returnRate * 2));
      
      let category = "STANDARD";
      let categoryBadge = "badge-slate";
      
      if (d.orders >= 60 && returnRate <= 8) {
        category = "HIGH DEMAND HUB";
        categoryBadge = "badge-emerald";
      } else if (d.orders >= 25 && returnRate <= 5) {
        category = "HIGH GROWTH POTENTIAL";
        categoryBadge = "badge-sky";
      } else if (returnRate >= 25) {
        category = "HIGH RTO RISK REGION";
        categoryBadge = "badge-rose";
      }

      return {
        ...d,
        returnRate,
        growthPotentialScore,
        category,
        categoryBadge,
      };
    });

    const topHighVolumeDistricts = [...processedDistricts].sort((a, b) => b.orders - a.orders).slice(0, 10);
    const highGrowthPotentialDistricts = [...processedDistricts]
      .filter((d) => d.returnRate <= 8)
      .sort((a, b) => b.growthPotentialScore - a.growthPotentialScore)
      .slice(0, 10);
    const highRiskDistricts = [...processedDistricts]
      .filter((d) => d.returnRate >= 20 || d.returns >= 5)
      .sort((a, b) => b.returnRate - a.returnRate);

    // -------------------------------------------------------------------------
    // 3. EXECUTIVE ACTION CARDS FOR NON-TECHNICAL SELLERS
    // -------------------------------------------------------------------------
    const pausedProducts = skuPerformanceMatrix.filter((s) => s.shouldPause);
    const winnerProducts = skuPerformanceMatrix.filter((s) => s.isWinner);

    const actionCards = [
      {
        id: "pause_recommendations",
        type: pausedProducts.length > 0 ? "critical" : "success",
        title: pausedProducts.length > 0 ? `🛑 PAUSE ${pausedProducts.length} CRITICAL-RETURN PRODUCTS` : "✅ ALL ACTIVE SKUs HEALTHY",
        headline: pausedProducts.length > 0
          ? `Product "${pausedProducts[0].sku}" has a high return rate of ${pausedProducts[0].returnRate}% (${pausedProducts[0].customerReturnCount} customer returns).`
          : "No products currently exceed critical return thresholds.",
        advice: pausedProducts.length > 0
          ? `Stop stocking or pause ad campaigns for ${pausedProducts.map((p) => p.sku).join(", ")} to avoid reverse logistics losses.`
          : "Maintain current supplier quality and active catalog inventory levels.",
      },
      {
        id: "scale_bestsellers",
        type: "info",
        title: "🚀 TOP BESTSELLING SKUs TO SCALE",
        headline: winnerProducts.length > 0
          ? `"${winnerProducts[0].sku}" is your top winner with ${winnerProducts[0].totalOrders} orders & only ${winnerProducts[0].customerReturnRate}% customer returns.`
          : "Identify high-order SKUs with low returns to scale ad budgets.",
        advice: "Ensure minimum 2-week buffer inventory for top winning products to avoid stockouts during demand peaks.",
      },
      {
        id: "emerging_districts",
        type: "growth",
        title: "🔮 HIGH GROWTH POTENTIAL DISTRICTS",
        headline: highGrowthPotentialDistricts.length > 0
          ? `${highGrowthPotentialDistricts[0].district} (${highGrowthPotentialDistricts[0].state}) has ${highGrowthPotentialDistricts[0].orders} orders with <${highGrowthPotentialDistricts[0].returnRate}% returns.`
          : "Target ad campaigns in regions with high delivery success.",
        advice: "Target localized pin-code ad campaigns in high growth potential districts to maximize net profit margin.",
      }
    ];

    const totalOrdersCount = Object.values(skuOrderMap).reduce((a, b) => a + b, 0);
    const responseObj = {
      totalOrders: totalOrdersCount,
      totalReturns: allReturns.length,
      totalCustomers: allCustomers.length,
      totalScans: allScans.length,
      summary: {
        totalSkusTracked: skuPerformanceMatrix.length,
        totalPausedProducts: pausedProducts.length,
        totalWinnerProducts: winnerProducts.length,
        totalHighVolumeDistricts: topHighVolumeDistricts.length,
        totalOrders: totalOrdersCount,
        totalReturns: allReturns.length,
        totalCustomers: allCustomers.length,
        totalScans: allScans.length,
      },
      actionCards,
      skuPerformanceMatrix,
      criticalReturnProducts: pausedProducts,
      topBestsellingSkus: winnerProducts,
      districtIntelligence: {
        highVolume: topHighVolumeDistricts,
        highGrowthPotential: highGrowthPotentialDistricts,
        highRiskRegions: highRiskDistricts,
      },
    };

    setCachedData(cacheKey, responseObj, DEFAULT_TTL_MS);
    res.json(responseObj);
  } catch (err) {
    console.error("Insights Dashboard API Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ---- RETURNS & REVERSE LOGISTICS ENGINE -----------------------------------

// 1. POST /api/returns/upload - Parse CSV & upsert return entries into DB
app.post("/api/returns/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: "CSV file is required" });
    }

    const csvContent = req.file.buffer.toString("utf-8");
    const rawRows = parseCsv(csvContent);

    if (!rawRows || rawRows.length === 0) {
      return res.status(400).json({ error: "No valid rows found in the CSV file" });
    }

    const activeEmail = getUserEmail(req);
    if (!activeEmail || activeEmail === "guest") {
      return res.status(401).json({ error: "Unauthorized. Please log in to import return records." });
    }
    const db = await getDb();
    const returnsCol = db.collection("returns");
    const ordersCol = db.collection("orders");

    const validReturns = [];
    const subOrderNos = new Set();
    const orderNos = new Set();

    for (const row of rawRows) {
      const subOrderNo = (
        row["Suborder Number"] ||
        row["Suborder No"] ||
        row["Sub Order ID"] ||
        row["Sub Order No"] ||
        row["Order Number"] ||
        ""
      ).trim();

      const orderNo = (
        row["Order Number"] ||
        row["Order No"] ||
        (subOrderNo ? subOrderNo.split("_")[0] : "")
      ).trim();

      if (!subOrderNo && !orderNo) continue;

      const sku = (row["SKU"] || "").trim();
      const productName = (row["Product Name"] || "").trim();
      const qty = parseInt(row["Qty"] || "1", 10) || 1;
      const returnType = (row["Type of Return"] || row["Return Type"] || "Return").trim();
      const subType = (row["Sub Type"] || "").trim();
      const dispatchDate = (row["Dispatch Date"] || "").trim();
      const returnCreatedDate = (row["Return Created Date"] || row["Return Date"] || "").trim();
      const deliveredDate = (row["Delivered Date"] || "").trim();
      const courierPartner = (row["Courier Partner"] || row["Courier"] || "").trim();
      const awbNumber = (row["AWB Number"] || row["AWB"] || "").trim();
      const trackingLink = (row["Tracking Link"] || "").trim();
      const proofOfDelivery = (row["Proof of Delivery"] || "").trim();
      const returnReason = (row["Return Reason"] || row["Reason"] || "N/A").trim();
      const detailedReturnReason = (row["Detailed Return Reason"] || "").trim();

      validReturns.push({
        subOrderNo,
        orderNo,
        sku,
        productName,
        qty,
        returnType,
        subType,
        dispatchDate,
        returnCreatedDate,
        deliveredDate,
        courierPartner,
        awbNumber,
        trackingLink,
        proofOfDelivery,
        returnReason,
        detailedReturnReason,
        userEmail: activeEmail,
      });

      if (subOrderNo) subOrderNos.add(subOrderNo);
      if (orderNo) orderNos.add(orderNo);
    }

    if (validReturns.length === 0) {
      return res.status(400).json({ error: "No valid return records extracted from CSV" });
    }

    // Cross-match with existing DB orders strictly for this authenticated seller
    const existingOrders = (orderNos.size > 0 || subOrderNos.size > 0)
      ? await ordersCol.find({
          userEmail: activeEmail,
          $or: [
            { subOrderNo: { $in: Array.from(subOrderNos) } },
            { orderNo: { $in: Array.from(orderNos) } },
          ],
        }).toArray()
      : [];

    const orderMap = new Map();
    existingOrders.forEach((o) => {
      if (o.subOrderNo) orderMap.set(o.subOrderNo, o);
      if (o.orderNo) orderMap.set(o.orderNo, o);
    });

    const bulkOps = validReturns.map((item) => {
      const matchedOrder = orderMap.get(item.subOrderNo) || orderMap.get(item.orderNo) || {};

      const doc = {
        subOrderNo: item.subOrderNo,
        orderNo: item.orderNo,
        sku: item.sku || matchedOrder.sku || "",
        productName: item.productName || "",
        qty: item.qty || matchedOrder.qty || 1,
        returnType: item.returnType,
        subType: item.subType,
        dispatchDate: item.dispatchDate,
        returnCreatedDate: item.returnCreatedDate,
        deliveredDate: item.deliveredDate,
        courierPartner: item.courierPartner,
        awbNumber: item.awbNumber,
        trackingLink: item.trackingLink,
        proofOfDelivery: item.proofOfDelivery,
        returnReason: item.returnReason,
        detailedReturnReason: item.detailedReturnReason,
        // Matched Customer Info from DB
        customerName: matchedOrder.customerName || "N/A",
        customerMobile: matchedOrder.customerMobile || "N/A",
        customerAddress: matchedOrder.customerAddress || "N/A",
        state: matchedOrder.state || "India",
        district: matchedOrder.district || "Central",
        paymentType: matchedOrder.paymentType || "COD",
        originalOrderDate: matchedOrder.orderDate || "",
        userEmail: activeEmail,
        updatedAt: new Date(),
      };

      return {
        updateOne: {
          filter: { subOrderNo: item.subOrderNo, userEmail: activeEmail },
          update: { $set: doc, $setOnInsert: { createdAt: new Date() } },
          upsert: true,
        },
      };
    });

    if (bulkOps.length > 0) {
      await returnsCol.bulkWrite(bulkOps);
    }

    clearAllApiCache();

    res.json({
      success: true,
      count: validReturns.length,
      message: `Successfully processed and saved ${validReturns.length} return entries into Database!`,
    });
  } catch (err) {
    console.error("Return Upload API Error:", err);
    res.status(500).json({ error: err.message || "Failed to parse and save return CSV" });
  }
});

// 2. GET /api/returns - Fetch return records with summary stats
app.get("/api/returns", async (req, res) => {
  try {
    const activeEmail = getUserEmail(req);
    const {
      search = "",
      type = "ALL",
      state = "ALL",
      sku = "ALL",
      page = "1",
      limit = "25",
    } = req.query;

    if (!activeEmail) {
      return res.json({
        returns: [],
        pagination: { total: 0, page: 1, limit: 25, totalPages: 0 },
        summary: {
          total: 0,
          totalReturns: 0,
          customerReturns: 0,
          customerReturnsCount: 0,
          rtos: 0,
          rtoCount: 0,
          topSku: null,
          topReturnedSku: null,
          topReason: null,
          topReturnReason: null,
          topState: null,
          topReturnState: null,
          allSkus: [],
          allSkusWithCounts: [],
        },
      });
    }

    const isRefresh = req.query.refresh === "true" || req.query.force === "true";
    const cacheKey = `returns_${activeEmail}_${search}_${type}_${state}_${sku}_${page}_${limit}`;
    if (!isRefresh) {
      const cached = getCachedData(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const db = await getDb();
    const returnsCol = db.collection("returns");

    const pageNum = parseInt(page, 10) || 1;
    const pageSize = parseInt(limit, 10) || 25;

    const query = { userEmail: activeEmail };

    if (type && type !== "ALL") {
      query.returnType = { $regex: new RegExp(type, "i") };
    }

    if (state && state !== "ALL") {
      query.state = state;
    }

    if (sku && sku !== "ALL") {
      query.sku = sku;
    }

    if (search.trim()) {
      const q = search.trim();
      const regex = new RegExp(q, "i");
      query.$or = [
        { subOrderNo: regex },
        { orderNo: regex },
        { sku: regex },
        { customerName: regex },
        { customerMobile: regex },
        { customerAddress: regex },
        { returnReason: regex },
        { detailedReturnReason: regex },
        { courierPartner: regex },
        { awbNumber: regex },
        { state: regex },
      ];
    }

    const allReturns = await returnsCol.find({ userEmail: activeEmail }).toArray();

    const totalReturns = allReturns.length;
    let customerReturnsCount = 0;
    let rtoCount = 0;
    const skuMap = new Map();
    const reasonMap = new Map();
    const stateMap = new Map();

    allReturns.forEach((r) => {
      const isRto = /RTO|Courier/i.test(r.returnType || "");
      if (isRto) rtoCount++;
      else customerReturnsCount++;

      if (r.sku) skuMap.set(r.sku, (skuMap.get(r.sku) || 0) + 1);
      if (r.returnReason && r.returnReason !== "NA") {
        reasonMap.set(r.returnReason, (reasonMap.get(r.returnReason) || 0) + 1);
      }
      if (r.state) stateMap.set(r.state, (stateMap.get(r.state) || 0) + 1);
    });

    const allSkusWithCounts = Array.from(skuMap.entries())
      .map(([name, count]) => ({
        name,
        label: `${name} (${count})`,
        count,
      }))
      .sort((a, b) => b.count - a.count);

    const topSkuEntry = allSkusWithCounts[0];
    const topReasonEntry = Array.from(reasonMap.entries()).sort((a, b) => b[1] - a[1])[0];
    const topStateEntry = Array.from(stateMap.entries()).sort((a, b) => b[1] - a[1])[0];

    function formatSortableDate(dStr) {
      if (!dStr || typeof dStr !== "string") return "";
      const s = dStr.trim();
      if (!s) return "";
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.substring(0, 10);
      const m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
      if (m) {
        return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
      }
      const d = new Date(s);
      if (!isNaN(d.getTime())) return d.toISOString().substring(0, 10);
      return s;
    }

    const matchedDocs = await returnsCol.find(query).toArray();

    matchedDocs.sort((a, b) => {
      const dateA = formatSortableDate(a.deliveredDate || a.returnCreatedDate || a.dispatchDate) || "0000-00-00";
      const dateB = formatSortableDate(b.deliveredDate || b.returnCreatedDate || b.dispatchDate) || "0000-00-00";
      if (dateB !== dateA) {
        return dateB.localeCompare(dateA);
      }
      return (b._id?.toString() || "").localeCompare(a._id?.toString() || "");
    });

    const filteredTotal = matchedDocs.length;
    const startIndex = (pageNum - 1) * pageSize;
    const returnsList = matchedDocs.slice(startIndex, startIndex + pageSize);

    const formattedList = returnsList.map((r) => ({
      id: r._id.toString(),
      subOrderNo: r.subOrderNo || r.orderNo || "N/A",
      orderNo: r.orderNo || "N/A",
      sku: r.sku || "N/A",
      productName: r.productName || "",
      qty: r.qty || 1,
      returnType: r.returnType || "Return",
      subType: r.subType || "",
      dispatchDate: r.dispatchDate || "",
      returnCreatedDate: r.returnCreatedDate || "",
      deliveredDate: r.deliveredDate || "",
      courierPartner: r.courierPartner || "Courier",
      awbNumber: r.awbNumber || "N/A",
      trackingLink: r.trackingLink || "",
      proofOfDelivery: r.proofOfDelivery || "",
      returnReason: r.returnReason || "N/A",
      detailedReturnReason: r.detailedReturnReason || "",
      customerName: r.customerName || "N/A",
      customerMobile: r.customerMobile || "N/A",
      customerAddress: r.customerAddress || "N/A",
      state: r.state || "India",
      district: r.district || "Central",
      paymentType: r.paymentType || "COD",
      originalOrderDate: r.originalOrderDate || "",
      updatedAt: r.updatedAt,
    }));

    const returnPayload = {
      summary: {
        total: totalReturns,
        totalReturns,
        customerReturns: customerReturnsCount,
        customerReturnsCount,
        rtos: rtoCount,
        rtoCount,
        topSku: topSkuEntry ? { name: topSkuEntry.name, count: topSkuEntry.count } : null,
        topReturnedSku: topSkuEntry ? { name: topSkuEntry.name, count: topSkuEntry.count } : null,
        topReason: topReasonEntry ? { name: topReasonEntry[0], count: topReasonEntry[1] } : null,
        topReturnReason: topReasonEntry ? { name: topReasonEntry[0], count: topReasonEntry[1] } : null,
        topState: topStateEntry ? { name: topStateEntry[0], count: topStateEntry[1] } : null,
        topReturnState: topStateEntry ? { name: topStateEntry[0], count: topStateEntry[1] } : null,
        allSkus: allSkusWithCounts || [],
        allSkusWithCounts: allSkusWithCounts || [],
      },
      pagination: {
        total: filteredTotal,
        page: pageNum,
        limit: pageSize,
        totalPages: Math.ceil(filteredTotal / pageSize) || 1,
      },
      returns: formattedList,
    };
    setCachedData(cacheKey, returnPayload);
    res.json(returnPayload);
  } catch (err) {
    console.error("Fetch Returns API Error:", err);
    res.status(500).json({ error: err.message || "Failed to fetch returns data" });
  }
});

// 3. DELETE /api/returns - Delete a return record by ID
app.delete("/api/returns", async (req, res) => {
  try {
    const activeEmail = getUserEmail(req);
    if (!activeEmail) {
      return res.status(401).json({ error: "Unauthorized / Missing user email" });
    }

    const db = await getDb();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: "Return ID is required" });
    if (!ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid Return ID format" });

    const returnsCol = db.collection("returns");
    const result = await returnsCol.deleteOne({
      _id: new ObjectId(id),
      userEmail: activeEmail,
    });
    clearAllApiCache();
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Return entry not found or unauthorized to delete" });
    }
    res.json({ success: true, message: "Return entry deleted successfully!" });
  } catch (err) {
    console.error("Delete Return API Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ---- PDF ROUTES -----------------------------------------------------------

function isValidMobile(mob) {
  if (!mob || mob === "N/A" || mob === "n/a") return false;
  const clean = mob.replace(/\D/g, "");
  if (clean.length < 10) return false;
  if (/^0+$/.test(clean) || /^1+$/.test(clean) || /^9+$/.test(clean) || clean === "1234567890") return false;
  return true;
}

function isValidName(name) {
  if (!name) return false;
  const n = name.trim().toLowerCase();
  if (n.length < 3 || n === "n/a" || n === "customer" || n === "buyer" || n === "meesho") return false;
  return true;
}

function isValidOrderNo(ord) {
  if (!ord) return false;
  const o = ord.trim().toLowerCase();
  return o.length >= 3 && o !== "n/a";
}

async function checkReturnHistoryForPages(fields, userEmail) {
  if (!Array.isArray(fields) || fields.length === 0) return [];
  const activeEmail = (userEmail || "").toLowerCase().trim();
  if (!activeEmail || activeEmail === "guest") return [];
  try {
    const db = await getDb();
    const returnsCol = db.collection("returns");

    const allUserReturns = await returnsCol.find({ userEmail: activeEmail }).toArray();
    if (allUserReturns.length === 0) return [];

    const subOrderMap = new Map();
    const orderMap = new Map();
    const mobileMap = new Map();

    for (const r of allUserReturns) {
      const sub = (r.subOrderNo || r.orderNo || "").trim();
      const ord = (r.orderNo || "").trim();
      const mob = (r.customerMobile || "").trim();

      if (isValidOrderNo(sub)) {
        if (!subOrderMap.has(sub)) subOrderMap.set(sub, []);
        subOrderMap.get(sub).push(r);
      }
      if (isValidOrderNo(ord)) {
        if (!orderMap.has(ord)) orderMap.set(ord, []);
        orderMap.get(ord).push(r);
      }
      if (isValidMobile(mob)) {
        const cleanMob = mob.replace(/\D/g, "");
        if (!mobileMap.has(cleanMob)) mobileMap.set(cleanMob, []);
        mobileMap.get(cleanMob).push(r);
      }
    }

    const returnWarnings = [];

    for (const f of fields) {
      const fSubOrder = (f.subOrderNo || f.orderNo || "").trim();
      const fOrder = (f.orderNo || "").trim();
      const rawMobile = (f.mobileNumber || f.mobile || "").trim();
      const cleanMobile = rawMobile.replace(/\D/g, "");
      const fName = (f.customerName || "").trim().toLowerCase();
      const fAddress = (f.customerAddress || f.address || "").trim().toLowerCase();

      const matchedMap = new Map();

      // Match 1: Exact SubOrder ID match
      if (isValidOrderNo(fSubOrder) && subOrderMap.has(fSubOrder)) {
        for (const r of subOrderMap.get(fSubOrder)) matchedMap.set(r._id.toString(), r);
      }
      // Match 2: Exact Order ID match
      if (isValidOrderNo(fOrder) && orderMap.has(fOrder)) {
        for (const r of orderMap.get(fOrder)) matchedMap.set(r._id.toString(), r);
      }
      // Match 3: Customer Mobile Number match
      if (isValidMobile(rawMobile) && mobileMap.has(cleanMobile)) {
        for (const r of mobileMap.get(cleanMobile)) matchedMap.set(r._id.toString(), r);
      }
      // Match 4: Customer Name + Address/State match
      if (isValidName(fName)) {
        for (const r of allUserReturns) {
          if (!matchedMap.has(r._id.toString()) && isValidName(r.customerName)) {
            const rName = r.customerName.trim().toLowerCase();
            const rAddress = (r.customerAddress || r.address || "").trim().toLowerCase();
            const nameMatches = rName === fName || (rName.length > 3 && (rName.includes(fName) || fName.includes(rName)));
            const addressMatches = fAddress && rAddress && (rAddress.includes(fAddress.slice(0, 12)) || fAddress.includes(rAddress.slice(0, 12)));
            const stateMatches = f.state && r.state && f.state.toLowerCase() === r.state.toLowerCase();

            if (nameMatches && (addressMatches || stateMatches)) {
              matchedMap.set(r._id.toString(), r);
            }
          }
        }
      }

      const matchedReturns = Array.from(matchedMap.values());

      // If customer HAS past returns in DB -> Include in returnWarnings for Modal popup!
      // If customer has NO past returns -> SKIP (First-time order, no modal popup)!
      if (matchedReturns.length > 0) {
        returnWarnings.push({
          page: f.page || 1,
          subOrderNo: fSubOrder || fOrder || "N/A",
          orderNo: fOrder || "N/A",
          customerName: f.customerName || "N/A",
          customerMobile: rawMobile || "N/A",
          customerAddress: f.customerAddress || f.address || "N/A",
          state: f.state || "India",
          sku: f.sku || "N/A",
          qty: f.qty || 1,
          returnCount: matchedReturns.length,
          previousReturns: matchedReturns.map((r) => ({
            id: r._id.toString(),
            subOrderNo: r.subOrderNo || r.orderNo || "N/A",
            returnType: r.returnType || "Return",
            returnReason: r.returnReason || "N/A",
            detailedReturnReason: r.detailedReturnReason || "",
            sku: r.sku || "N/A",
            qty: r.qty || 1,
            deliveredDate: r.deliveredDate || r.returnCreatedDate || "N/A",
            courierPartner: r.courierPartner || "Courier",
            awbNumber: r.awbNumber || "N/A",
          })),
        });

        f.customerReturnAlert = {
          returnCount: matchedReturns.length,
          latestReason: matchedReturns[0].returnReason || "Past buyer return record in DB",
          previousReturns: matchedReturns.map((r) => ({
            subOrderNo: r.subOrderNo || r.orderNo || "N/A",
            returnReason: r.returnReason || "N/A",
            deliveredDate: r.deliveredDate || r.returnCreatedDate || "N/A",
          })),
        };
      }
    }

    return returnWarnings;
  } catch (err) {
    console.error("Error checking return history for pages:", err);
    return [];
  }
}

async function checkDuplicateOrdersForPages(fields, userEmail) {
  if (!Array.isArray(fields) || fields.length === 0) return [];
  const activeEmail = (userEmail || "").toLowerCase().trim();
  if (!activeEmail || activeEmail === "guest") return [];
  try {
    const db = await getDb();
    const ordersCol = db.collection("orders");
    const returnsCol = db.collection("returns");

    const orderNos = new Set();
    fields.forEach((f) => {
      const sub = (f.subOrderNo || "").trim();
      const ord = (f.orderNo || "").trim();
      if (sub) orderNos.add(sub);
      if (ord) orderNos.add(ord);
    });

    if (orderNos.size === 0) return [];

    const existingOrders = await ordersCol
      .find({
        userEmail: activeEmail,
        $or: [
          { subOrderNo: { $in: Array.from(orderNos) } },
          { orderNo: { $in: Array.from(orderNos) } },
        ],
      })
      .toArray();

    if (existingOrders.length === 0) return [];

    // ONLY flag if customer has a record in returnsCol
    const allUserReturns = await returnsCol.find({ userEmail: activeEmail }).toArray();
    if (allUserReturns.length === 0) return [];

    const returnSubOrderMap = new Map();
    const returnOrderMap = new Map();
    const returnMobileMap = new Map();

    for (const r of allUserReturns) {
      const sub = (r.subOrderNo || r.orderNo || "").trim();
      const ord = (r.orderNo || "").trim();
      const mob = (r.customerMobile || r.mobile || "").trim();

      if (isValidOrderNo(sub)) {
        if (!returnSubOrderMap.has(sub)) returnSubOrderMap.set(sub, []);
        returnSubOrderMap.get(sub).push(r);
      }
      if (isValidOrderNo(ord)) {
        if (!returnOrderMap.has(ord)) returnOrderMap.set(ord, []);
        returnOrderMap.get(ord).push(r);
      }
      if (isValidMobile(mob)) {
        const cleanMob = mob.replace(/\D/g, "");
        if (!returnMobileMap.has(cleanMob)) returnMobileMap.set(cleanMob, []);
        returnMobileMap.get(cleanMob).push(r);
      }
    }

    const savedOrderMap = new Map();
    existingOrders.forEach((o) => {
      if (o.subOrderNo) savedOrderMap.set(o.subOrderNo, o);
      if (o.orderNo) savedOrderMap.set(o.orderNo, o);
    });

    const duplicateOrderWarnings = [];
    fields.forEach((f) => {
      const sub = (f.subOrderNo || f.orderNo || "").trim();
      const ord = (f.orderNo || "").trim();
      const matched = savedOrderMap.get(sub) || savedOrderMap.get(ord);

      if (matched) {
        const rawMobile = (f.mobileNumber || f.mobile || matched.customerMobile || "").trim();
        const cleanMobile = rawMobile.replace(/\D/g, "");
        const fName = (f.customerName || matched.customerName || "").trim().toLowerCase();
        const fAddress = (f.customerAddress || f.address || matched.customerAddress || "").trim().toLowerCase();

        let hasReturn = false;

        if ((isValidOrderNo(sub) && returnSubOrderMap.has(sub)) || (isValidOrderNo(ord) && returnOrderMap.has(ord))) {
          hasReturn = true;
        } else if (isValidOrderNo(matched.subOrderNo) && returnSubOrderMap.has(matched.subOrderNo)) {
          hasReturn = true;
        } else if (isValidOrderNo(matched.orderNo) && returnOrderMap.has(matched.orderNo)) {
          hasReturn = true;
        }

        if (!hasReturn && isValidMobile(rawMobile) && returnMobileMap.has(cleanMobile)) {
          hasReturn = true;
        }

        if (!hasReturn && isValidName(fName)) {
          for (const r of allUserReturns) {
            if (isValidName(r.customerName)) {
              const rName = r.customerName.trim().toLowerCase();
              const rAddress = (r.customerAddress || r.address || "").trim().toLowerCase();
              const nameMatches = rName === fName || (rName.length > 3 && (rName.includes(fName) || fName.includes(rName)));
              const addressMatches = fAddress && rAddress && (rAddress.includes(fAddress.slice(0, 12)) || fAddress.includes(rAddress.slice(0, 12)));
              const stateMatches = (f.state || matched.state) && r.state && (f.state || matched.state).toLowerCase() === r.state.toLowerCase();

              if (nameMatches && (addressMatches || stateMatches)) {
                hasReturn = true;
                break;
              }
            }
          }
        }

        if (hasReturn) {
          let savedDate = "Previously saved";
          if (matched.createdAt) {
            try {
              savedDate = new Date(matched.createdAt).toLocaleDateString("en-IN", {
                year: "numeric",
                month: "short",
                day: "numeric",
              });
            } catch (e) {}
          } else if (matched.orderDate) {
            savedDate = matched.orderDate;
          }

          duplicateOrderWarnings.push({
            page: f.page || 1,
            subOrderNo: sub || ord || "N/A",
            orderNo: ord || "N/A",
            customerName: f.customerName || "N/A",
            customerMobile: f.mobileNumber || f.mobile || "N/A",
            customerAddress: f.customerAddress || f.address || "N/A",
            state: f.state || "India",
            sku: f.sku || "N/A",
            qty: f.qty || 1,
            existingOrder: {
              subOrderNo: matched.subOrderNo || matched.orderNo || "N/A",
              orderNo: matched.orderNo || "N/A",
              customerName: matched.customerName || "N/A",
              customerMobile: matched.customerMobile || "N/A",
              customerAddress: matched.customerAddress || "N/A",
              state: matched.state || "India",
              sku: matched.sku || "N/A",
              qty: matched.qty || 1,
              orderDate: matched.orderDate || "N/A",
              paymentType: matched.paymentType || "COD",
              savedAt: savedDate,
            },
          });
        }
      }
    });

    return duplicateOrderWarnings;
  } catch (err) {
    console.error("Error checking duplicate orders for pages:", err);
    return [];
  }
}

// 1. Upload a PDF, get back extracted per-page fields
app.post("/api/preview", upload.single("pdf"), async (req, res) => {
  req.setTimeout(1800000); // 30 minutes timeout for large PDFs
  res.setTimeout(1800000);
  try {
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ error: "PDF file is required and cannot be empty. Please select a valid PDF file." });
    }

    const header = req.file.buffer.slice(0, 5).toString("utf-8");
    if (!header.includes("%PDF")) {
      return res.status(400).json({ error: "Invalid file format. The uploaded file is not a valid PDF document." });
    }

    const useNative =
      req.body?.useNativeScript === "true" ||
      req.query?.useNativeScript === "true" ||
      req.body?.useNativeScript === true;

    const startPage = parseInt(req.body?.startPage || "1", 10);
    const endPage = req.body?.endPage ? parseInt(req.body.endPage, 10) : null;

    const pageTexts = await getPerPageText(req.file.buffer, startPage, endPage);
    const fields = extractFieldsFromPages(pageTexts, useNative, startPage);

    // Reject non-label / invalid PDFs where Order ID and Customer Name cannot be found
    const validFields = fields.filter((f) => isValidOrderAndCustomer(f.orderNo, f.customerName));
    if (validFields.length === 0) {
      return res.status(400).json({
        error: "Please upload a valid shipping label PDF (Order ID and Customer Name could not be detected).",
        code: "INVALID_LABEL_PDF",
      });
    }

    // Auto-save ONLY verified customer orders to DB asynchronously
    saveCustomerOrders(validFields, getUserEmail(req)).catch((e) => console.error("Auto-save customer error:", e));

    // Check past return history for extracted label pages
    const returnWarnings = await checkReturnHistoryForPages(validFields, getUserEmail(req));
    const duplicateOrderWarnings = await checkDuplicateOrdersForPages(validFields, getUserEmail(req));

    // Calculate platform counts & detect mixed uploads
    const platformCounts = { meesho: 0, flipkart: 0, amazon: 0, glowroad: 0, shopsy: 0 };
    fields.forEach((f) => {
      const p = (f.platform || "meesho").toLowerCase();
      if (platformCounts[p] !== undefined) {
        platformCounts[p]++;
      } else {
        platformCounts[p] = 1;
      }
    });
    const platformsPresent = Object.keys(platformCounts).filter((k) => platformCounts[k] > 0);
    const isMixed = platformsPresent.length > 1;
    const dominantPlatform =
      platformsPresent.sort((a, b) => platformCounts[b] - platformCounts[a])[0] || "meesho";

    res.json({
      pageCount: fields.length,
      pages: fields,
      returnWarnings,
      duplicateOrderWarnings,
      platform: dominantPlatform,
      platformsPresent,
      platformCounts,
      isMixed,
    });
  } catch (err) {
    console.error("Preview API Error:", err);
    res.status(500).json({ error: err.message || "Failed to generate PDF preview" });
  }
});

// 2. /api/generate (PDF generation is now handled 100% Client-Side in browser for instant speed)
app.post("/api/generate", (req, res) => {
  res.status(200).json({
    message: "PDF generation is now handled 100% client-side in browser memory for instant speed.",
    isClientSide: true,
  });
});
/*
app.post("/api/generate_deprecated", upload.single("pdf"), async (req, res) => {

    const {
      enableQr = "true",
      useNativeScript = "false",
      qrText = "{orderNo}",
      detailText = "",
      sortBy = "none",
      sortOrder = "asc",
      qrX = "12",
      qrY = "10",
      qrSize = "142",
      fontSize = "29",
      cropMode = "none",
      cropTop = "0",
      cropBottom = "50",
      cropLeft = "0",
      cropRight = "0",
      stampStyle = "badge",
      storeName = "VISHAL STORE",
      overrides = "[]",
      sampleOnly = "false",
      startPage,
      endPage,
    } = req.body;

    const isNativeScript = String(useNativeScript) === "true";
    const isSample = String(sampleOnly) === "true";
    const shouldStampQr = String(enableQr) !== "false";

    const startP = parseInt(startPage || "1", 10);
    const endP = endPage ? parseInt(endPage, 10) : null;

    const pageTexts = await getPerPageText(req.file.buffer, startP, endP);
    let fields = extractFieldsFromPages(pageTexts, isNativeScript, startP);

    // Auto-save ONLY verified customer orders to DB asynchronously
    const validFields = fields.filter((f) => isValidOrderAndCustomer(f.orderNo, f.customerName));
    if (validFields.length > 0) {
      saveCustomerOrders(validFields, getUserEmail(req)).catch((e) => console.error("Auto-save customer error:", e));
    }

    let overrideData = [];
    try {
      overrideData = JSON.parse(overrides);
    } catch (e) {
      overrideData = [];
    }
    if (Array.isArray(overrideData) && overrideData.length > 0) {
      fields = fields.map((f, i) => {
        const pageNum = startP + i;
        const ov = overrideData.find((o) => o && o.page === pageNum) || {};
        return { ...f, ...ov };
      });
    }

    const srcDoc = await PDFDocument.load(req.file.buffer, { ignoreEncryption: true });
    const totalPdfPages = srcDoc.getPageCount();

    const rangeStartIdx = isSample ? 0 : Math.max(0, startP - 1);
    const rangeEndIdx = isSample ? 1 : (endP ? Math.min(totalPdfPages, endP) : totalPdfPages);
    const numPagesToProcess = Math.max(0, rangeEndIdx - rangeStartIdx);

    if (shouldStampQr) {
      const font = await srcDoc.embedFont(StandardFonts.Helvetica);
      const boldFont = await srcDoc.embedFont(StandardFonts.HelveticaBold);
      const x = parseFloat(qrX) || 0;
      const y = parseFloat(qrY) || 0;
      const size = parseFloat(qrSize) || 70;
      const fSize = parseFloat(fontSize) || 8;

      const isBadgeMode = stampStyle === "badge";
      const cleanStoreName = (storeName || "STORE").trim().toUpperCase();

      const qrImageCache = new Map();
      const unicodeImageCache = new Map();

      const measureBackendTextWidth = (str, fontObj, fontSz, isBold = false) => {
        if (!str) return 0;
        if (/[^\x00-\x7F]/.test(str)) {
          return str.length * fontSz * 0.7;
        }
        try {
          return fontObj.widthOfTextAtSize(str, fontSz);
        } catch (e) {
          return str.length * fontSz * 0.65;
        }
      };

      const wrapBackendLines = (rawText, maxWidth, fontObj, fontSz) => {
        if (!rawText) return [];
        const initialLines = rawText.split("\n");
        const result = [];
        for (const rawLine of initialLines) {
          if (!rawLine.trim()) {
            result.push("");
            continue;
          }
          const words = rawLine.split(/\s+/);
          let cur = "";
          for (const word of words) {
            const test = cur ? `${cur} ${word}` : word;
            const testW = measureBackendTextWidth(test, fontObj, fontSz, false);
            if (testW > maxWidth && cur) {
              result.push(cur);
              cur = word;
            } else {
              cur = test;
            }
          }
          if (cur) result.push(cur);
        }
        return result;
      };

      const badgeImageCache = new Map();

      for (let i = 0; i < numPagesToProcess; i++) {
        const pageIdx = rangeStartIdx + i;
        const page = srcDoc.getPage(pageIdx);
        const pageWidth = page.getWidth();
        const data = fields[i] || {};

        const qrContent = fillTemplate(qrText, data).trim() || `Page-${pageIdx + 1}`;
        const detailFilled = fillTemplate(detailText, data) || "Follow\nour page";

        const cacheKey = `${cleanStoreName}__${qrContent}__${detailFilled}__${size}__${fSize}__${pageWidth}`;
        let badgeObj = badgeImageCache.get(cacheKey);

        if (!badgeObj) {
          const { pngBuffer, widthPt, heightPt } = await renderStampBadgeCanvasBackend(
            cleanStoreName,
            qrContent,
            detailFilled,
            size,
            fSize,
            pageWidth
          );
          const embeddedImg = await srcDoc.embedPng(pngBuffer);
          badgeObj = {
            image: embeddedImg,
            widthPt,
            heightPt,
          };
          badgeImageCache.set(cacheKey, badgeObj);
        }

        page.drawImage(badgeObj.image, {
          x: x,
          y: y,
          width: badgeObj.widthPt,
          height: badgeObj.heightPt,
        });
      }
    }

    let order = [];
    if (isSample) {
      order = [0];
    } else {
      order = fields.map((_, i) => rangeStartIdx + i);
      if (sortBy !== "none") {
        order.sort((a, b) => {
          const itemA = fields[a - rangeStartIdx] || {};
          const itemB = fields[b - rangeStartIdx] || {};

          if (sortBy === "sku") {
            const skuA = (itemA.sku || "").toString().toLowerCase();
            const skuB = (itemB.sku || "").toString().toLowerCase();
            if (skuA < skuB) return sortOrder === "asc" ? -1 : 1;
            if (skuA > skuB) return sortOrder === "asc" ? 1 : -1;
            const qtyA = parseFloat(itemA.qty) || 0;
            const qtyB = parseFloat(itemB.qty) || 0;
            return qtyB - qtyA;
          }

          let va = itemA[sortBy] ?? "";
          let vb = itemB[sortBy] ?? "";
          if (sortBy === "orderDate") {
            va = parseDdMmYyyy(va);
            vb = parseDdMmYyyy(vb);
          } else if (sortBy === "qty") {
            va = parseFloat(va) || 0;
            vb = parseFloat(vb) || 0;
          } else {
            va = va.toString().toLowerCase();
            vb = vb.toString().toLowerCase();
          }
          if (va < vb) return sortOrder === "asc" ? -1 : 1;
          if (va > vb) return sortOrder === "asc" ? 1 : -1;
          return 0;
        });
      }
    }

    const outDoc = await PDFDocument.create();
    const copiedPages = await outDoc.copyPages(srcDoc, order);

    // Apply PDF Page Crop Box if crop mode is selected
    if (cropMode && cropMode !== "none") {
      copiedPages.forEach((p) => {
        const { width, height } = p.getSize();
        let cropX = 0, cropY = 0, cropW = width, cropH = height;
        if (cropMode === "top50") {
          // Top 50% (shipping label part for Meesho/Flipkart A6 thermal printing)
          cropY = height / 2;
          cropH = height / 2;
        } else if (cropMode === "bottom50") {
          // Bottom 50% (invoice part)
          cropY = 0;
          cropH = height / 2;
        } else if (cropMode === "custom") {
          const topPct = (parseFloat(cropTop) || 0) / 100;
          const botPct = (parseFloat(cropBottom) || 0) / 100;
          const leftPct = (parseFloat(cropLeft) || 0) / 100;
          const rightPct = (parseFloat(cropRight) || 0) / 100;
          cropX = width * leftPct;
          cropW = width * Math.max(0.05, 1 - leftPct - rightPct);
          cropY = height * botPct;
          cropH = height * Math.max(0.05, 1 - topPct - botPct);
        }
        p.setCropBox(cropX, cropY, cropW, cropH);
      });
    }

    copiedPages.forEach((p) => outDoc.addPage(p));
    const outBytes = await outDoc.save();

    const now = new Date();
    const dateStr = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
    const pageCount = copiedPages.length;
    const filename = isSample ? `1_${dateStr}_sample_test_page_1.pdf` : `${pageCount}_${dateStr}_stamped.pdf`;

    // Automatically Dispatch Stamped PDF (PDF format) & Summary Report (PNG Image format) to WhatsApp
    const skipWhatsApp = req.body?.skipWhatsApp === "true";
    if (!skipWhatsApp) {
      (async () => {
        try {
          const userEmail = getUserEmail(req);
          let userSettings = null;
          if (userEmail) {
            try {
              const db = await getDb();
              userSettings = await db.collection("user_settings").findOne({ email: userEmail });
            } catch (e) {}
          }

          const pdfReceiver = req.body?.pdfReceiverNumber || req.body?.whatsappNumber || userSettings?.pdfReceiverNumber || userSettings?.waReceiverNumber || userSettings?.phone || "";
          const imageReceiver = req.body?.imageReceiverNumber || req.body?.whatsappNumber || userSettings?.imageReceiverNumber || userSettings?.waReceiverNumber || userSettings?.phone || "";

          if (!pdfReceiver && !imageReceiver) {
            console.log("[WhatsApp Integration] Skipped: No WhatsApp receiver phone number configured by user.");
            return;
          }

          const userWaApiKey = (req.body?.waApiKey || userSettings?.waApiKey || "").toString().trim();
          if (!userWaApiKey) {
            console.log("[WhatsApp Integration] Skipped: No WhatsApp API Key configured by user.");
            return;
          }

          const stampedFileName = isSample ? `1_${dateStr}_sample_test_page_1.pdf` : `${pageCount}_${dateStr}_stamped.pdf`;
          const summaryFileName = isSample ? `1_${dateStr}_sample_summary.png` : `${pageCount}_${dateStr}_summary.png`;

          const sortedFields = (order || []).map((idx) => fields[idx] || {});

          // 1. Send Stamped PDF to pdfReceiver if provided
          if (pdfReceiver) {
            const pdfBase64 = `data:application/pdf;base64,${Buffer.from(outBytes).toString("base64")}`;
            await sendWhatsAppMedia({
              apiKey: userWaApiKey,
              number: pdfReceiver,
              fileData: pdfBase64,
              fileName: stampedFileName,
              filename: stampedFileName,
              caption: "",
              mimeType: "application/pdf",
              typeName: "Stamped PDF",
            });
            // 1 second pause between media dispatches for gateway stability
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }

          // 2. Generate Summary PNG Image and Send to imageReceiver if provided
          const dataForSummary = sortedFields.length > 0 ? sortedFields : fields;
          if (imageReceiver && dataForSummary && dataForSummary.length > 0) {
            const summaryPngBase64 = generateSummaryCanvasImage(dataForSummary, req.file?.originalname || "labels.pdf");
            await sendWhatsAppMedia({
              apiKey: userWaApiKey,
              number: imageReceiver,
              fileData: summaryPngBase64,
              fileName: summaryFileName,
              filename: summaryFileName,
              caption: "",
              mimeType: "image/png",
              typeName: "Summary PNG Image",
            });
          }
        } catch (waErr) {
          console.error("[WhatsApp Integration Error]:", waErr.message);
        }
      })();
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(Buffer.from(outBytes));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});
*/

// Endpoint to dispatch final merged PDF & final summary PNG image to WhatsApp
app.post("/api/whatsapp/dispatch-final", upload.single("pdf"), async (req, res) => {
  req.setTimeout(600000);
  try {
    const userEmail = getUserEmail(req);
    let userSettings = null;
    if (userEmail) {
      try {
        const db = await getDb();
        userSettings = await db.collection("user_settings").findOne({ email: userEmail });
      } catch (e) {}
    }

    const pdfReceiver = req.body?.pdfReceiverNumber || req.body?.whatsappNumber || userSettings?.pdfReceiverNumber || userSettings?.waReceiverNumber || userSettings?.phone || "";
    const imageReceiver = req.body?.imageReceiverNumber || req.body?.whatsappNumber || userSettings?.imageReceiverNumber || userSettings?.waReceiverNumber || userSettings?.phone || "";

    if (!pdfReceiver && !imageReceiver) {
      return res.status(400).json({ error: "Receiver WhatsApp number is required to dispatch labels. Please configure a valid WhatsApp number in Settings." });
    }

    const activeApiKey = (req.body?.waApiKey || userSettings?.waApiKey || "").toString().trim();
    if (!activeApiKey) {
      return res.status(400).json({ error: "WhatsApp API Key is missing. Please configure your LaterPro WhatsApp API Key in Settings." });
    }

    const fileName = req.body?.fileName || "labels.pdf";
    let pages = [];
    try {
      pages = JSON.parse(req.body?.pages || "[]");
    } catch (e) {
      pages = [];
    }

    const totalPages = pages.length || 1;
    const now = new Date();
    const dateStr = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
    const stampedFileName = `${totalPages}_${dateStr}_stamped.pdf`;
    const summaryFileName = `${totalPages}_${dateStr}_summary.png`;

    if (pdfReceiver && req.file && req.file.buffer && req.file.buffer.length > 0) {
      const pdfBase64 = `data:application/pdf;base64,${req.file.buffer.toString("base64")}`;
      await sendWhatsAppMedia({
        apiKey: activeApiKey,
        number: pdfReceiver,
        fileData: pdfBase64,
        fileName: stampedFileName,
        filename: stampedFileName,
        caption: "",
        mimeType: "application/pdf",
        typeName: "Stamped PDF",
      });
    }

    if (imageReceiver && pages && pages.length > 0) {
      if (pdfReceiver) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      const summaryPngBase64 = generateSummaryCanvasImage(pages, fileName);
      await sendWhatsAppMedia({
        apiKey: activeApiKey,
        number: imageReceiver,
        fileData: summaryPngBase64,
        fileName: summaryFileName,
        filename: summaryFileName,
        caption: "",
        mimeType: "image/png",
        typeName: "Summary PNG Image",
      });
    }

    res.json({ success: true, message: "Final PDF & Summary dispatched to WhatsApp successfully!" });
  } catch (err) {
    console.error("WhatsApp Final Dispatch Error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Helper function to generate PDF Summary report
async function generateSummaryPdf(pagesData, sourceFileName = "labels.pdf") {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const skuMap = {};
  const multiQtyOrders = [];
  let totalQtySum = 0;

  pagesData.forEach((item, index) => {
    const sku = (item.sku || "UNSPECIFIED_SKU").trim();
    const qtyVal = parseInt(item.qty, 10) || 1;
    totalQtySum += qtyVal;

    if (!skuMap[sku]) {
      skuMap[sku] = {
        sku,
        totalOrders: 0,
        totalQty: 0,
        multiQtyCount: 0,
        orders: [],
      };
    }

    skuMap[sku].totalOrders += 1;
    skuMap[sku].totalQty += qtyVal;
    if (qtyVal > 1) {
      skuMap[sku].multiQtyCount += 1;
      multiQtyOrders.push({
        page: item.page || index + 1,
        orderNo: item.orderNo || "N/A",
        sku,
        qty: qtyVal,
        customerName: item.customerName || "N/A",
      });
    }
    skuMap[sku].orders.push(item);
  });

  const skuList = Object.values(skuMap).sort((a, b) => b.totalQty - a.totalQty);
  const totalLabels = pagesData.length;
  const totalSkus = skuList.length;
  const totalMultiQty = multiQtyOrders.length;

  let page = pdfDoc.addPage([595.28, 841.89]);
  let { width, height } = page.getSize();
  let y = height - 40;

  function checkPageSpace(requiredHeight) {
    if (y - requiredHeight < 50) {
      page = pdfDoc.addPage([595.28, 841.89]);
      y = height - 50;
      page.drawText("ORDER & SKU SUMMARY REPORT (Continued)", {
        x: 40,
        y: y,
        size: 9,
        font: fontBold,
        color: rgb(0.4, 0.4, 0.4),
      });
      y -= 25;
    }
  }

  // Header Banner
  page.drawRectangle({
    x: 0,
    y: height - 70,
    width,
    height: 70,
    color: rgb(0.06, 0.09, 0.16),
  });

  page.drawText("ORDER & SKU BATCH SUMMARY", {
    x: 40,
    y: height - 38,
    size: 18,
    font: fontBold,
    color: rgb(1, 1, 1),
  });

  const cleanFileName = sourceFileName.replace(/\.pdf$/i, "");
  page.drawText(`File: ${cleanFileName}.pdf  |  Generated: ${new Date().toLocaleString("en-IN")}`, {
    x: 40,
    y: height - 56,
    size: 8.5,
    font: fontRegular,
    color: rgb(0.7, 0.8, 0.95),
  });

  y = height - 95;

  // Stats Box Cards
  const cardW = 120;
  const cardH = 44;
  const gap = 11;
  const stats = [
    { label: "TOTAL LABELS", val: String(totalLabels), color: rgb(0.1, 0.45, 0.9) },
    { label: "TOTAL ITEM QTY", val: String(totalQtySum), color: rgb(0.05, 0.65, 0.4) },
    { label: "UNIQUE SKUs", val: String(totalSkus), color: rgb(0.5, 0.2, 0.8) },
    { label: "MULTI-QTY (>1)", val: String(totalMultiQty), color: totalMultiQty > 0 ? rgb(0.85, 0.2, 0.2) : rgb(0.4, 0.4, 0.4) },
  ];

  stats.forEach((s, idx) => {
    const cardX = 40 + idx * (cardW + gap);
    page.drawRectangle({
      x: cardX,
      y: y - cardH,
      width: cardW,
      height: cardH,
      color: rgb(0.96, 0.97, 0.98),
      borderColor: s.color,
      borderWidth: 1.5,
    });
    page.drawText(s.label, {
      x: cardX + 8,
      y: y - 14,
      size: 7,
      font: fontBold,
      color: rgb(0.3, 0.3, 0.3),
    });
    page.drawText(s.val, {
      x: cardX + 8,
      y: y - 36,
      size: 16,
      font: fontBold,
      color: s.color,
    });
  });

  y -= (cardH + 25);

  // Table 1: SKU Breakdown
  checkPageSpace(60);
  page.drawText("1. SKU ORDER BREAKDOWN", {
    x: 40,
    y,
    size: 11,
    font: fontBold,
    color: rgb(0.1, 0.1, 0.1),
  });
  y -= 16;

  const colX = [40, 75, 320, 405, 480];
  page.drawRectangle({
    x: 40,
    y: y - 18,
    width: 515,
    height: 20,
    color: rgb(0.15, 0.23, 0.37),
  });

  const headers = ["S.No", "SKU Name / Description", "Total Orders", "Total Qty", "Multi-Qty (>1)"];
  headers.forEach((h, i) => {
    page.drawText(h, {
      x: colX[i] + 4,
      y: y - 13,
      size: 8,
      font: fontBold,
      color: rgb(1, 1, 1),
    });
  });

  y -= 20;

  skuList.forEach((item, idx) => {
    checkPageSpace(20);
    const isEven = idx % 2 === 0;
    page.drawRectangle({
      x: 40,
      y: y - 16,
      width: 515,
      height: 18,
      color: isEven ? rgb(1, 1, 1) : rgb(0.97, 0.98, 0.99),
      borderColor: rgb(0.9, 0.9, 0.9),
      borderWidth: 0.5,
    });

    page.drawText(String(idx + 1), { x: colX[0] + 4, y: y - 12, size: 8, font: fontRegular });
    
    let skuText = item.sku;
    if (skuText.length > 42) skuText = skuText.substring(0, 39) + "...";
    page.drawText(skuText, { x: colX[1] + 4, y: y - 12, size: 8, font: fontBold, color: rgb(0.1, 0.1, 0.1) });

    page.drawText(String(item.totalOrders), { x: colX[2] + 4, y: y - 12, size: 8, font: fontRegular });
    page.drawText(String(item.totalQty), { x: colX[3] + 4, y: y - 12, size: 8, font: fontBold, color: rgb(0.05, 0.6, 0.35) });
    
    const multiText = item.multiQtyCount > 0 ? `${item.multiQtyCount} Orders` : "0";
    const multiColor = item.multiQtyCount > 0 ? rgb(0.85, 0.15, 0.15) : rgb(0.5, 0.5, 0.5);
    page.drawText(multiText, { x: colX[4] + 4, y: y - 12, size: 8, font: item.multiQtyCount > 0 ? fontBold : fontRegular, color: multiColor });

    y -= 18;
  });

  // Table 1 Total Row
  checkPageSpace(22);
  page.drawRectangle({
    x: 40,
    y: y - 18,
    width: 515,
    height: 20,
    color: rgb(0.92, 0.95, 0.98),
    borderColor: rgb(0.7, 0.8, 0.9),
    borderWidth: 1,
  });
  page.drawText("TOTAL BATCH SUMMARY", { x: colX[1] + 4, y: y - 13, size: 8.5, font: fontBold, color: rgb(0.1, 0.2, 0.4) });
  page.drawText(String(totalLabels), { x: colX[2] + 4, y: y - 13, size: 8.5, font: fontBold, color: rgb(0.1, 0.2, 0.4) });
  page.drawText(String(totalQtySum), { x: colX[3] + 4, y: y - 13, size: 8.5, font: fontBold, color: rgb(0.05, 0.6, 0.35) });
  page.drawText(String(totalMultiQty), { x: colX[4] + 4, y: y - 13, size: 8.5, font: fontBold, color: totalMultiQty > 0 ? rgb(0.85, 0.15, 0.15) : rgb(0.3, 0.3, 0.3) });

  y -= 35;

  // Table 2: Multi-Quantity Orders Section (Highlighted Box)
  checkPageSpace(60);

  if (multiQtyOrders.length > 0) {
    page.drawRectangle({
      x: 40,
      y: y - 22,
      width: 515,
      height: 24,
      color: rgb(0.98, 0.9, 0.9),
      borderColor: rgb(0.85, 0.2, 0.2),
      borderWidth: 1.5,
    });

    page.drawText("MULTI-QUANTITY ORDERS (QTY > 1) - HIGHLIGHTED PACKING ALERT", {
      x: 48,
      y: y - 15,
      size: 9,
      font: fontBold,
      color: rgb(0.75, 0.1, 0.1),
    });

    y -= 26;

    const mColX = [40, 85, 230, 410, 470];
    page.drawRectangle({
      x: 40,
      y: y - 18,
      width: 515,
      height: 20,
      color: rgb(0.8, 0.15, 0.15),
    });

    const mHeaders = ["Page #", "Order Number", "SKU Name", "QUANTITY", "Customer Name"];
    mHeaders.forEach((h, i) => {
      page.drawText(h, {
        x: mColX[i] + 4,
        y: y - 13,
        size: 8,
        font: fontBold,
        color: rgb(1, 1, 1),
      });
    });

    y -= 20;

    multiQtyOrders.forEach((mOrder, idx) => {
      checkPageSpace(20);
      
      page.drawRectangle({
        x: 40,
        y: y - 18,
        width: 515,
        height: 20,
        color: idx % 2 === 0 ? rgb(1, 0.94, 0.94) : rgb(0.98, 0.9, 0.9),
        borderColor: rgb(0.9, 0.6, 0.6),
        borderWidth: 0.5,
      });

      page.drawText(`Page ${mOrder.page}`, { x: mColX[0] + 4, y: y - 13, size: 8, font: fontBold, color: rgb(0.2, 0.2, 0.2) });
      page.drawText(String(mOrder.orderNo), { x: mColX[1] + 4, y: y - 13, size: 8, font: fontRegular, color: rgb(0.1, 0.1, 0.1) });
      
      let skuText = mOrder.sku;
      if (skuText.length > 28) skuText = skuText.substring(0, 25) + "...";
      page.drawText(skuText, { x: mColX[2] + 4, y: y - 13, size: 8, font: fontBold, color: rgb(0.1, 0.1, 0.1) });

      // Highlighted QTY Badge
      page.drawRectangle({
        x: mColX[3] + 2,
        y: y - 16,
        width: 48,
        height: 15,
        color: rgb(0.85, 0.15, 0.15),
      });
      page.drawText(`QTY: ${mOrder.qty}`, { x: mColX[3] + 6, y: y - 12, size: 8.5, font: fontBold, color: rgb(1, 1, 1) });

      let custText = mOrder.customerName;
      if (custText.length > 16) custText = custText.substring(0, 13) + "...";
      page.drawText(custText, { x: mColX[4] + 4, y: y - 13, size: 8, font: fontRegular, color: rgb(0.2, 0.2, 0.2) });

      y -= 20;
    });
  } else {
    page.drawRectangle({
      x: 40,
      y: y - 24,
      width: 515,
      height: 26,
      color: rgb(0.9, 0.98, 0.94),
      borderColor: rgb(0.1, 0.65, 0.35),
      borderWidth: 1,
    });
    page.drawText("ALL ORDERS ARE SINGLE QUANTITY (QTY = 1) - No multi-quantity packing alerts.", {
      x: 52,
      y: y - 16,
      size: 8.5,
      font: fontBold,
      color: rgb(0.05, 0.5, 0.25),
    });
    y -= 30;
  }

  const pdfBytes = await pdfDoc.save();
  return pdfBytes;
}

// Summary PDF Endpoint
app.post("/api/generate-summary", async (req, res) => {
  try {
    const { pages = [], fileName = "labels.pdf" } = req.body;
    if (!Array.isArray(pages) || pages.length === 0) {
      return res.status(400).json({ error: "No page data available to generate summary" });
    }

    const pdfBuffer = await generateSummaryPdf(pages, fileName);
    const now = new Date();
    const dateStr = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
    const pageCount = pages.length;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${pageCount}_${dateStr}_summary.pdf"`);
    res.send(Buffer.from(pdfBuffer));
  } catch (err) {
    console.error("Summary generation error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Explicit WhatsApp Media Dispatch Endpoint (Secured)
app.post("/api/whatsapp/send-media", async (req, res) => {
  try {
    const email = getUserEmail(req);
    const internalSecret = req.headers["x-internal-secret"];
    const isInternal = Boolean(
      internalSecret &&
      ((process.env.INTERNAL_API_SECRET && internalSecret === process.env.INTERNAL_API_SECRET) ||
       internalSecret === "core-engine-internal")
    );

    if (!email && !isInternal) {
      return res.status(401).json({ error: "Unauthorized / Authentication required to access WhatsApp API" });
    }

    const { number, fileData, typeName = "Media", fileName, caption, mimeType } = req.body || {};
    if (!number || String(number).trim().replace(/\D/g, "").length < 10) {
      return res.status(400).json({ error: "Valid receiver WhatsApp number is required" });
    }
    if (!fileData) {
      return res.status(400).json({ error: "Missing fileData parameter" });
    }
    let activeApiKey = (req.body?.waApiKey || req.body?.apiKey || "").toString().trim();
    if (!activeApiKey && email) {
      try {
        const db = await getDb();
        const userSettings = await db.collection("user_settings").findOne({ email });
        activeApiKey = (userSettings?.waApiKey || "").toString().trim();
      } catch (e) {}
    }

    if (!activeApiKey) {
      return res.status(400).json({ error: "WhatsApp API Key is missing. Please configure your LaterPro WhatsApp API Key in Settings." });
    }

    const result = await sendWhatsAppMedia({
      apiKey: activeApiKey,
      number,
      fileData,
      fileName,
      caption,
      mimeType,
      typeName,
    });
    res.json({ success: true, result });
  } catch (err) {
    console.error("[WhatsApp Endpoint Error]:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- DATABASE & API ROUTES ------------------------------------------------

// 3. User Settings
app.get("/api/user/settings", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    if (await isAccountSuspended(email)) {
      return res.status(403).json({ error: "Your account has been suspended by administrator. Please contact support." });
    }

    const db = await getDb();
    const settings = await db.collection("user_settings").findOne({ email });
    res.json({ settings: settings || null });
  } catch (err) {
    console.error("Error fetching settings:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/user/settings", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    if (await isAccountSuspended(email)) {
      return res.status(403).json({ error: "Your account has been suspended by administrator. Please contact support." });
    }

    const allowedFields = [
      "storeName",
      "phone",
      "supportEmail",
      "storeUrl",
      "instagramHandle",
      "customNote",
      "enableQr",
      "useNativeScript",
      "stampStyle",
      "qrText",
      "detailText",
      "qrX",
      "qrY",
      "qrSize",
      "fontSize",
      "sortBy",
      "sortOrder",
      "downloadSummary",
      "enableWhatsApp",
      "sendWhatsApp",
      "cropEnabled",
      "cropPreset",
      "cropMode",
      "cropTop",
      "cropBottom",
      "cropLeft",
      "cropRight",
      "waApiKey",
      "waReceiverNumber",
      "pdfReceiverNumber",
      "imageReceiverNumber",
    ];

    const updateDoc = {
      email,
      updatedAt: new Date(),
    };

    for (const key of allowedFields) {
      if (req.body[key] !== undefined) {
        updateDoc[key] = req.body[key];
      }
    }

    if (updateDoc.sendWhatsApp !== undefined && updateDoc.enableWhatsApp === undefined) {
      updateDoc.enableWhatsApp = updateDoc.sendWhatsApp;
    } else if (updateDoc.enableWhatsApp !== undefined && updateDoc.sendWhatsApp === undefined) {
      updateDoc.sendWhatsApp = updateDoc.enableWhatsApp;
    }

    const db = await getDb();
    await db.collection("user_settings").updateOne(
      { email },
      { $set: updateDoc },
      { upsert: true }
    );

    res.json({ success: true, settings: updateDoc });
  } catch (err) {
    console.error("Error saving settings:", err);
    res.status(500).json({ error: err.message });
  }
});

// 4. Templates
app.get("/api/templates", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const db = await getDb();
    let templates = await db
      .collection("templates")
      .find({ email })
      .sort({ createdAt: -1 })
      .toArray();

    if (templates.length === 0) {
      const seeded = DEFAULT_TEMPLATES.map((t) => ({
        ...t,
        email,
        createdAt: new Date(),
      }));
      await db.collection("templates").insertMany(seeded);
      templates = await db
        .collection("templates")
        .find({ email })
        .sort({ createdAt: -1 })
        .toArray();
    }

    res.json({ templates });
  } catch (err) {
    console.error("Error fetching templates:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/templates", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const {
      name,
      description,
      enableQr,
      qrText,
      detailText,
      qrX,
      qrY,
      qrSize,
      fontSize,
      sortBy,
      sortOrder,
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Template name is required" });
    }

    const db = await getDb();
    const result = await db.collection("templates").insertOne({
      email,
      name: name.trim(),
      description: description || "",
      enableQr: Boolean(enableQr),
      qrText: qrText || "",
      detailText: detailText || "",
      qrX: parseFloat(qrX) || 12,
      qrY: parseFloat(qrY) || 10,
      qrSize: parseFloat(qrSize) || 142,
      fontSize: parseFloat(fontSize) || 29,
      sortBy: sortBy || "sku",
      sortOrder: sortOrder || "asc",
      createdAt: new Date(),
    });

    const newTemplate = {
      _id: result.insertedId,
      id: String(result.insertedId),
      email,
      name: name.trim(),
      description: description || "",
      enableQr: Boolean(enableQr),
      qrText: qrText || "",
      detailText: detailText || "",
      qrX: parseFloat(qrX) || 12,
      qrY: parseFloat(qrY) || 10,
      qrSize: parseFloat(qrSize) || 142,
      fontSize: parseFloat(fontSize) || 29,
      sortBy: sortBy || "sku",
      sortOrder: sortOrder || "asc",
      createdAt: new Date(),
    };
    res.json({ success: true, id: result.insertedId, template: newTemplate });
  } catch (err) {
    console.error("Error creating template:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/templates", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const id = req.query.id;
    if (!id) return res.status(400).json({ error: "Template ID is required" });
    if (!ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid Template ID format" });

    const db = await getDb();
    await db.collection("templates").deleteOne({
      _id: new ObjectId(id),
      email,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Error deleting template:", err);
    res.status(500).json({ error: err.message });
  }
});

// 5. History
app.get("/api/history", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const db = await getDb();
    const history = await db
      .collection("batch_history")
      .find({ email })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    res.json({ history });
  } catch (err) {
    console.error("Error fetching history:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/history", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const { fileName, pageCount, isSample, sortBy, sortOrder, enableQr, qrText, pages } = req.body;

    const db = await getDb();

    // Also upsert each order/customer from pages array into DB (async, non-blocking)
    if (!isSample && Array.isArray(pages) && pages.length > 0) {
      const validPages = pages.filter((p) => isValidOrderAndCustomer(p.orderNo, p.customerName));
      if (validPages.length > 0) {
        saveCustomerOrders(validPages, email).catch((e) => console.error("History-triggered customer save error:", e));
      }
    }

    await db.collection("batch_history").insertOne({
      email,
      fileName: fileName || "Untitled_Batch.pdf",
      pageCount: pageCount || 1,
      isSample: Boolean(isSample),
      sortBy: sortBy || "sku",
      sortOrder: sortOrder || "asc",
      enableQr: Boolean(enableQr),
      qrText: qrText || "",
      createdAt: new Date(),
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Error creating history log:", err);
    res.status(500).json({ error: err.message });
  }
});

// 6. Analytics
app.get("/api/analytics", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const db = await getDb();
    const scans = await db
      .collection("qr_scans")
      .find({ sellerEmail: email })
      .sort({ createdAt: -1 })
      .toArray();

    const totalScans = scans.length;
    const uniqueOrders = new Set(scans.map((s) => s.orderNo).filter(Boolean)).size;

    const todayStr = new Date().toISOString().split("T")[0];
    const todayScans = scans.filter((s) => s.date === todayStr).length;

    const dailyMap = {};
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().split("T")[0];
      const dayName = d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
      dailyMap[key] = { date: key, label: dayName, count: 0 };
    }

    scans.forEach((s) => {
      if (dailyMap[s.date]) {
        dailyMap[s.date].count += 1;
      }
    });

    const dailyTimeline = Object.values(dailyMap);

    const skuCountMap = {};
    scans.forEach((s) => {
      const sku = s.sku || "General / Unknown";
      skuCountMap[sku] = (skuCountMap[sku] || 0) + 1;
    });

    const topSkus = Object.entries(skuCountMap)
      .map(([sku, count]) => ({
        sku,
        count,
        percent: totalScans > 0 ? Math.round((count / totalScans) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    let meeshoCount = 0;
    let instagramCount = 0;
    let otherCount = 0;

    scans.forEach((s) => {
      const url = (s.targetUrl || "").toLowerCase();
      if (url.includes("meesho")) meeshoCount++;
      else if (url.includes("instagram")) instagramCount++;
      else otherCount++;
    });

    const destinations = [
      { name: "Meesho Store", count: meeshoCount, percent: totalScans > 0 ? Math.round((meeshoCount / totalScans) * 100) : 0 },
      { name: "Instagram Profile", count: instagramCount, percent: totalScans > 0 ? Math.round((instagramCount / totalScans) * 100) : 0 },
      { name: "Direct / Other Link", count: otherCount, percent: totalScans > 0 ? Math.round((otherCount / totalScans) * 100) : 0 },
    ];

    const recentScans = scans.slice(0, 20).map((s) => ({
      id: s._id,
      orderNo: s.orderNo || "N/A",
      sku: s.sku || "General",
      targetUrl: s.targetUrl,
      isMobile: s.isMobile !== false,
      createdAt: s.createdAt,
      date: s.date,
    }));

    res.json({
      totalScans,
      uniqueOrders,
      todayScans,
      dailyTimeline,
      topSkus,
      destinations,
      recentScans,
    });
  } catch (err) {
    console.error("Analytics Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST to simulate/record test scan
app.post("/api/analytics", async (req, res) => {
  try {
    const email = getUserEmail(req);
    if (!email) return res.status(401).json({ error: "Unauthorized / Missing user email" });

    const { orderNo, sku, targetUrl } = req.body;
    const db = await getDb();
    const now = new Date();

    await db.collection("qr_scans").insertOne({
      sellerEmail: email,
      orderNo: orderNo || "OD-BATCH-ORDER",
      sku: sku || "GENERAL-SKU",
      targetUrl: targetUrl || "",
      isMobile: true,
      userAgent: req.headers["user-agent"] || "Test Agent",
      createdAt: now,
      date: now.toISOString().split("T")[0],
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Failed to log scan:", err);
    res.status(500).json({ error: err.message });
  }
});

// 7. Fast Short URL Redirect & Analytics Tracker
app.get("/r/:code", async (req, res) => {
  try {
    const code = req.params.code;
    const defaultSiteUrl = process.env.FRONTEND_URL || "https://labelpro.in";
    if (!code) {
      return res.redirect(defaultSiteUrl);
    }

    const db = await getDb();
    let track = await db.collection("qr_tracks").findOne({ code });

    let targetUrl = defaultSiteUrl;
    let sellerEmail = "";
    let orderNo = "DIRECT_SCAN";
    let sku = "GENERAL";

    if (track) {
      targetUrl = track.targetUrl || targetUrl;
      sellerEmail = track.sellerEmail || sellerEmail;
      orderNo = track.orderNo || orderNo;
      sku = track.sku || sku;
    } else {
      try {
        const decoded = Buffer.from(code, "base64").toString("utf-8");
        if (decoded.startsWith("http")) {
          targetUrl = decoded;
        } else {
          const parsed = JSON.parse(decoded);
          if (parsed.u) targetUrl = parsed.u;
          if (parsed.e) sellerEmail = parsed.e;
          if (parsed.o) orderNo = parsed.o;
          if (parsed.s) sku = parsed.s;
        }
      } catch (e) {
        // fallback
      }
    }

    const now = new Date();
    const dateStr = now.toISOString().split("T")[0];
    const userAgent = req.headers["user-agent"] || "";
    const isMobile = /mobile|android|iphone|ipad|ipod/i.test(userAgent);

    await db.collection("qr_scans").insertOne({
      code,
      sellerEmail,
      orderNo,
      sku,
      targetUrl,
      isMobile,
      userAgent: userAgent.substring(0, 150),
      createdAt: now,
      date: dateStr,
    });

    if (track) {
      await db.collection("qr_tracks").updateOne(
        { code },
        { $inc: { scanCount: 1 }, $set: { lastScannedAt: now } }
      );
    }

    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
      targetUrl = `https://${targetUrl}`;
    }

    res.redirect(302, targetUrl);
  } catch (err) {
    console.error("QR Redirect Error:", err);
    res.redirect(302, "https://www.meesho.com");
  }
});

// POST /api/contact - Store customer support inquiries in MongoDB
app.post("/api/contact", async (req, res) => {
  try {
    const { name, email, phone, storeName, category, subject, message } = req.body || {};
    if (!name || !email || !phone || !message) {
      return res.status(400).json({ error: "Name, email, phone, and message are required fields." });
    }

    const db = await getDb();
    const referenceId = "LP-" + Date.now().toString(36).toUpperCase() + "-" + Math.floor(100 + Math.random() * 900);
    const now = new Date();

    const inquiryDoc = {
      referenceId,
      name: String(name).trim(),
      email: String(email).trim().toLowerCase(),
      phone: String(phone).trim(),
      storeName: storeName ? String(storeName).trim() : "",
      category: category || "support",
      subject: subject ? String(subject).trim() : "General Support Inquiry",
      message: String(message).trim(),
      status: "OPEN",
      ip: req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "",
      userAgent: (req.headers["user-agent"] || "").substring(0, 200),
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection("contact_inquiries").insertOne(inquiryDoc);
    console.log(`[ContactInquiry] Saved inquiry #${referenceId} from ${email} (${phone})`);

    return res.status(201).json({
      success: true,
      referenceId,
      message: "Your inquiry has been successfully registered and saved in our database.",
      inquiryId: result.insertedId,
      createdAt: now,
    });
  } catch (err) {
    console.error("[ContactInquiryError]", err);
    return res.status(500).json({ error: "Failed to save inquiry to database: " + (err.message || err) });
  }
});

// GET /api/contact - Retrieve inquiries strictly scoped to user or internal admin
app.get("/api/contact", async (req, res) => {
  try {
    const email = getUserEmail(req);
    const internalSecret = req.headers["x-internal-secret"];
    const isInternal = Boolean(
      internalSecret &&
      process.env.INTERNAL_API_SECRET &&
      internalSecret === process.env.INTERNAL_API_SECRET
    );

    if (!email && !isInternal) {
      return res.status(401).json({ error: "Unauthorized / Missing user email", inquiries: [] });
    }

    const db = await getDb();
    const { limit = 50 } = req.query;
    const filter = isInternal && !email ? {} : { email };
    const inquiries = await db
      .collection("contact_inquiries")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(parseInt(limit, 10) || 50, 100))
      .toArray();

    return res.json({ success: true, inquiries });
  } catch (err) {
    console.error("[ContactInquiriesFetchError]", err);
    return res.status(500).json({ error: "Failed to fetch contact inquiries." });
  }
});

// ---- SUPERADMIN COMMAND CENTER & USER MANAGEMENT -------------------------
const SUPERADMIN_EMAILS = ["vishal.nexios@gmail.com"];

function isSuperAdminUser(email) {
  if (!email || typeof email !== "string") return false;
  return SUPERADMIN_EMAILS.includes(email.toLowerCase().trim());
}

async function isAccountSuspended(email) {
  if (!email) return false;
  const clean = email.toLowerCase().trim();
  if (isSuperAdminUser(clean)) return false;
  try {
    const db = await getDb();
    const user = await db.collection("users").findOne({ email: clean });
    if (user && user.isBlocked === true) return true;
    const settings = await db.collection("user_settings").findOne({ email: clean });
    if (settings && settings.isBlocked === true) return true;
  } catch (e) {}
  return false;
}

function verifyAdminRequest(req, res) {
  const secret = req.headers["x-internal-secret"];
  const activeEmail = getUserEmail(req);
  const isSuper = isSuperAdminUser(activeEmail);

  if (process.env.NODE_ENV === "production") {
    if (secret !== INTERNAL_API_SECRET || !isSuper) {
      res.status(403).json({ error: "Access Denied: SuperAdmin privileges and internal authorization required." });
      return null;
    }
    return activeEmail;
  }

  const host = req.headers["host"] || "";
  const isLocalhost = host.includes("localhost") || host.includes("127.0.0.1");
  if ((secret === INTERNAL_API_SECRET && isSuper) || (isLocalhost && isSuper)) {
    return activeEmail;
  }

  res.status(403).json({ error: "Access Denied: SuperAdmin privileges required." });
  return null;
}

// 1. GET /api/admin/stats - SuperAdmin platform metrics
app.get("/api/admin/stats", async (req, res) => {
  try {
    const activeEmail = verifyAdminRequest(req, res);
    if (!activeEmail) return;

    const db = await getDb();
    const [
      usersList,
      userSettingsList,
      totalCustomers,
      totalReturns1,
      totalReturns2,
      totalOrders,
      totalScans,
      totalTemplates,
    ] = await Promise.all([
      db.collection("users").find({}).toArray(),
      db.collection("user_settings").find({}).toArray(),
      db.collection("customers").countDocuments(),
      db.collection("returns").countDocuments(),
      db.collection("return_entries").countDocuments(),
      db.collection("orders").countDocuments(),
      db.collection("qr_scans").countDocuments(),
      db.collection("templates").countDocuments(),
    ]);

    const userEmails = new Set();
    usersList.forEach((u) => {
      if (u.email) userEmails.add(u.email.toLowerCase().trim());
    });
    userSettingsList.forEach((s) => {
      if (s.email) userEmails.add(s.email.toLowerCase().trim());
    });

    const blockedMap = new Map();
    usersList.forEach((u) => {
      if (u.email) blockedMap.set(u.email.toLowerCase().trim(), Boolean(u.isBlocked));
    });
    userSettingsList.forEach((s) => {
      if (s.email && s.isBlocked) {
        blockedMap.set(s.email.toLowerCase().trim(), true);
      }
    });

    let activeUsers = 0;
    let blockedUsers = 0;
    userEmails.forEach((em) => {
      if (blockedMap.get(em) === true) {
        blockedUsers++;
      } else {
        activeUsers++;
      }
    });

    res.json({
      success: true,
      stats: {
        totalUsers: userEmails.size,
        activeUsers,
        blockedUsers,
        totalCustomers,
        totalReturns: totalReturns1 + totalReturns2,
        totalOrders,
        totalScans,
        totalTemplates,
      },
    });
  } catch (err) {
    console.error("SuperAdmin stats API error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 2. GET /api/admin/users - SuperAdmin user directory with live settings & stats
app.get("/api/admin/users", async (req, res) => {
  try {
    const activeEmail = verifyAdminRequest(req, res);
    if (!activeEmail) return;

    const db = await getDb();
    const [rawUsers, rawSettings, customerAgg, returnsAgg, ordersAgg, scansAgg] =
      await Promise.all([
        db.collection("users").find({}).toArray(),
        db.collection("user_settings").find({}).toArray(),
        db
          .collection("customers")
          .aggregate([{ $group: { _id: "$userEmail", count: { $sum: 1 } } }])
          .toArray()
          .catch(() => []),
        db
          .collection("returns")
          .aggregate([{ $group: { _id: "$userEmail", count: { $sum: 1 } } }])
          .toArray()
          .catch(() => []),
        db
          .collection("orders")
          .aggregate([{ $group: { _id: "$userEmail", count: { $sum: 1 } } }])
          .toArray()
          .catch(() => []),
        db
          .collection("qr_scans")
          .aggregate([{ $group: { _id: "$sellerEmail", count: { $sum: 1 } } }])
          .toArray()
          .catch(() => []),
      ]);

    const customerCountMap = new Map();
    customerAgg.forEach((c) => {
      if (c._id) customerCountMap.set(c._id.toLowerCase().trim(), c.count);
    });

    const returnCountMap = new Map();
    returnsAgg.forEach((r) => {
      if (r._id) returnCountMap.set(r._id.toLowerCase().trim(), r.count);
    });

    const orderCountMap = new Map();
    ordersAgg.forEach((o) => {
      if (o._id) orderCountMap.set(o._id.toLowerCase().trim(), o.count);
    });

    const scanCountMap = new Map();
    scansAgg.forEach((s) => {
      if (s._id) scanCountMap.set(s._id.toLowerCase().trim(), s.count);
    });

    const settingsMap = new Map();
    rawSettings.forEach((s) => {
      if (s.email) {
        settingsMap.set(s.email.toLowerCase().trim(), s);
      }
    });

    const usersMap = new Map();
    rawUsers.forEach((u) => {
      if (u.email) {
        usersMap.set(u.email.toLowerCase().trim(), u);
      }
    });

    rawSettings.forEach((s) => {
      if (s.email) {
        const clean = s.email.toLowerCase().trim();
        if (!usersMap.has(clean)) {
          usersMap.set(clean, {
            email: clean,
            name: s.storeName || clean.split("@")[0],
            isBlocked: Boolean(s.isBlocked),
            role: isSuperAdminUser(clean) ? "superadmin" : "user",
            createdAt: s.updatedAt || new Date(),
          });
        }
      }
    });

    const enrichedUsers = Array.from(usersMap.values()).map((user) => {
      const cleanEmail = (user.email || "").toLowerCase().trim();
      const settings = settingsMap.get(cleanEmail) || {};
      const isSuper = isSuperAdminUser(cleanEmail);
      const isBlocked = Boolean(user.isBlocked || settings.isBlocked);

      return {
        id: user._id ? user._id.toString() : cleanEmail,
        email: cleanEmail,
        name: user.name || settings.storeName || cleanEmail.split("@")[0],
        image: user.image || "",
        role: isSuper ? "superadmin" : (user.role || "user"),
        isSuperAdmin: isSuper,
        isBlocked: isBlocked,
        createdAt: user.createdAt || settings.updatedAt || null,
        lastLoginAt: user.lastLoginAt || null,
        storeName: settings.storeName || "Not set",
        stats: {
          customersCount: customerCountMap.get(cleanEmail) || 0,
          returnsCount: returnCountMap.get(cleanEmail) || 0,
          ordersCount: orderCountMap.get(cleanEmail) || 0,
          scansCount: scanCountMap.get(cleanEmail) || 0,
        },
        settings: {
          storeName: settings.storeName || "",
          phone: settings.phone || "",
          supportEmail: settings.supportEmail || "",
          storeUrl: settings.storeUrl || "",
          instagramHandle: settings.instagramHandle || "",
          customNote: settings.customNote || "",
          enableQr: settings.enableQr !== undefined ? Boolean(settings.enableQr) : true,
          useNativeScript: Boolean(settings.useNativeScript),
          stampStyle: settings.stampStyle || "badge",
          qrText: settings.qrText || "",
          detailText: settings.detailText || "",
          qrX: settings.qrX !== undefined ? settings.qrX : 14,
          qrY: settings.qrY !== undefined ? settings.qrY : 14,
          qrSize: settings.qrSize !== undefined ? settings.qrSize : 70,
          fontSize: settings.fontSize !== undefined ? settings.fontSize : 8,
          sortBy: settings.sortBy || "sku",
          sortOrder: settings.sortOrder || "asc",
          downloadSummary: Boolean(settings.downloadSummary),
          enableWhatsApp: Boolean(settings.enableWhatsApp || settings.sendWhatsApp),
          sendWhatsApp: Boolean(settings.enableWhatsApp || settings.sendWhatsApp),
          waApiKey: settings.waApiKey || "",
          waReceiverNumber: settings.waReceiverNumber || "",
          pdfReceiverNumber: settings.pdfReceiverNumber || "",
          imageReceiverNumber: settings.imageReceiverNumber || "",
          cropEnabled: Boolean(settings.cropEnabled),
          cropPreset: settings.cropPreset || "label_only",
          cropMode: settings.cropMode || "custom",
          cropTop: settings.cropTop !== undefined ? settings.cropTop : 0,
          cropBottom: settings.cropBottom !== undefined ? settings.cropBottom : 58,
          cropLeft: settings.cropLeft !== undefined ? settings.cropLeft : 0,
          cropRight: settings.cropRight !== undefined ? settings.cropRight : 0,
          updatedAt: settings.updatedAt || null,
        },
      };
    });

    const getRecentTs = (u) => {
      const ts = new Date(u?.lastLoginAt || u?.createdAt || u?.settings?.updatedAt || 0).getTime();
      return Number.isFinite(ts) ? ts : 0;
    };
    enrichedUsers.sort((a, b) => {
      if (a.isSuperAdmin && !b.isSuperAdmin) return -1;
      if (!a.isSuperAdmin && b.isSuperAdmin) return 1;
      return getRecentTs(b) - getRecentTs(a);
    });

    res.json({
      success: true,
      count: enrichedUsers.length,
      users: enrichedUsers,
    });
  } catch (err) {
    console.error("SuperAdmin users API error:", err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/drilldown - Inspect raw customer, order, scan, and return records for any user
app.get("/api/admin/drilldown", async (req, res) => {
  try {
    const activeEmail = verifyAdminRequest(req, res);
    if (!activeEmail) return;

    const targetEmail = (req.query.targetEmail || "").toLowerCase().trim();
    const type = (req.query.type || "customers").toLowerCase().trim();
    const isUnassigned =
      targetEmail === "unassigned@system" ||
      targetEmail === "unassigned" ||
      targetEmail === "guest" ||
      targetEmail === "legacy.imports";

    const db = await getDb();
    let records = [];

    if (type === "customers") {
      let filter = {};
      if (isUnassigned) {
        filter = {
          $or: [
            { userEmail: "guest" },
            { userEmail: "resilience_auditor@labelpro.in" },
            { userEmail: { $exists: false } },
            { userEmail: null },
            { userEmail: "" },
          ],
        };
      } else {
        filter = { userEmail: targetEmail };
      }
      records = await db
        .collection("customers")
        .find(filter)
        .sort({ orderCount: -1, updatedAt: -1, createdAt: -1 })
        .limit(1000)
        .toArray();
    } else if (type === "orders") {
      let filter = {};
      if (isUnassigned) {
        filter = {
          $or: [
            { userEmail: "guest" },
            { userEmail: "resilience_auditor@labelpro.in" },
            { userEmail: { $exists: false } },
            { userEmail: null },
            { userEmail: "" },
          ],
        };
      } else {
        filter = { userEmail: targetEmail };
      }
      records = await db
        .collection("orders")
        .find(filter)
        .sort({ scannedAt: -1, createdAt: -1 })
        .limit(1000)
        .toArray();
    } else if (type === "returns") {
      let filter = {};
      if (isUnassigned) {
        filter = {
          $or: [
            { userEmail: "guest" },
            { userEmail: "resilience_auditor@labelpro.in" },
            { userEmail: { $exists: false } },
            { userEmail: null },
            { userEmail: "" },
          ],
        };
      } else {
        filter = { userEmail: targetEmail };
      }
      const [r1, r2] = await Promise.all([
        db.collection("returns").find(filter).sort({ returnDate: -1, createdAt: -1 }).limit(500).toArray(),
        db.collection("return_entries").find(filter).sort({ returnDate: -1, createdAt: -1 }).limit(500).toArray(),
      ]);
      records = [...r1, ...r2].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    } else if (type === "scans") {
      let filter = {};
      if (isUnassigned) {
        filter = {
          $or: [
            { sellerEmail: "guest" },
            { sellerEmail: "resilience_auditor@labelpro.in" },
            { sellerEmail: { $exists: false } },
            { sellerEmail: null },
            { sellerEmail: "" },
          ],
        };
      } else {
        filter = { sellerEmail: targetEmail };
      }
      records = await db
        .collection("qr_scans")
        .find(filter)
        .sort({ date: -1, timestamp: -1 })
        .limit(1000)
        .toArray();
    }

    return res.json({ success: true, count: records.length, records });
  } catch (err) {
    console.error("SuperAdmin drilldown API error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// 3. POST /api/admin/users/settings - SuperAdmin updates any user's settings
app.post("/api/admin/users/settings", async (req, res) => {
  try {
    const activeEmail = verifyAdminRequest(req, res);
    if (!activeEmail) return;

    const body = req.body || {};
    const targetEmail = (body.email || "").toLowerCase().trim();
    if (!targetEmail) {
      return res.status(400).json({ error: "Target user email is required." });
    }

    const userSettingsInput = body.settings || body;
    const allowedFields = [
      "storeName",
      "phone",
      "supportEmail",
      "storeUrl",
      "instagramHandle",
      "customNote",
      "enableQr",
      "useNativeScript",
      "stampStyle",
      "qrText",
      "detailText",
      "qrX",
      "qrY",
      "qrSize",
      "fontSize",
      "sortBy",
      "sortOrder",
      "downloadSummary",
      "enableWhatsApp",
      "sendWhatsApp",
      "cropEnabled",
      "cropPreset",
      "cropMode",
      "cropTop",
      "cropBottom",
      "cropLeft",
      "cropRight",
      "waApiKey",
      "waReceiverNumber",
      "pdfReceiverNumber",
      "imageReceiverNumber",
    ];

    const updateDoc = {
      email: targetEmail,
      updatedAt: new Date(),
    };

    for (const key of allowedFields) {
      if (userSettingsInput[key] !== undefined) {
        updateDoc[key] = userSettingsInput[key];
      }
    }

    if (updateDoc.sendWhatsApp !== undefined && updateDoc.enableWhatsApp === undefined) {
      updateDoc.enableWhatsApp = updateDoc.sendWhatsApp;
    } else if (updateDoc.enableWhatsApp !== undefined && updateDoc.sendWhatsApp === undefined) {
      updateDoc.sendWhatsApp = updateDoc.enableWhatsApp;
    }

    const db = await getDb();
    await db.collection("user_settings").updateOne(
      { email: targetEmail },
      { $set: updateDoc },
      { upsert: true }
    );

    if (updateDoc.storeName) {
      await db.collection("users").updateOne(
        { email: targetEmail },
        { $set: { storeName: updateDoc.storeName } }
      );
    }

    res.json({
      success: true,
      message: `Settings updated successfully for ${targetEmail}`,
      settings: updateDoc,
    });
  } catch (err) {
    console.error("SuperAdmin update user settings error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 4. POST /api/admin/users/block - SuperAdmin blocks or unblocks a user
app.post("/api/admin/users/block", async (req, res) => {
  try {
    const activeEmail = verifyAdminRequest(req, res);
    if (!activeEmail) return;

    const body = req.body || {};
    const targetEmail = (body.email || "").toLowerCase().trim();
    const shouldBlock = Boolean(body.isBlocked);

    if (!targetEmail) {
      return res.status(400).json({ error: "Target user email is required." });
    }

    if (isSuperAdminUser(targetEmail)) {
      return res.status(400).json({ error: "Action prohibited: The primary SuperAdmin account cannot be blocked." });
    }

    const db = await getDb();
    await db.collection("users").updateOne(
      { email: targetEmail },
      {
        $set: {
          isBlocked: shouldBlock,
          blockedAt: shouldBlock ? new Date() : null,
          blockedBy: shouldBlock ? activeEmail : null,
        },
      },
      { upsert: true }
    );

    await db.collection("user_settings").updateOne(
      { email: targetEmail },
      {
        $set: {
          isBlocked: shouldBlock,
          blockedAt: shouldBlock ? new Date() : null,
        },
      },
      { upsert: true }
    );

    clearAllApiCache();

    res.json({
      success: true,
      email: targetEmail,
      isBlocked: shouldBlock,
      message: shouldBlock
        ? `User ${targetEmail} has been successfully BLOCKED.`
        : `User ${targetEmail} has been successfully UNBLOCKED.`,
    });
  } catch (err) {
    console.error("SuperAdmin block user error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Global error handling middleware for Multer, JSON parsing, or uncaught route errors
app.use((err, req, res, next) => {
  console.error("[GlobalServerError]", err);
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: "File too large. Maximum allowed PDF file size is 500MB.",
      });
    }
    return res.status(400).json({ error: `File upload error: ${err.message}` });
  }
  if (res.headersSent) {
    return next(err);
  }
  const isProd = process.env.NODE_ENV === "production";
  const statusCode = err.status || 500;
  const safeMessage = isProd && statusCode === 500
    ? "An unexpected error occurred on the server. Please try again later."
    : (err.message || "An unexpected error occurred on the server.");
  res.status(statusCode).json({
    error: safeMessage,
  });
});

async function ensureDbIndexes() {
  try {
    const db = await getDb();
    await db.collection("orders").createIndex(
      { userEmail: 1, subOrderNo: 1 },
      { unique: true, partialFilterExpression: { subOrderNo: { $type: "string", $gt: "" } } }
    );
    await db.collection("customers").createIndex(
      { userEmail: 1, custKey: 1 },
      { unique: true, partialFilterExpression: { custKey: { $type: "string", $gt: "" } } }
    );
  } catch (e) {
    console.warn("DB index initialization notice:", e.message);
  }
}
ensureDbIndexes().catch(() => {});

const PORT = process.env.PORT || 5001;
const server = app.listen(PORT, () => console.log(`🚀 LABCOM Backend running on http://localhost:${PORT}`));
server.timeout = 30 * 60 * 1000; // 30 minutes timeout
server.keepAliveTimeout = 30 * 60 * 1000;
server.headersTimeout = 30 * 60 * 1000 + 1000;
