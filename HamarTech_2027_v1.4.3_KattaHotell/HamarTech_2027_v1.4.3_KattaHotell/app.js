"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const config = require("./chatbot.config.js");

const ROOT = __dirname;
// Hosting platforms usually provide PORT and expect the app to bind to all
// interfaces. HOST can be overridden for local or specially configured hosts.
const PORT = Number(process.env.PORT || 3423);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_BYTES = 48 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 12;
const requestCounts = new Map();

// Admin sessions are held server-side. Only a random session token is stored
// in the HttpOnly cookie; the admin password is never sent back to the browser.
const ADMIN_COOKIE_NAME = "ht_admin_session";
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const adminSessions = new Map();
const adminLoginAttempts = new Map();
let chatbotEnabled = String(process.env.CHATBOT_ENABLED || "true").toLowerCase() !== "false";

// Registration storage becomes available automatically when all private
// database settings are configured. Set REGISTRATION_ENABLED=false to pause it.
let registrationPool = null;
let registrationDriverAvailable = false;
const registrationAttempts = new Map();
const DATABASE_ENV_KEYS = ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"];

function getMissingDatabaseSettings() {
  return DATABASE_ENV_KEYS.filter((key) => !String(process.env[key] || "").trim());
}

function initialiseRegistrationDatabase() {
  const missing = getMissingDatabaseSettings();
  if (missing.length) {
    console.warn("Registration database is not configured. Missing environment variable names:", missing.join(", "));
    return;
  }

  try {
    const mariadb = require("mariadb");
    registrationDriverAvailable = true;
    const port = Number(process.env.DB_PORT || 3306);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error("Invalid DB_PORT"), { code: "INVALID_DB_PORT" });
    }
    registrationPool = mariadb.createPool({
      host: String(process.env.DB_HOST).trim(),
      port,
      database: String(process.env.DB_NAME).trim(),
      user: String(process.env.DB_USER).trim(),
      password: String(process.env.DB_PASSWORD),
      connectionLimit: 3,
      connectTimeout: 10000,
      acquireTimeout: 10000,
      charset: "utf8mb4"
    });
    console.log("Registration database pool created. A live connection will be verified by /api/health.");
  } catch (error) {
    registrationPool = null;
    console.error("Registration database setup failed:", error.code || error.name || "Error");
  }
}

