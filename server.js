const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT) || 8080;
const SITE_DIR = path.join(__dirname, "site");
const DATABASE_URL = process.env.DATABASE_URL || "";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const FROM_EMAIL = process.env.FROM_EMAIL || "frans@rztech.web.id";
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || "frans@rztech.web.id";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 30000,
    })
  : null;

// Sliding-window rate limit: max 5 audit submissions per IP per 15 minutes.
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const rateBuckets = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const entries = (rateBuckets.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (entries.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(ip, entries);
    return true;
  }
  entries.push(now);
  rateBuckets.set(ip, entries);
  return false;
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_err) {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function cleanStr(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function cleanNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

async function sendResendEmail(payload) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(`Resend HTTP ${resp.status}: ${data.message || JSON.stringify(data)}`);
  }
  return data;
}

async function insertAuditRequest(record) {
  if (!pool) {
    return null;
  }
  const sql = `
    INSERT INTO audit_requests (
      name,
      email,
      company,
      platform,
      monthly_units,
      current_monthly_usd,
      n8n_monthly_usd,
      annual_savings_usd,
      workflows_notes,
      payment_rail,
      status,
      email_sent,
      raw_snapshot
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    RETURNING id
  `;
  const values = [
    record.name,
    record.email,
    record.company,
    record.platform,
    record.monthlyUnits,
    record.currentMonthlyUsd,
    record.n8nMonthlyUsd,
    record.annualSavingsUsd,
    record.workflowsNotes,
    record.paymentRail,
    "new",
    false,
    JSON.stringify(record.rawSnapshot),
  ];
  const result = await pool.query(sql, values);
  return result.rows[0]?.id || null;
}

async function markEmailSent(rowId) {
  if (!pool || !rowId) return;
  await pool.query("UPDATE audit_requests SET email_sent = true WHERE id = $1", [rowId]);
}