function classifyDatabaseError(error) {
  const code = String(error?.code || "");
  if (code === "ER_NO_SUCH_TABLE" || Number(error?.errno) === 1146) {
    return { state: "table_missing", code: "REGISTRATION_TABLE_MISSING", message: "Databasetabellen registrations mangler. Opprett tabellen med SQL-oppsettet." };
  }
  if (code === "ER_BAD_FIELD_ERROR" || Number(error?.errno) === 1054) {
    return { state: "schema_mismatch", code: "REGISTRATION_SCHEMA_MISMATCH", message: "Databasetabellen har ikke riktige kolonner. Opprett eller oppdater tabellen med SQL-oppsettet." };
  }
  if (code === "ER_ACCESS_DENIED_ERROR" || code === "ER_DBACCESS_DENIED_ERROR" || Number(error?.errno) === 1044 || Number(error?.errno) === 1045) {
    return { state: "access_denied", code: "REGISTRATION_DB_ACCESS_DENIED", message: "Databasebrukeren fikk ikke tilgang. Kontroller databasebruker og passord i KattaHotell." };
  }
  if (code === "ER_BAD_DB_ERROR" || Number(error?.errno) === 1049) {
    return { state: "database_not_found", code: "REGISTRATION_DB_NOT_FOUND", message: "Databasen ble ikke funnet. Kontroller DB_NAME i serverinnstillingene." };
  }
  if (["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "PROTOCOL_CONNECTION_LOST", "ER_SERVER_SHUTDOWN"].includes(code)) {
    return { state: "connection_failed", code: "REGISTRATION_DB_CONNECTION_FAILED", message: "Node.js får ikke kontakt med databaseserveren. Kontroller DB_HOST og DB_PORT." };
  }
  if (code === "INVALID_DB_PORT") {
    return { state: "invalid_configuration", code: "REGISTRATION_DB_CONFIG_INVALID", message: "DB_PORT må være et gyldig portnummer." };
  }
  return { state: "database_error", code: "REGISTRATION_DB_ERROR", message: "Databasen svarte med en feil. Kontroller serverloggen for feilkoden." };
}

async function inspectRegistrationDatabase() {
  if (String(process.env.REGISTRATION_ENABLED || "").toLowerCase() === "false") {
    return { ready: false, state: "disabled", code: "REGISTRATION_DISABLED", missingSettings: [] };
  }

  const missingSettings = getMissingDatabaseSettings();
  if (missingSettings.length) {
    return { ready: false, state: "missing_configuration", code: "REGISTRATION_CONFIG_MISSING", missingSettings };
  }
  if (!registrationDriverAvailable) {
    return { ready: false, state: "driver_missing", code: "REGISTRATION_DRIVER_MISSING", missingSettings: [] };
  }
  if (!registrationPool) {
    return { ready: false, state: "pool_unavailable", code: "REGISTRATION_POOL_UNAVAILABLE", missingSettings: [] };
  }

  let connection;
  try {
    connection = await registrationPool.getConnection();
    await connection.query("SELECT 1 AS database_connection_ok");
    const columns = await connection.query("SHOW COLUMNS FROM registrations");
    const availableColumns = new Set(columns.map((column) => String(column.Field || column.field || "")));
    const requiredColumns = ["full_name", "email", "selected_days", "friday_competition"];
    const missingColumns = requiredColumns.filter((column) => !availableColumns.has(column));
    if (missingColumns.length) {
      return { ready: false, state: "schema_mismatch", code: "REGISTRATION_SCHEMA_MISMATCH", missingColumns, missingSettings: [] };
    }
    return { ready: true, state: "connected", code: null, missingSettings: [] };
  } catch (error) {
    const classified = classifyDatabaseError(error);
    console.error("Registration database health check failed:", error?.code || error?.name || "DatabaseError", error?.errno || "");
    return { ready: false, state: classified.state, code: classified.code, missingSettings: [] };
  } finally {
    if (connection) connection.release();
  }
}

function allowRegistrationAttempt(req) {
  const now = Date.now();
  const address = getClientAddress(req);
  const recent = (registrationAttempts.get(address) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 5) {
    registrationAttempts.set(address, recent);
    return false;
  }
  recent.push(now);
  registrationAttempts.set(address, recent);
  if (registrationAttempts.size > 3000) {
    for (const [key, times] of registrationAttempts) {
      if (!times.some((time) => now - time < 60 * 60 * 1000)) registrationAttempts.delete(key);
    }
  }
  return true;
}

function hasSameOrigin(req) {
  const origin = req.headers.origin;
  const requestHost = String(req.headers.host || "").toLowerCase();
  if (typeof origin !== "string" || !requestHost) return false;
  try {
    return new URL(origin).host.toLowerCase() === requestHost;
  } catch {
    return false;
  }
}

async function handleRegistration(req, res) {
  if (!hasSameOrigin(req)) {
    return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
  }

  if (!allowRegistrationAttempt(req)) {
    return sendJson(res, 429, { code: "REGISTRATION_RATE_LIMIT", error: "For mange forsøk. Vent litt før du prøver igjen." });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    const status = error.message === "REQUEST_TOO_LARGE" ? 413 : 400;
    return sendJson(res, status, {
      code: status === 413 ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST",
      error: status === 413 ? "Forespørselen er for stor." : "Ugyldig forespørsel."
    });
  }

  // Honeypot field: ignore automated spam without retaining any submitted data.
  if (typeof body?.website === "string" && body.website.trim()) {
    return sendJson(res, 200, { ok: true });
  }

  const name = typeof body?.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const validDays = new Set(["monday", "tuesday", "wednesday", "thursday", "friday"]);
  const rawDays = Array.isArray(body?.days) ? body.days : [];
  const days = [...new Set(rawDays.filter((day) => typeof day === "string" && validDays.has(day)))];
  const competition = body?.competition === true;

  if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name) ||
      !email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ||
      days.length === 0 || days.length !== rawDays.length) {
    return sendJson(res, 400, {
      code: "INVALID_REGISTRATION",
      error: "Kontroller navn, e-postadresse og valgte dager."
    });
  }


  const databaseStatus = await inspectRegistrationDatabase();
  if (!databaseStatus.ready) {
    const messages = {
      REGISTRATION_DISABLED: "Påmeldingslagringen er slått av i serverinnstillingene.",
      REGISTRATION_CONFIG_MISSING: `Databaseinnstillingene mangler på serveren: ${(databaseStatus.missingSettings || []).join(", ")}.`,
      REGISTRATION_DRIVER_MISSING: "MariaDB-driveren mangler. Kjør npm install i public_html og restart Node.js-appen.",
      REGISTRATION_POOL_UNAVAILABLE: "Databasekoblingen kunne ikke opprettes. Kontroller databaseinnstillingene og serverloggen.",
      REGISTRATION_TABLE_MISSING: "Tabellen registrations mangler. Opprett den med SQL-oppsettet i database/schema.sql.",
      REGISTRATION_SCHEMA_MISMATCH: "Tabellen registrations har feil struktur. Kontroller kolonnene i database/schema.sql.",
      REGISTRATION_DB_ACCESS_DENIED: "Databasebrukeren fikk ikke tilgang. Kontroller DB_USER og DB_PASSWORD i KattaHotell.",
      REGISTRATION_DB_NOT_FOUND: "Databasen ble ikke funnet. Kontroller DB_NAME i KattaHotell.",
      REGISTRATION_DB_CONNECTION_FAILED: "Node.js får ikke kontakt med databaseserveren. Kontroller DB_HOST og DB_PORT.",
      REGISTRATION_DB_CONFIG_INVALID: "DB_PORT må være et gyldig portnummer."
    };
    return sendJson(res, 503, {
      code: databaseStatus.code || "REGISTRATION_DB_ERROR",
      error: messages[databaseStatus.code] || "Databasen er ikke klar til å ta imot påmeldinger. Kontroller /api/health og serverloggen."
    });
  }
  if (competition && !days.includes("friday")) days.push("friday");
  const dayOrder = ["monday", "tuesday", "wednesday", "thursday", "friday"];
  days.sort((a, b) => dayOrder.indexOf(a) - dayOrder.indexOf(b));

  let connection;
  try {
    connection = await registrationPool.getConnection();
    await connection.query(
      "INSERT INTO registrations (full_name, email, selected_days, friday_competition) VALUES (?, ?, ?, ?)",
      [name, email, JSON.stringify(days), competition ? 1 : 0]
    );
    return sendJson(res, 201, { ok: true, code: "REGISTRATION_RECEIVED" });
  } catch (error) {
    if (error && error.code === "ER_DUP_ENTRY") {
      return sendJson(res, 409, { code: "ALREADY_REGISTERED", error: "Denne e-postadressen er allerede registrert." });
    }
    const classified = classifyDatabaseError(error);
    console.error("Registration database error:", error?.code || error?.name || "DatabaseError", error?.errno || "");
    return sendJson(res, 503, {
      code: classified.code,
      error: classified.message
    });
  } finally {
    if (connection) connection.release();
  }
}