async function handleAuditPost(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const code = err.message === "BODY_TOO_LARGE" ? 413 : 400;
    return sendJson(res, code, { ok: false, error: "Invalid request payload." });
  }

  // Honeypot trap for automated bots.
  if (typeof body.companyFax === "string" && body.companyFax.trim().length > 0) {
    return sendJson(res, 200, { ok: true, id: "ignored", savedToDb: false, emailed: false });
  }

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return sendJson(res, 429, {
      ok: false,
      error: "Too many audit requests from this IP. Please try again in 15 minutes or email frans@rztech.web.id directly.",
    });
  }

  const email = cleanStr(body.email, 180).toLowerCase();
  if (!isValidEmail(email)) {
    return sendJson(res, 400, { ok: false, error: "Please enter a valid work email address." });
  }

  const name = cleanStr(body.name, 120);
  const company = cleanStr(body.company, 160);
  const platform = body.platform === "make" ? "make" : "zapier";
  const monthlyUnits = Math.max(0, Math.round(cleanNum(body.monthlyUnits, 0)));
  const currentMonthlyUsd = Math.max(0, Math.round(cleanNum(body.currentMonthlyCost, 0) * 100) / 100);
  const n8nMonthlyUsd = Math.max(0, Math.round(cleanNum(body.n8nMonthlyCost, 0) * 100) / 100);
  const annualSavingsUsd = Math.round(cleanNum(body.annualSavings, 0) * 100) / 100;
  const workflowsNotes = cleanStr(body.workflowsNotes, 3000);
  const paymentRail = cleanStr(body.paymentRail, 80) || "Decide later";

  const record = {
    name,
    email,
    company,
    platform,
    monthlyUnits,
    currentMonthlyUsd,
    n8nMonthlyUsd,
    annualSavingsUsd,
    workflowsNotes,
    paymentRail,
    rawSnapshot: {
      runsPerMonth: cleanNum(body.runsPerMonth, 0),
      stepsPerRun: cleanNum(body.stepsPerRun, 1),
      aiStepsPerRun: cleanNum(body.aiStepsPerRun, 0),
      aiMultiplier: cleanNum(body.aiMultiplier, 3),
      hostingProfile: cleanStr(body.hostingProfile, 40),
      actualMonthlyBill: cleanNum(body.actualMonthlyBill, 0),
      submittedAt: new Date().toISOString(),
    },
  };

  let rowId = null;
  let savedToDb = false;
  if (pool) {
    try {
      rowId = await insertAuditRequest(record);
      savedToDb = Boolean(rowId);
    } catch (dbErr) {
      console.error("DB insert failed:", dbErr.message);
    }
  }

  let emailed = false;
  let emailError = null;
  if (RESEND_API_KEY) {
    const platformLabel = platform === "make" ? "Make.com" : "Zapier";
    const unitLabel = platform === "make" ? "credits/mo" : "tasks/mo";
    const leadSubject = `[Zap Audit] ${name || email} (${platformLabel} ~$${currentMonthlyUsd}/mo)`;
    const leadText = [
      `New 5-Minute Zap Audit Request`,
      ``,
      `Reference ID: ${rowId || "no-db"}`,
      `Name: ${name || "(not provided)"}`,
      `Email: ${email}`,
      `Company: ${company || "(not provided)"}`,
      `Preferred Payment Rail: ${paymentRail}`,
      ``,
      `Calculator Metrics:`,
      `- Platform: ${platformLabel}`,
      `- Usage: ${monthlyUnits.toLocaleString("en-US")} ${unitLabel}`,
      `- Current Monthly Cost: $${currentMonthlyUsd}/mo`,
      `- Target n8n Monthly Cost: $${n8nMonthlyUsd}/mo`,
      `- Projected Annual Savings: $${Math.max(0, annualSavingsUsd)}/yr`,
      ``,
      `Workflows & Apps:`,
      workflowsNotes || "(none provided)",
    ].join("\n");

    const leadHtml = `
      <div style="font-family: Inter, -apple-system, sans-serif; color: #0f172a; max-width: 600px;">
        <h2 style="margin: 0 0 12px 0; font-size: 18px;">New 5-Minute Zap Audit Request</h2>
        <p style="margin: 0 0 12px 0; font-size: 13px; color: #475569;">Ref ID: <code>${escapeHtml(rowId || "no-db")}</code></p>
        <table style="border-collapse: collapse; width: 100%; font-size: 13px; margin-bottom: 16px;">
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Name</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">${escapeHtml(name || "(not provided)")}</td></tr>
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Email</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">${escapeHtml(email)}</td></tr>
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Company</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">${escapeHtml(company || "(not provided)")}</td></tr>
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Payment Rail</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">${escapeHtml(paymentRail)}</td></tr>
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Platform &amp; Volume</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">${escapeHtml(platformLabel)} (${monthlyUnits.toLocaleString("en-US")} ${unitLabel})</td></tr>
          <tr><td style="padding: 6px; border: 1px solid #e2e8f0;"><strong>Current vs. n8n</strong></td><td style="padding: 6px; border: 1px solid #e2e8f0;">$${currentMonthlyUsd}/mo vs. $${n8nMonthlyUsd}/mo (Est. $${Math.max(0, annualSavingsUsd)}/yr saved)</td></tr>
        </table>
        <p style="margin: 0 0 6px 0; font-size: 13px;"><strong>Workflows &amp; Apps:</strong></p>
        <pre style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 10px; font-size: 12px; white-space: pre-wrap;">${escapeHtml(workflowsNotes || "(none provided)")}</pre>
      </div>
    `;

    const prospectSubject = "Got your 5-minute automation audit request";
    const prospectText = [
      `Hi ${name || "there"},`,
      ``,
      `Thanks for sending over your ${platformLabel} numbers. I received your request (Ref: ${rowId || "logged"}).`,
      ``,
      `Snapshot received:`,
      `- Current platform spend: ~$${currentMonthlyUsd}/mo (${monthlyUnits.toLocaleString("en-US")} ${unitLabel})`,
      `- Estimated self-hosted n8n baseline: ~$${n8nMonthlyUsd}/mo`,
      `- Estimated annual savings: ~$${Math.max(0, annualSavingsUsd)}/yr`,
      ``,
      `I will inspect node and webhook compatibility and reply personally from ${FROM_EMAIL} within 24 hours with an honest go or no-go breakdown.`,
      ``,
      `Best,`,
      `Frans`,
      `Independent Systems & Automation Engineer`,
    ].join("\n");

    const prospectHtml = `
      <div style="font-family: Inter, -apple-system, sans-serif; color: #0f172a; max-width: 580px; line-height: 1.55; font-size: 14px;">
        <p>Hi ${escapeHtml(name || "there")},</p>
        <p>Thanks for sending over your ${escapeHtml(platformLabel)} numbers. I received your audit request (Ref: <code>${escapeHtml(rowId || "logged")}</code>).</p>
        <ul style="padding-left: 18px; color: #334155;">
          <li>Current platform spend: ~$${currentMonthlyUsd}/mo (${monthlyUnits.toLocaleString("en-US")} ${unitLabel})</li>
          <li>Estimated self-hosted n8n baseline: ~$${n8nMonthlyUsd}/mo</li>
          <li>Estimated annual savings: ~$${Math.max(0, annualSavingsUsd)}/yr</li>
        </ul>
        <p>I will inspect node and webhook compatibility and reply personally from ${escapeHtml(FROM_EMAIL)} within 24 hours with an honest feasibility check and fixed-price quote if migrating makes sense.</p>
        <p>Best,<br/>Frans<br/><span style="color: #64748b; font-size: 12px;">Independent Systems &amp; Automation Engineer</span></p>
      </div>
    `;

    try {
      await sendResendEmail({
        from: `Frans Audit Intake <${FROM_EMAIL}>`,
        to: [NOTIFY_EMAIL],
        reply_to: email,
        subject: leadSubject,
        text: leadText,
        html: leadHtml,
      });

      await sendResendEmail({
        from: `Frans <${FROM_EMAIL}>`,
        to: [email],
        reply_to: FROM_EMAIL,
        subject: prospectSubject,
        text: prospectText,
        html: prospectHtml,
      });

      emailed = true;
      await markEmailSent(rowId);
    } catch (mailErr) {
      emailError = mailErr.message;
      console.error("Resend error:", mailErr.message);
    }
  }

  return sendJson(res, 201, {
    ok: true,
    id: rowId || `local-${Date.now()}`,
    savedToDb,
    emailed,
    emailConfigured: Boolean(RESEND_API_KEY),
    emailError: emailed ? null : emailError,
  });
}

function serveStatic(req, res, pathname) {
  const target = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.normalize(path.join(SITE_DIR, target));
  if (!resolved.startsWith(SITE_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(err.code === "ENOENT" ? "Not Found" : "Internal Server Error");
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/healthz") {
    let dbOk = false;
    if (pool) {
      try {
        await pool.query("SELECT 1");
        dbOk = true;
      } catch (_err) {
        dbOk = false;
      }
    }
    return sendJson(res, 200, {
      ok: true,
      db: dbOk,
      resendConfigured: Boolean(RESEND_API_KEY),
    });
  }

  if (req.method === "POST" && pathname === "/api/audit") {
    return handleAuditPost(req, res);
  }

  if (req.method === "GET" || req.method === "HEAD") {
    return serveStatic(req, res, pathname);
  }

  return sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on :${PORT} (db=${Boolean(pool)}, resend=${Boolean(RESEND_API_KEY)})`);
  });
}

module.exports = { server };