const publicFiles = new Set([
  "index.html", "program.html", "partnere.html", "pamelding.html", "admin.html",
  "styles.css", "language.js", "chatbot.js", "admin.js"
]);

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function getApiKey() {
  // Environment variables are preferred on a hosted server. The private
  // config file remains available for local development.
  return String(process.env.OPENAI_API_KEY || config.apiKey || "").trim();
}

function getSettings() {
  return {
    model: String(process.env.OPENAI_MODEL || config.model || "gpt-4o-mini").trim(),
    temperature: Number.isFinite(Number(config.temperature))
      ? Math.min(2, Math.max(0, Number(config.temperature))) : 0.5,
    maxOutputTokens: Number.isInteger(Number(config.maxOutputTokens))
      ? Math.min(2000, Math.max(16, Number(config.maxOutputTokens))) : 350,
    instructions: typeof config.systemPrompt === "string" && config.systemPrompt.trim()
      ? config.systemPrompt.trim()
      : "You are a helpful HamarTech event information assistant."
  };
}

function isConfigured() {
  const key = getApiKey();
  return key.length > 20 && !key.includes("PASTE_OPENAI_API_KEY_HERE");
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function isSecureRequest(req) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return Boolean(req.socket.encrypted) || forwardedProto === "https" || process.env.COOKIE_SECURE === "true";
}

function getCookieValue(req, name) {
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function getAdminSession(req) {
  const token = getCookieValue(req, ADMIN_COOKIE_NAME);
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const session = adminSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    adminSessions.delete(token);
    return null;
  }
  return { token, session };
}

function adminCookie(token, req) {
  const secure = isSecureRequest(req) ? "; Secure" : "";
  return `${ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}${secure}`;
}

function clearedAdminCookie(req) {
  const secure = isSecureRequest(req) ? "; Secure" : "";
  return `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

function requireAdmin(req, res) {
  const session = getAdminSession(req);
  if (!session) {
    sendJson(res, 401, { code: "ADMIN_AUTH_REQUIRED", error: "Du må logge inn for å åpne administrasjonen." });
    return false;
  }
  return true;
}

function allowAdminLogin(address) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const attempts = (adminLoginAttempts.get(address) || []).filter((time) => now - time < windowMs);
  if (attempts.length >= 5) {
    adminLoginAttempts.set(address, attempts);
    return false;
  }
  attempts.push(now);
  adminLoginAttempts.set(address, attempts);
  if (adminLoginAttempts.size > 3000) {
    for (const [key, times] of adminLoginAttempts) {
      if (!times.some((time) => now - time < windowMs)) adminLoginAttempts.delete(key);
    }
  }
  return true;
}

async function handleAdminLogin(req, res) {
  if (!hasSameOrigin(req)) {
    return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
  }
  const adminPassword = String(process.env.ADMIN_PASSWORD || "");
  if (adminPassword.length < 12) {
    return sendJson(res, 503, {
      code: "ADMIN_PASSWORD_NOT_CONFIGURED",
      error: "Administrasjonspassordet er ikke konfigurert. Sett ADMIN_PASSWORD (minst 12 tegn) som en privat miljøvariabel på serveren."
    });
  }
  const address = getClientAddress(req);
  if (!allowAdminLogin(address)) {
    return sendJson(res, 429, { code: "ADMIN_LOGIN_RATE_LIMIT", error: "For mange innloggingsforsøk. Vent 15 minutter før du prøver igjen." });
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { code: "INVALID_REQUEST", error: "Ugyldig innloggingsforespørsel." });
  }
  const supplied = typeof body?.password === "string" ? body.password : "";
  const expectedDigest = crypto.createHash("sha256").update(adminPassword, "utf8").digest();
  const suppliedDigest = crypto.createHash("sha256").update(supplied, "utf8").digest();
  const passwordMatches = crypto.timingSafeEqual(expectedDigest, suppliedDigest) && supplied.length > 0;
  if (!passwordMatches) {
    return sendJson(res, 401, { code: "ADMIN_LOGIN_FAILED", error: "Passordet stemmer ikke." });
  }

  adminLoginAttempts.delete(address);
  const token = crypto.randomBytes(32).toString("hex");
  adminSessions.set(token, { expiresAt: Date.now() + ADMIN_SESSION_TTL_MS });
  if (adminSessions.size > 1000) {
    for (const [key, session] of adminSessions) {
      if (session.expiresAt <= Date.now()) adminSessions.delete(key);
    }
  }
  return sendJson(res, 200, { ok: true }, { "Set-Cookie": adminCookie(token, req) });
}

async function handleAdminRegistrations(req, res, url) {
  if (!requireAdmin(req, res)) return;
  const databaseStatus = await inspectRegistrationDatabase();
  if (!databaseStatus.ready) {
    return sendJson(res, 503, {
      code: databaseStatus.code || "REGISTRATION_DB_ERROR",
      error: "Påmeldingsdatabasen er ikke tilgjengelig. Kontroller /api/health og databaseoppsettet.",
      databaseState: databaseStatus.state
    });
  }

  const search = String(url.searchParams.get("q") || "").trim().slice(0, 100);
  let connection;
  try {
    connection = await registrationPool.getConnection();
    const where = search ? " WHERE (LOCATE(LOWER(?), LOWER(full_name)) > 0 OR LOCATE(LOWER(?), LOWER(email)) > 0)" : "";
    const params = search ? [search, search] : [];
    const countRows = await connection.query(`SELECT COUNT(*) AS total FROM registrations${where}`, params);
    const competitionCountRows = await connection.query(`SELECT COUNT(*) AS total FROM registrations${where}${where ? " AND" : " WHERE"} friday_competition = 1`, params);
    const rows = await connection.query(
      `SELECT id, full_name, email, selected_days, friday_competition, created_at FROM registrations${where} ORDER BY created_at DESC, id DESC LIMIT 250`,
      params
    );
    const registrations = rows.map((row) => {
      let days = [];
      try {
        const parsed = typeof row.selected_days === "string" ? JSON.parse(row.selected_days) : row.selected_days;
        if (Array.isArray(parsed)) days = parsed.filter((day) => typeof day === "string");
      } catch { /* malformed legacy values are shown as no selected days */ }
      return {
        id: Number(row.id),
        name: String(row.full_name || ""),
        email: String(row.email || ""),
        days,
        competition: Number(row.friday_competition) === 1 || row.friday_competition === true,
        createdAt: row.created_at || null
      };
    });
    return sendJson(res, 200, {
      ok: true,
      total: Number(countRows[0]?.total || 0),
      competitionTotal: Number(competitionCountRows[0]?.total || 0),
      limit: 250,
      truncated: Number(countRows[0]?.total || 0) > 250,
      registrations
    });
  } catch (error) {
    const classified = classifyDatabaseError(error);
    console.error("Admin registration query failed:", error?.code || error?.name || "DatabaseError", error?.errno || "");
    return sendJson(res, 503, { code: classified.code, error: classified.message });
  } finally {
    if (connection) connection.release();
  }
}

function getAdminStatus() {
  return { chatbotEnabled };
}

function getClientAddress(req) {
  // Only trust X-Forwarded-For when the hosting provider's reverse proxy is
  // explicitly enabled by the server owner.
  if (process.env.TRUST_PROXY === "true") {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
      return forwarded.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

function checkRateLimit(req) {
  const now = Date.now();
  const key = getClientAddress(req);
  const current = requestCounts.get(key) || { start: now, count: 0 };

  if (now - current.start >= RATE_WINDOW_MS) {
    current.start = now;
    current.count = 0;
  }

  current.count += 1;
  requestCounts.set(key, current);

  // Keep the in-memory limiter from growing forever on a long-running server.
  if (requestCounts.size > 5000) {
    for (const [address, entry] of requestCounts) {
      if (now - entry.start >= RATE_WINDOW_MS) requestCounts.delete(address);
    }
  }
  return current.count <= RATE_LIMIT;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(new Error("REQUEST_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", reject);
  });
}

function cleanMessages(input) {
  if (!Array.isArray(input)) return null;

  const messages = input.slice(-12).map((item) => {
    if (!item || !["user", "assistant"].includes(item.role) ||
        typeof item.content !== "string") return null;

    const content = item.content.trim();
    if (!content || content.length > 1500) return null;
    return { role: item.role, content };
  });

  if (messages.some((item) => item === null)) return null;
  if (!messages.length || messages[messages.length - 1].role !== "user") return null;
  return messages;
}

function isQuotaError(apiError) {
  const code = String(apiError?.code || "").toLowerCase();
  const type = String(apiError?.type || "").toLowerCase();
  const message = String(apiError?.message || "").toLowerCase();

  if (["insufficient_quota", "billing_hard_limit_reached", "usage_limit_reached"].includes(code)) {
    return true;
  }
  if (type === "insufficient_quota") return true;

  // Do not confuse a temporary rate-limit response with an empty API balance.
  const isRateLimit = code === "rate_limit_exceeded" ||
    type === "rate_limit_error" || message.includes("rate limit");
  return !isRateLimit &&
    (message.includes("insufficient_quota") ||
     message.includes("billing") ||
     message.includes("current quota") ||
     message.includes("exceeded your quota") ||
     message.includes("usage limit"));
}

async function handleChat(req, res) {
  if (!chatbotEnabled) {
    return sendJson(res, 503, {
      code: "CHATBOT_DISABLED",
      error: "KI-chatbotten er midlertidig deaktivert av administratoren. Prøv igjen senere."
    });
  }

  if (!isConfigured()) {
    return sendJson(res, 503, {
      code: "API_KEY_MISSING",
      error: "Chatbotten mangler en API-nøkkel. Legg inn OPENAI_API_KEY på serveren, eller konfigurer chatbot.config.js."
    });
  }

  if (!checkRateLimit(req)) {
    return sendJson(res, 429, {
      code: "SITE_RATE_LIMIT",
      error: "For mange meldinger på kort tid. Vent litt og prøv igjen."
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    const status = error.message === "REQUEST_TOO_LARGE" ? 413 : 400;
    return sendJson(res, status, {
      code: status === 413 ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST",
      error: status === 413 ? "Meldingen er for stor." : "Ugyldig forespørsel."
    });
  }

  const messages = cleanMessages(body?.messages);
  if (!messages) {
    return sendJson(res, 400, {
      code: "INVALID_MESSAGES",
      error: "Meldingsformatet er ugyldig. Prøv å sende spørsmålet på nytt."
    });
  }

  const settings = getSettings();
  let apiResponse;

  try {
    apiResponse = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${getApiKey()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: settings.model,
        instructions: settings.instructions,
        input: messages,
        temperature: settings.temperature,
        max_output_tokens: settings.maxOutputTokens,
        store: false
      }),
      signal: AbortSignal.timeout(45_000)
    });
  } catch (error) {
    console.error("OpenAI connection failed:", error.name || "NetworkError");
    return sendJson(res, 502, {
      code: "AI_CONNECTION_ERROR",
      error: "Serveren klarte ikke å koble til KI-tjenesten. Kontroller serverens internettilkobling, og prøv igjen."
    });
  }

  const data = await apiResponse.json().catch(() => ({}));
  const apiError = data && data.error ? data.error : {};

  if (!apiResponse.ok) {
    // Log status and safe error identifiers only; never log the API key or
    // the user's chat content.
    console.error("OpenAI API error:", {
      status: apiResponse.status,
      code: apiError.code || "unknown",
      type: apiError.type || "unknown"
    });

    if (apiResponse.status === 401) {
      return sendJson(res, 502, {
        code: "API_KEY_REJECTED",
        error: "KI-tjenesten avviste API-nøkkelen. Kontroller at nøkkelen er riktig og aktiv."
      });
    }

    if (isQuotaError(apiError)) {
      return sendJson(res, 402, {
        code: "NO_API_CREDITS",
        error: "API-kontoen har ikke mer tilgjengelig kvote eller forbruksbudsjett. Kontroller API-bruk, betaling og eventuelle forbruksgrenser."
      });
    }

    if (apiResponse.status === 429) {
      return sendJson(res, 429, {
        code: "AI_RATE_LIMIT",
        error: "KI-tjenesten mottar for mange forespørsler akkurat nå. Vent litt og prøv igjen."
      });
    }

    if (apiResponse.status >= 500) {
      return sendJson(res, 502, {
        code: "AI_SERVICE_UNAVAILABLE",
        error: "KI-tjenesten er midlertidig utilgjengelig. Prøv igjen senere."
      });
    }

    return sendJson(res, 502, {
      code: "AI_CONFIGURATION_ERROR",
      error: "KI-tjenesten godtok ikke forespørselen. Kontroller modellnavn og chatbot-innstillinger på serveren."
    });
  }

  const reply = Array.isArray(data.output)
    ? data.output
      .flatMap((item) => Array.isArray(item.content) ? item.content : [])
      .filter((part) => part.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
      .trim()
    : "";

  if (!reply) {
    return sendJson(res, 502, {
      code: "EMPTY_AI_RESPONSE",
      error: "KI-tjenesten returnerte ikke noe tekstsvar. Prøv igjen."
    });
  }

  return sendJson(res, 200, { reply });
}

function isPublicAsset(relativePath) {
  if (!relativePath.startsWith("assets/")) return false;

  const parts = relativePath.split("/");
  if (parts.length < 2) return false;
  return parts.every((part) => part && part !== "." && part !== ".." && !part.startsWith("."));
}

function serveStatic(req, res, pathname) {
  let relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");

  try {
    relativePath = decodeURIComponent(relativePath);
  } catch {
    return sendJson(res, 400, { code: "INVALID_PATH", error: "Ugyldig filsti." });
  }

  if (relativePath.includes("\\") || relativePath.split("/").some((part) => part === "..")) {
    return sendJson(res, 403, { code: "FORBIDDEN_PATH", error: "Ikke tillatt." });
  }

  if (!publicFiles.has(relativePath) && !isPublicAsset(relativePath)) {
    return sendJson(res, 404, { code: "NOT_FOUND", error: "Filen finnes ikke." });
  }

  const filePath = path.resolve(ROOT, relativePath);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== path.join(ROOT, "index.html")) {
    return sendJson(res, 403, { code: "FORBIDDEN_PATH", error: "Ikke tillatt." });
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      return sendJson(res, 404, { code: "NOT_FOUND", error: "Filen finnes ikke." });
    }

    const extension = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": mimeTypes[extension] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...(relativePath === "admin.html" ? { "X-Robots-Tag": "noindex, nofollow, noarchive" } : {}),
      "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=3600"
    });

    if (req.method === "HEAD") return res.end();
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendJson(res, 400, { code: "INVALID_URL", error: "Ugyldig forespørsel." });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/login") {
    return handleAdminLogin(req, res);
  }

  if (url.pathname === "/api/admin/session" && req.method === "GET") {
    const authenticated = Boolean(getAdminSession(req));
    return sendJson(res, 200, { authenticated, ...(authenticated ? getAdminStatus() : {}) });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/logout") {
    if (!hasSameOrigin(req)) return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
    const current = getAdminSession(req);
    if (current) adminSessions.delete(current.token);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": clearedAdminCookie(req) });
  }

  if (url.pathname === "/api/admin/registrations" && req.method === "GET") {
    return handleAdminRegistrations(req, res, url);
  }

  if (url.pathname === "/api/admin/chatbot" && req.method === "GET") {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, getAdminStatus());
  }

  if (url.pathname === "/api/admin/chatbot" && req.method === "POST") {
    if (!hasSameOrigin(req)) return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
    if (!requireAdmin(req, res)) return;
    let body;
    try { body = await readJsonBody(req); }
    catch { return sendJson(res, 400, { code: "INVALID_REQUEST", error: "Ugyldig forespørsel." }); }
    if (typeof body?.enabled !== "boolean") {
      return sendJson(res, 400, { code: "INVALID_CHATBOT_STATE", error: "Velg om chatbotten skal være aktiv eller deaktivert." });
    }
    chatbotEnabled = body.enabled;
    console.log(`Chatbot access ${chatbotEnabled ? "enabled" : "temporarily disabled"} from admin page.`);
    return sendJson(res, 200, { ok: true, chatbotEnabled });
  }

  if (req.method === "GET" && url.pathname === "/api/chat/status") {
    return sendJson(res, 200, { enabled: chatbotEnabled });
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    const origin = req.headers.origin;
    if (origin) {
      try {
        const requestHost = String(req.headers.host || "").toLowerCase();
        if (new URL(origin).host.toLowerCase() !== requestHost) {
          return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
        }
      } catch {
        return sendJson(res, 403, { code: "ORIGIN_REJECTED", error: "Forespørselen ble avvist." });
      }
    }
    return handleChat(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/register") {
    return handleRegistration(req, res);
  }

  if (url.pathname === "/api/health" && (req.method === "GET" || req.method === "HEAD")) {
    const database = await inspectRegistrationDatabase();
    return sendJson(res, 200, {
      status: "ok",
      chatbotConfigured: isConfigured(),
      chatbotEnabled,
      registrationEnabled: database.ready,
      registrationDatabase: database.state,
      registrationError: database.code,
      missingDatabaseSettings: database.missingSettings,
      missingDatabaseColumns: database.missingColumns || [],
      model: getSettings().model
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { code: "METHOD_NOT_ALLOWED", error: "Metoden støttes ikke." });
  }

  return serveStatic(req, res, url.pathname);
});

initialiseRegistrationDatabase();

server.listen(PORT, HOST, () => {
  console.log(`HamarTech nettside kjører på ${HOST}:${PORT}`);
  console.log(isConfigured()
    ? "Chatbot API key: configured"
    : "Chatbot API key: missing — configure OPENAI_API_KEY or chatbot.config.js");
});

server.on("error", (error) => {
  console.error("Server startup/runtime error:", error.message);
  process.exitCode = 1;
});

function shutdown(signal) {
  console.log(`${signal}: lukker HamarTech-serveren ...`);
  server.close((error) => {
    if (error) {
      console.error("Server shutdown error:", error.message);
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
