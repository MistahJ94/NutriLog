const http = require("node:http")
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const postgres = require("postgres")

const PORT = Number(process.env.PORT || 3001)
const DATABASE_URL = process.env.DATABASE_URL
const CORS_ORIGINS = String(process.env.CORS_ORIGIN || "").split(",").map(value => value.trim()).filter(Boolean)
const NATIVE_CORS_ORIGINS = ["https://localhost", "http://localhost", "capacitor://localhost", "ionic://localhost"]
const PRODUCTION = process.env.NODE_ENV === "production"
const COOKIE_SECURE = process.env.COOKIE_SECURE !== "false"

if (!DATABASE_URL) {
  console.error("DATABASE_URL is required")
  process.exit(1)
}

const sql = postgres(DATABASE_URL, {
  max: Number(process.env.DB_POOL_SIZE || 10),
  idle_timeout: 20,
  connect_timeout: 10
})

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  })
  res.end(JSON.stringify(body))
}

// Connections are notified after committed writes. Clients also poll as a fallback.
const progressSubscribers = new Map()
const notifyProgressChanged = userId => {
  const clients = progressSubscribers.get(String(userId))
  if (!clients) return
  for (const res of clients) {
    try { res.write("event: changed\\ndata: {}\\n\\n".replace(/\\n/g, "\n")) }
    catch { clients.delete(res) }
  }
}

const readBody = req => new Promise((resolve, reject) => {
  let body = ""
  req.on("data", chunk => {
    body += chunk
    if (body.length > 1048576) reject(new Error("Request body too large"))
  })
  req.on("end", () => {
    try { resolve(body ? JSON.parse(body) : {}) }
    catch { reject(new Error("Invalid JSON")) }
  })
  req.on("error", reject)
})

const parseCookies = value => Object.fromEntries(
  String(value || "").split(";").map(v => v.trim()).filter(Boolean).map(v => {
    const i = v.indexOf("=")
    return [v.slice(0, i), i >= 0 ? decodeURIComponent(v.slice(i + 1)) : ""]
  })
)

const tokenHash = token => crypto.createHash("sha256").update(token).digest("hex")

const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }

const hashPassword = password => new Promise((resolve, reject) => {
  const salt = crypto.randomBytes(16)
  crypto.scrypt(password, salt, 64, SCRYPT_OPTIONS, (err, derived) => {
    if (err) return reject(err)
    resolve("scrypt$" + salt.toString("base64url") + "$" + derived.toString("base64url"))
  })
})

const verifyPassword = (password, stored) => new Promise((resolve, reject) => {
  const parts = String(stored || "").split("$")
  if (parts.length !== 3 || parts[0] !== "scrypt") return resolve(false)
  const expected = Buffer.from(parts[2], "base64url")
  crypto.scrypt(password, Buffer.from(parts[1], "base64url"), expected.length, SCRYPT_OPTIONS, (err, derived) => {
    if (err) return reject(err)
    resolve(crypto.timingSafeEqual(expected, derived))
  })
})

const sessionCookie = token =>
  "nutrilog_session=" + encodeURIComponent(token) + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000" +
  (COOKIE_SECURE ? "; Secure" : "")

const bearerToken = req => {
  const value = String(req.headers.authorization || "")
  return value.startsWith("Bearer ") ? value.slice(7).trim() : ""
}

const requestSessionToken = req => bearerToken(req) || parseCookies(req.headers.cookie).nutrilog_session || ""

const validEmail = email => typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
const validPassword = password => typeof password === "string" && password.length >= 8 && password.length <= 128
const validRole = role => role === "admin" || role === "user"
const cryptoKey = process.env.NUTRILOG_ENCRYPTION_KEY
  ? crypto.createHash("sha256").update(process.env.NUTRILOG_ENCRYPTION_KEY).digest()
  : crypto.createHash("sha256").update(DATABASE_URL + "|nutrilog-settings-v1").digest()
const encryptSecret = value => {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", cryptoKey, iv)
  const encrypted = Buffer.concat([cipher.update(String(value || ""), "utf8"), cipher.final()])
  return "v1:" + iv.toString("base64url") + ":" + cipher.getAuthTag().toString("base64url") + ":" + encrypted.toString("base64url")
}
const decryptSecret = value => {
  try {
    const [version, iv, tag, encrypted] = String(value || "").split(":")
    if (version !== "v1") return ""
    const decipher = crypto.createDecipheriv("aes-256-gcm", cryptoKey, Buffer.from(iv, "base64url"))
    decipher.setAuthTag(Buffer.from(tag, "base64url"))
    return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8")
  } catch { return "" }
}
const normalizeSmtpSettings = body => ({
  host: String(body.host || "").trim(),
  port: Number(body.port || 587),
  security: ["starttls", "ssl", "none"].includes(body.security) ? body.security : "starttls",
  username: String(body.username || "").trim(),
  password: String(body.password || ""),
  fromEmail: String(body.fromEmail || "").trim().toLowerCase(),
  fromName: String(body.fromName || "NutriLog").trim() || "NutriLog",
  publicUrl: String(body.publicUrl || "").trim().replace(/\/$/, "")
})
const smtpSettingsValid = settings =>
  settings.host.length > 0 &&
  Number.isInteger(settings.port) && settings.port >= 1 && settings.port <= 65535 &&
  validEmail(settings.fromEmail) &&
  settings.publicUrl.length > 0 && /^https?:\/\//i.test(settings.publicUrl)

const sendSmtpEmail = async (settings, to, subject, body) => {
  if (!smtpSettingsValid(settings)) throw new Error("SMTP settings are incomplete")
  const net = require("node:net"), tls = require("node:tls")
  const secure = settings.security === "ssl" || settings.port === 465
  let socket = await new Promise((resolve, reject) => {
    const s = secure
      ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host }, () => resolve(s))
      : net.createConnection({ host: settings.host, port: settings.port }, () => resolve(s))
    s.once("error", reject)
  })
  const command = (value, codes) => new Promise((resolve, reject) => {
    let buffer = ""
    const onData = chunk => {
      buffer += chunk.toString()
      const lines = buffer.split("\r\n")
      buffer = lines.pop()
      for (const line of lines) if (/^\d{3} /.test(line)) {
        const code = Number(line.slice(0, 3))
        socket.off("data", onData)
        if (!codes.includes(code)) reject(new Error("SMTP command rejected (" + code + ")"))
        else resolve()
        return
      }
    }
    socket.on("data", onData)
    socket.once("error", reject)
    socket.write(value + "\r\n")
  })
  try {
    await new Promise((resolve, reject) => {
      const onData = chunk => {
        if (/^220 /.test(chunk.toString())) { socket.off("data", onData); resolve() }
      }
      socket.on("data", onData)
      socket.once("error", reject)
    })
    await command("EHLO nutrilog", [250])
    if (!secure && settings.security === "starttls") {
      await command("STARTTLS", [220])
      socket = await new Promise((resolve, reject) => {
        const tlsSocket = tls.connect({ socket, servername: settings.host }, () => resolve(tlsSocket))
        tlsSocket.once("error", reject)
      })
      await command("EHLO nutrilog", [250])
    }
    if (settings.username) {
      await command("AUTH LOGIN", [334])
      await command(Buffer.from(settings.username).toString("base64"), [334])
      await command(Buffer.from(settings.password).toString("base64"), [235])
    }
    const formattedFrom = settings.fromName + " <" + settings.fromEmail + ">"
    await command("MAIL FROM:<" + settings.fromEmail + ">", [250])
    await command("RCPT TO:<" + to + ">", [250, 251])
    await command("DATA", [354])
    const message = "From: " + formattedFrom + "\r\nTo: " + to + "\r\nSubject: " + subject + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + body + "\r\n"
    socket.write(message.replace(/^\./gm, "..") + "\r\n.\r\n")
    await new Promise((resolve, reject) => {
      const onData = chunk => {
        if (/^250 /.test(chunk.toString())) { socket.off("data", onData); resolve() }
      }
      socket.on("data", onData)
      socket.once("error", reject)
    })
  } finally { socket.end() }
}

const sendPasswordResetEmail = async (settings, email, token) => {
  const url = settings.publicUrl + "/?reset=" + encodeURIComponent(token)
  await sendSmtpEmail(settings, email, "NutriLog password reset",
    "Someone requested a NutriLog password reset.\r\n\r\nReset your password within 30 minutes:\r\n" + url + "\r\n\r\nIf you did not request this, you can safely ignore this email.")
}
const authAttempts = new Map()
const clientIp = req => {
  const direct = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "")
  const forwarded = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim()
  return direct === "10.10.8.246" && forwarded ? forwarded : direct || "unknown"
}
const authAllowed = req => {
  const key = clientIp(req)
  const now = Date.now()
  const recent = (authAttempts.get(key) || []).filter(timestamp => now - timestamp < 15 * 60 * 1000)
  if (recent.length >= 20) { authAttempts.set(key, recent); return false }
  recent.push(now); authAttempts.set(key, recent); return true
}
const numberValue = value => Number.isFinite(Number(value)) ? Number(value) : 0

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url")
  await sql.unsafe("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')", [tokenHash(token), userId])
  return token
}

async function userFromRequest(req) {
  const token = requestSessionToken(req)
  if (!token) return null
  const rows = await sql.unsafe(
    "SELECT u.id, u.email, u.role, u.is_active, u.display_name AS display_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > NOW()",
    [tokenHash(token)]
  )
  return rows[0] ? { ...rows[0], displayName: rows[0].display_name } : null
}

async function isAdmin(user) {
  return Boolean(user && user.role === "admin")
}

async function authApi(req, res, pathname) {
  if (req.method === "GET" && pathname === "/api/health") {
    return send(res, 200, { ok: true, service: "nutrilog-api" })
  }

  if (req.method === "GET" && pathname === "/api/setup") {
    const rows = await sql.unsafe("SELECT COUNT(*)::int AS count FROM users")
    return send(res, 200, { setupRequired: Number(rows[0]?.count || 0) === 0 })
  }

  if (req.method === "GET" && pathname === "/api/auth/me") {
    return send(res, 200, { user: await userFromRequest(req) })
  }

  if (req.method === "PUT" && pathname === "/api/auth/profile") {
    const user = await userFromRequest(req)
    if (!user || !user.is_active) return send(res, 401, { error: "Authentication required" })
    const body = await readBody(req)
    if (typeof body.displayName !== "string") return send(res, 400, { error: "Display name must be text" })
    const name = body.displayName.trim()
    if (name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) return send(res, 400, { error: "Display name must be 80 characters or fewer without control characters" })
    const rows = await sql.unsafe('UPDATE users SET display_name=$1, updated_at=NOW() WHERE id=$2 RETURNING id, email, role, is_active, display_name', [name || null, user.id])
    return send(res, 200, { user: { ...rows[0], displayName: rows[0].display_name } })
  }

  if (req.method === "POST" && pathname === "/api/auth/setup") {
    if (!authAllowed(req)) return send(res, 429, { error: "Too many authentication attempts. Try again later." })
    const countRows = await sql.unsafe("SELECT COUNT(*)::int AS count FROM users")
    if (Number(countRows[0]?.count || 0) !== 0) return send(res, 409, { error: "Initial setup has already been completed" })
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    if (!validEmail(email) || !validPassword(body.password)) return send(res, 400, { error: "Valid email and password (8-128 characters) are required" })
    const passwordHash = await hashPassword(body.password)
    const user = (await sql.unsafe("INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin') RETURNING id, email, role, is_active", [email, passwordHash]))[0]
    await sql.unsafe("INSERT INTO user_goals (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [user.id])
    const token = await createSession(user.id)
    return send(res, 201, { user, token }, { "Set-Cookie": sessionCookie(token) })
  }

  if (req.method === "POST" && pathname === "/api/auth/register") {

    if (!authAllowed(req)) return send(res, 429, { error: "Too many authentication attempts. Try again later." })
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    if (!validEmail(email) || !validPassword(body.password)) return send(res, 400, { error: "Valid email and password (8-128 characters) are required" })
    const countRows = await sql.unsafe("SELECT COUNT(*)::int AS count FROM users")
    if (Number(countRows[0]?.count || 0) !== 0) return send(res, 403, { error: "Public registration is disabled. Ask an administrator to create your account." })
    const existing = await sql.unsafe("SELECT id FROM users WHERE email = $1", [email])
    if (existing.length) return send(res, 409, { error: "An account with that email already exists" })
    const passwordHash = await hashPassword(body.password)
    const user = (await sql.unsafe("INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, role", [email, passwordHash]))[0]
    await sql.unsafe("INSERT INTO user_goals (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [user.id])
    const token = await createSession(user.id)
    return send(res, 201, { user, token }, { "Set-Cookie": sessionCookie(token) })
  }

  if (req.method === "POST" && pathname === "/api/auth/login") {
    if (!authAllowed(req)) return send(res, 429, { error: "Too many authentication attempts. Try again later." })
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    const rows = await sql.unsafe("SELECT id, email, role, password_hash, is_active FROM users WHERE email = $1", [email])
    if (!rows.length || !(await verifyPassword(body.password, rows[0].password_hash))) return send(res, 401, { error: "Invalid email or password" })
    if (!rows[0].is_active) return send(res, 403, { error: "This account has been disabled" })
    const user = { id: rows[0].id, email: rows[0].email, role: rows[0].role }
    const token = await createSession(user.id)
    return send(res, 200, { user, token }, { "Set-Cookie": sessionCookie(token) })
  }

  if (req.method === "POST" && pathname === "/api/auth/change-password") { const user=await userFromRequest(req); if(!user)return send(res,401,{error:"Authentication required"}); if(!authAllowed(req))return send(res,429,{error:"Too many authentication attempts. Try again later."}); const body=await readBody(req); if(!validPassword(body.newPassword))return send(res,400,{error:"Password must be 8-128 characters"}); const row=(await sql.unsafe("SELECT password_hash FROM users WHERE id=$1 AND is_active=TRUE",[user.id]))[0]; if(!row||!(await verifyPassword(body.currentPassword,row.password_hash)))return send(res,401,{error:"Current password is incorrect"}); await sql.unsafe("UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2",[await hashPassword(body.newPassword),user.id]); const current=requestSessionToken(req); await sql.unsafe("DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",[user.id,tokenHash(current||"")]); return send(res,200,{ok:true}) }
  if (req.method === "POST" && pathname === "/api/auth/revoke-other-sessions") { const user=await userFromRequest(req); if(!user)return send(res,401,{error:"Authentication required"}); const current=requestSessionToken(req); await sql.unsafe("DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",[user.id,tokenHash(current||"")]); return send(res,200,{ok:true}) }
  if (req.method === "POST" && pathname === "/api/auth/forgot-password") {
    if (!authAllowed(req)) return send(res, 429, { error: "Too many requests. Try again later." })
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    const generic = { message: "If an account exists for that email, a password reset link has been sent." }
    if (!validEmail(email)) return send(res, 200, generic)
    const row = (await sql.unsafe("SELECT id FROM users WHERE email=$1 AND is_active=TRUE", [email]))[0]
    if (!row) return send(res, 200, generic)
    const smtpRows = await sql.unsafe("SELECT host,port,security,username,password_encrypted,from_email,from_name,public_url FROM smtp_settings WHERE id=TRUE")
    const smtp = smtpRows[0]
    if (!smtp) return send(res, 200, generic)
    const settings = {
      host: smtp.host,
      port: Number(smtp.port),
      security: smtp.security || "starttls",
      username: smtp.username || "",
      password: decryptSecret(smtp.password_encrypted),
      fromEmail: smtp.from_email,
      fromName: smtp.from_name,
      publicUrl: smtp.public_url
    }
    if (!smtpSettingsValid(settings)) return send(res, 200, generic)
    const token = crypto.randomBytes(32).toString("base64url")
    await sql.unsafe("DELETE FROM password_reset_tokens WHERE user_id=$1 OR expires_at<=NOW()", [row.id])
    await sql.unsafe("INSERT INTO password_reset_tokens(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 minutes')", [tokenHash(token), row.id])
    try {
      await sendPasswordResetEmail(settings, email, token)
    } catch (err) {
      console.error("Password reset email failed:", err.message)
    }
    return send(res, 200, generic)
  }
  if (req.method === "POST" && pathname === "/api/auth/reset-password") { if(!authAllowed(req))return send(res,429,{error:"Too many requests. Try again later."}); const body=await readBody(req); if(!validPassword(body.newPassword)||typeof body.token!=="string")return send(res,400,{error:"A valid reset token and password (8-128 characters) are required"}); const rows=await sql.unsafe("SELECT user_id FROM password_reset_tokens WHERE token_hash=$1 AND expires_at>NOW()",[tokenHash(body.token)]); if(!rows.length)return send(res,400,{error:"This password reset link is invalid or has expired."}); await sql.unsafe("UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2",[await hashPassword(body.newPassword),rows[0].user_id]); await sql.unsafe("DELETE FROM sessions WHERE user_id=$1",[rows[0].user_id]); await sql.unsafe("DELETE FROM password_reset_tokens WHERE user_id=$1",[rows[0].user_id]); return send(res,200,{ok:true}) }
  if (req.method === "POST" && pathname === "/api/auth/logout") {
    const token = requestSessionToken(req)
    if (token) await sql.unsafe("DELETE FROM sessions WHERE token_hash = $1", [tokenHash(token)])
    return send(res, 200, { ok: true }, { "Set-Cookie": "nutrilog_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" })
  }

  return false
}

const resources = {
  foods: {
    table: "foods",
    fields: ["name","calories","protein","carbs","fat","fiber","serving_size","serving_amount","serving_unit","source"],
    select: "id, name, calories, protein, carbs, fat, fiber, serving_size, serving_amount, serving_unit, source, created_at, updated_at"
  },
  meals: {
    table: "meals",
    fields: ["name","calories","protein","carbs","fat","fiber","foods"],
    select: "id, name, calories, protein, carbs, fat, fiber, foods, created_at, updated_at"
  },
  "log-entries": {
    table: "log_entries",
    fields: ["entry_type","name","calories","protein","carbs","fat","fiber","foods","quantity","consumed_at"],
    select: "id, entry_type, name, calories, protein, carbs, fat, fiber, foods, quantity, consumed_at, created_at, updated_at"
  }
}

async function adminApi(req, res, pathname, user) {
  if (!(await isAdmin(user))) return send(res, 403, { error: "Administrator access required" })

  if (req.method === "GET" && pathname === "/api/admin/smtp") {
    const rows = await sql.unsafe("SELECT host, port, security, username, password_encrypted, from_email, from_name, public_url, updated_at FROM smtp_settings WHERE id=TRUE")
    const settings = rows[0]
    return send(res, 200, { configured: Boolean(settings), settings: settings ? {
      host: settings.host, port: Number(settings.port), security: settings.security || "starttls",
      username: settings.username || "", fromEmail: settings.from_email,
      fromName: settings.from_name, publicUrl: settings.public_url,
      hasPassword: Boolean(decryptSecret(settings.password_encrypted)), updatedAt: settings.updated_at
    } : null })
  }

  if (req.method === "PUT" && pathname === "/api/admin/smtp") {
    const body = await readBody(req)
    const settings = normalizeSmtpSettings(body)
    if (!smtpSettingsValid(settings)) return send(res, 400, { error: "SMTP host, valid port, from email, and a valid public URL are required" })
    const existing = (await sql.unsafe("SELECT password_encrypted FROM smtp_settings WHERE id=TRUE"))[0]
    if (!settings.password && existing) settings.password = decryptSecret(existing.password_encrypted)
    await sql.unsafe("INSERT INTO smtp_settings (id, host, port, security, username, password_encrypted, from_email, from_name, public_url, updated_at) VALUES (TRUE,$1,$2,$3,$4,$5,$6,$7,$8,NOW()) ON CONFLICT (id) DO UPDATE SET host=EXCLUDED.host,port=EXCLUDED.port,security=EXCLUDED.security,username=EXCLUDED.username,password_encrypted=EXCLUDED.password_encrypted,from_email=EXCLUDED.from_email,from_name=EXCLUDED.from_name,public_url=EXCLUDED.public_url,updated_at=NOW()", [settings.host, settings.port, settings.security, settings.username, encryptSecret(settings.password), settings.fromEmail, settings.fromName, settings.publicUrl])
    return send(res, 200, { ok: true })
  }

  if (req.method === "DELETE" && pathname === "/api/admin/smtp") {
    await sql.unsafe("DELETE FROM smtp_settings WHERE id=TRUE")
    return send(res, 200, { ok: true })
  }

  if (req.method === "POST" && pathname === "/api/admin/smtp/test") {
    const body = await readBody(req)
    const settings = normalizeSmtpSettings(body)
    const existing = (await sql.unsafe("SELECT password_encrypted FROM smtp_settings WHERE id=TRUE"))[0]
    if (!settings.password && existing) settings.password = decryptSecret(existing.password_encrypted)
    if (!smtpSettingsValid(settings)) return send(res, 400, { error: "Complete the SMTP settings before testing" })
    const to = String(body.testEmail || "").trim().toLowerCase()
    if (!validEmail(to)) return send(res, 400, { error: "A valid test email address is required" })
    try {
      await sendSmtpEmail(settings, to, "NutriLog SMTP test", "This is a test email from NutriLog.\r\n\r\nSMTP configuration is working.")
      return send(res, 200, { ok: true })
    } catch (err) {
      console.error("SMTP test failed:", err.message)
      return send(res, 502, { error: "SMTP test failed: " + err.message })
    }
  }

  if (req.method === "GET" && pathname === "/api/admin/users") {
    const rows = await sql.unsafe("SELECT id, email, role, is_active, created_at, updated_at FROM users ORDER BY created_at ASC")
    return send(res, 200, { users: rows })
  }

  if (req.method === "POST" && pathname === "/api/admin/users") {
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    const password = body.password
    const role = body.role || "user"
    if (!validEmail(email) || !validPassword(password) || !validRole(role)) return send(res, 400, { error: "Valid email, password (8-128 characters), and role are required" })
    const existing = await sql.unsafe("SELECT id FROM users WHERE email = $1", [email])
    if (existing.length) return send(res, 409, { error: "An account with that email already exists" })
    const passwordHash = await hashPassword(password)
    const created = (await sql.unsafe("INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id, email, role, is_active, created_at, updated_at", [email, passwordHash, role]))[0]
    await sql.unsafe("INSERT INTO user_goals (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [created.id])
    return send(res, 201, { user: created })
  }

  const revokeMatch = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]+)\/sessions\/revoke$/i)
  const passwordMatch = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]+)\/password$/i)
  const userMatch = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]+)$/i)
  const targetId = revokeMatch?.[1] || passwordMatch?.[1] || userMatch?.[1]
  if (!targetId) return send(res, 404, { error: "Admin route not found" })

  if (revokeMatch && req.method === "POST") {
    const target = (await sql.unsafe("SELECT id FROM users WHERE id = $1", [targetId]))[0]
    if (!target) return send(res, 404, { error: "User not found" })
    await sql.unsafe("DELETE FROM sessions WHERE user_id = $1", [targetId])
    return send(res, 200, { ok: true })
  }

  if (passwordMatch && req.method === "POST") {
    const body = await readBody(req)
    if (!validPassword(body.password)) return send(res, 400, { error: "Password must be 8-128 characters" })
    const target = (await sql.unsafe("SELECT id FROM users WHERE id = $1", [targetId]))[0]
    if (!target) return send(res, 404, { error: "User not found" })
    const passwordHash = await hashPassword(body.password)
    await sql.unsafe("UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2", [passwordHash, targetId])
    await sql.unsafe("DELETE FROM sessions WHERE user_id = $1", [targetId])
    return send(res, 200, { ok: true })
  }

  if (!userMatch) return send(res, 404, { error: "Admin route not found" })

  if (req.method === "PUT") {
    const body = await readBody(req)
    const target = (await sql.unsafe("SELECT id, email, role, is_active FROM users WHERE id = $1", [targetId]))[0]
    if (!target) return send(res, 404, { error: "User not found" })
    if (body.role !== undefined && !validRole(body.role)) return send(res, 400, { error: "Invalid role" })
    if (target.id === user.id && body.is_active === false) return send(res, 400, { error: "You cannot disable your own account" })
    if (target.id === user.id && body.role === "user") return send(res, 400, { error: "You cannot remove your own administrator role" })
    const nextRole = body.role === undefined ? target.role : body.role
    const nextActive = body.is_active === undefined ? target.is_active : Boolean(body.is_active)
    const rows = await sql.unsafe("UPDATE users SET role = $1, is_active = $2, updated_at = NOW() WHERE id = $3 RETURNING id, email, role, is_active, created_at, updated_at", [nextRole, nextActive, targetId])
    if (!nextActive) await sql.unsafe("DELETE FROM sessions WHERE user_id = $1", [targetId])
    return send(res, 200, { user: rows[0] })
  }

  if (req.method === "DELETE") {
    if (targetId === user.id) return send(res, 400, { error: "You cannot delete your own account" })
    const rows = await sql.unsafe("DELETE FROM users WHERE id = $1 RETURNING id", [targetId])
    return rows.length ? send(res, 200, { ok: true }) : send(res, 404, { error: "User not found" })
  }

  return send(res, 405, { error: "Method not allowed" })
}

const ACTIVITY_METS = {
  walking: { light: 2.8, moderate: 3.5, vigorous: 4.5 },
  running: { light: 6, moderate: 8, vigorous: 11 },
  cycling: { light: 4, moderate: 6.8, vigorous: 10 },
  swimming: { light: 5, moderate: 7, vigorous: 9 },
  elliptical: { light: 4, moderate: 5.5, vigorous: 7 },
  rowing: { light: 4, moderate: 7, vigorous: 10 },
  weight_training: { light: 3.5, moderate: 5, vigorous: 6 },
  yoga: { light: 2.5, moderate: 3, vigorous: 4 },
  hiking: { light: 4, moderate: 6, vigorous: 7.5 },
  sports: { light: 4, moderate: 6, vigorous: 8 },
  dancing: { light: 3, moderate: 5, vigorous: 7 },
  other: { light: 3, moderate: 5, vigorous: 7 }
}

const ACTIVITY_FACTORS = {
  sedentary: 1.2,
  lightly_active: 1.375,
  moderately_active: 1.55,
  very_active: 1.725,
  extremely_active: 1.9
}

const normalizeHealthProfile = body => ({
  age: Math.max(13, Math.min(120, Math.round(numberValue(body.age)))),
  sex: ['male','female','unspecified'].includes(body.sex) ? body.sex : 'unspecified',
  heightCm: Math.max(50, Math.min(250, numberValue(body.heightCm))),
  currentWeightKg: Math.max(20, Math.min(500, numberValue(body.currentWeightKg))),
  goalWeightKg: Math.max(20, Math.min(500, numberValue(body.goalWeightKg))),
  activityLevel: Object.prototype.hasOwnProperty.call(ACTIVITY_FACTORS, body.activityLevel) ? body.activityLevel : 'moderately_active',
  goalType: ['maintain','lose','gain'].includes(body.goalType) ? body.goalType : 'maintain',
  desiredRateLbs: Math.max(0, Math.min(2, numberValue(body.desiredRateLbs)))
})

const calculateHealthRecommendations = profile => {
  const { age, sex, heightCm, currentWeightKg, goalWeightKg, activityLevel, goalType, desiredRateLbs } = profile
  let bmr = 10 * currentWeightKg + 6.25 * heightCm - 5 * age
  if (sex === 'male') bmr += 5
  else if (sex === 'female') bmr -= 161
  else bmr -= 78
  const maintenance = Math.round(bmr * ACTIVITY_FACTORS[activityLevel])
  const weeklyRate = goalType === 'lose' ? desiredRateLbs : goalType === 'gain' ? desiredRateLbs : 0
  const dailyAdjustment = Math.round((weeklyRate * 3500) / 7)
  const calories = Math.max(1200, maintenance + (goalType === 'lose' ? -dailyAdjustment : goalType === 'gain' ? dailyAdjustment : 0))
  const goalWeight = goalWeightKg || currentWeightKg
  const protein = Math.round(Math.max(0.8, Math.min(2.2, 1.6)) * goalWeight)
  const fat = Math.round((calories * 0.25) / 9)
  const fiber = Math.round((calories / 1000) * 14)
  const carbs = Math.max(0, Math.round((calories - protein * 4 - fat * 9) / 4))
  const weightChangeKg = goalWeight - currentWeightKg
  const weeks = goalType === 'lose' && desiredRateLbs > 0
    ? Math.abs(weightChangeKg * 2.20462) / desiredRateLbs
    : goalType === 'gain' && desiredRateLbs > 0
      ? Math.abs(weightChangeKg * 2.20462) / desiredRateLbs
      : null
  const bmi = heightCm > 0 ? currentWeightKg / ((heightCm / 100) ** 2) : null
  return {
    bmr: Math.round(bmr),
    maintenanceCalories: maintenance,
    suggestedCalories: calories,
    protein,
    carbs,
    fat,
    fiber,
    bmi: bmi ? Number(bmi.toFixed(1)) : null,
    weightToChangeLbs: Number((weightChangeKg * 2.20462).toFixed(1)),
    estimatedWeeks: weeks ? Number(weeks.toFixed(1)) : null
  }
}

const activityCalories = (activityType, intensity, durationMinutes, weightKg) => {
  const type = ACTIVITY_METS[activityType] || ACTIVITY_METS.other
  const met = type[intensity] || type.moderate
  return Math.max(0, Math.round(met * 3.5 * weightKg / 200 * durationMinutes))
}

async function healthApi(req, res, pathname, user) {
  if (pathname === "/api/health-profile") {
    if (req.method === "GET") {
      const rows = await sql.unsafe("SELECT user_id, age, sex, height_cm, current_weight_kg, goal_weight_kg, activity_level, goal_type, desired_rate_lbs, created_at, updated_at FROM health_profiles WHERE user_id=$1", [user.id])
      const profile = rows[0]
      if (!profile) return send(res, 200, { profile: null, recommendations: null })
      const normalized = {
        age: Number(profile.age), sex: profile.sex, heightCm: Number(profile.height_cm),
        currentWeightKg: Number(profile.current_weight_kg), goalWeightKg: Number(profile.goal_weight_kg),
        activityLevel: profile.activity_level, goalType: profile.goal_type, desiredRateLbs: Number(profile.desired_rate_lbs)
      }
      return send(res, 200, { profile: normalized, recommendations: calculateHealthRecommendations(normalized) })
    }
    if (req.method === "PUT") {
      const p = normalizeHealthProfile(await readBody(req))
      if (!p.age || !p.heightCm || !p.currentWeightKg || !p.goalWeightKg) return send(res, 400, { error: "Age, height, current weight, and goal weight are required" })
      const rows = await sql.unsafe("INSERT INTO health_profiles (user_id,age,sex,height_cm,current_weight_kg,goal_weight_kg,activity_level,goal_type,desired_rate_lbs) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(user_id) DO UPDATE SET age=EXCLUDED.age,sex=EXCLUDED.sex,height_cm=EXCLUDED.height_cm,current_weight_kg=EXCLUDED.current_weight_kg,goal_weight_kg=EXCLUDED.goal_weight_kg,activity_level=EXCLUDED.activity_level,goal_type=EXCLUDED.goal_type,desired_rate_lbs=EXCLUDED.desired_rate_lbs,updated_at=NOW() RETURNING user_id,age,sex,height_cm,current_weight_kg,goal_weight_kg,activity_level,goal_type,desired_rate_lbs", [user.id,p.age,p.sex,p.heightCm,p.currentWeightKg,p.goalWeightKg,p.activityLevel,p.goalType,p.desiredRateLbs])
      const row=rows[0]
      const normalized={age:Number(row.age),sex:row.sex,heightCm:Number(row.height_cm),currentWeightKg:Number(row.current_weight_kg),goalWeightKg:Number(row.goal_weight_kg),activityLevel:row.activity_level,goalType:row.goal_type,desiredRateLbs:Number(row.desired_rate_lbs)}
      return send(res,200,{profile:normalized,recommendations:calculateHealthRecommendations(normalized)})
    }
    return send(res,405,{error:"Method not allowed"})
  }

  if (pathname === "/api/activities") {
    if (req.method === "GET") {
      const rows=await sql.unsafe("SELECT id,activity_type,duration_minutes,intensity,calories_burned,calories_source,activity_date,notes,created_at FROM activities WHERE user_id=$1 ORDER BY activity_date DESC,created_at DESC",[user.id])
      return send(res,200,{activities:rows})
    }
    if (req.method === "POST") {
      const body=await readBody(req)
      const activityType=String(body.activityType||"other")
      const intensity=["light","moderate","vigorous"].includes(body.intensity)?body.intensity:"moderate"
      const duration=Math.max(0,Math.min(1440,numberValue(body.durationMinutes)))
      const source=["estimated","manual","device"].includes(body.caloriesSource)?body.caloriesSource:"estimated"
      const date=/^\d{4}-\d{2}-\d{2}$/.test(String(body.activityDate||""))?body.activityDate:new Date().toISOString().slice(0,10)
      const profile=(await sql.unsafe("SELECT current_weight_kg FROM health_profiles WHERE user_id=$1",[user.id]))[0]
      const weightKg=Number(profile?.current_weight_kg||70)
      const calories=source==="estimated"?activityCalories(activityType,intensity,duration,weightKg):Math.max(0,numberValue(body.caloriesBurned))
      if (!activityType || duration<=0 || calories<0) return send(res,400,{error:"Activity type and duration are required"})
      const rows=await sql.unsafe("INSERT INTO activities (user_id,activity_type,duration_minutes,intensity,calories_burned,calories_source,activity_date,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,activity_type,duration_minutes,intensity,calories_burned,calories_source,activity_date,notes,created_at",[user.id,activityType,duration,intensity,calories,source,date,String(body.notes||"").trim()])
      return send(res,201,{activity:rows[0]})
    }
    return send(res,405,{error:"Method not allowed"})
  }

  const activityDelete=pathname.match(/^\/api\/activities\/([0-9a-f-]+)$/i)
  if (activityDelete && req.method==="DELETE") {
    const rows=await sql.unsafe("DELETE FROM activities WHERE user_id=$1 AND id=$2 RETURNING id",[user.id,activityDelete[1]])
    return rows.length?send(res,200,{ok:true}):send(res,404,{error:"Not found"})
  }

  if (pathname === "/api/weight") {
    if (req.method==="GET") {
      const rows=await sql.unsafe("SELECT id,weight_kg,recorded_at,created_at FROM weight_entries WHERE user_id=$1 ORDER BY recorded_at DESC,created_at DESC",[user.id])
      return send(res,200,{entries:rows})
    }
    if (req.method==="POST") {
      const body=await readBody(req), weightKg=numberValue(body.weightKg)
      if (weightKg<20 || weightKg>500) return send(res,400,{error:"Weight must be between 20 and 500 kg"})
      const date=/^\d{4}-\d{2}-\d{2}$/.test(String(body.recordedAt||""))?body.recordedAt:new Date().toISOString().slice(0,10)
      const rows=await sql.unsafe("INSERT INTO weight_entries (user_id,weight_kg,recorded_at) VALUES ($1,$2,$3) RETURNING id,weight_kg,recorded_at,created_at",[user.id,weightKg,date])
      await sql.unsafe("UPDATE health_profiles SET current_weight_kg=$1,updated_at=NOW() WHERE user_id=$2",[weightKg,user.id])
      return send(res,201,{entry:rows[0]})
    }
    return send(res,405,{error:"Method not allowed"})
  }
  const weightDelete=pathname.match(/^\/api\/weight\/([0-9a-f-]+)$/i)
  if(weightDelete&&req.method==="DELETE"){
    const rows=await sql.unsafe("DELETE FROM weight_entries WHERE user_id=$1 AND id=$2 RETURNING id",[user.id,weightDelete[1]])
    return rows.length?send(res,200,{ok:true}):send(res,404,{error:"Not found"})
  }
  return false
}


const sharingDefaults = {
  shareCalories: false,
  shareMacros: false,
  shareWeight: false,
  shareWeightHistory: false,
  shareActivity: false,
  shareGoals: false,
  shareCharts: false
}

const normalizeSharing = body => ({
  shareCalories: Boolean(body.shareCalories),
  shareMacros: Boolean(body.shareMacros),
  shareWeight: Boolean(body.shareWeight),
  shareWeightHistory: Boolean(body.shareWeightHistory),
  shareActivity: Boolean(body.shareActivity),
  shareGoals: Boolean(body.shareGoals),
  shareCharts: Boolean(body.shareCharts)
})

async function connectionBetween(userId, otherId) {
  const rows = await sql.unsafe(
    "SELECT id, requester_user_id, recipient_user_id, status FROM connections WHERE (requester_user_id=$1 AND recipient_user_id=$2) OR (requester_user_id=$2 AND recipient_user_id=$1) ORDER BY updated_at DESC LIMIT 1",
    [userId, otherId]
  )
  return rows[0] || null
}

async function progressSharingFor(userId) {
  const rows = await sql.unsafe(
    "SELECT share_calories, share_macros, share_weight, share_weight_history, share_activity, share_goals, share_charts FROM progress_sharing WHERE user_id=$1",
    [userId]
  )
  const row = rows[0]
  return row ? {
    shareCalories: Boolean(row.share_calories),
    shareMacros: Boolean(row.share_macros),
    shareWeight: Boolean(row.share_weight),
    shareWeightHistory: Boolean(row.share_weight_history),
    shareActivity: Boolean(row.share_activity),
    shareGoals: Boolean(row.share_goals),
    shareCharts: Boolean(row.share_charts)
  } : { ...sharingDefaults }
}

async function connectionsApi(req, res, pathname, user) {
  const searchMatch = pathname.match(/^\/api\/connections\/search\/(.+)$/i)
  if (pathname === "/api/connections/search" && req.method === "GET") {
    const searchUrl = new URL(req.url, "http://localhost")
    const query = String(searchUrl.searchParams.get("q") || "").trim().toLowerCase()
    if (query.length < 3) return send(res, 400, { error: "Enter at least 3 characters to search server users" })
    const rows = await sql.unsafe(
      "SELECT id, email, display_name FROM users WHERE is_active=TRUE AND id<>$1 AND (email ILIKE $2 OR display_name ILIKE $2) ORDER BY email ASC LIMIT 10",
      [user.id, "%" + query + "%"]
    )
    return send(res, 200, { users: rows.map(row => ({ id: row.id, email: row.email, displayName: row.display_name })) })
  }

  if (searchMatch && req.method === "GET") {
    let query = ""
    try { query = decodeURIComponent(searchMatch[1]).trim().toLowerCase() } catch { return send(res, 400, { error: "Invalid search query" }) }
    if (query.length < 3) return send(res, 400, { error: "Enter at least 3 characters to search server users" })
    const rows = await sql.unsafe(
      "SELECT id, email FROM users WHERE is_active=TRUE AND id<>$1 AND email ILIKE $2 ORDER BY email ASC LIMIT 10",
      [user.id, "%" + query + "%"]
    )
    return send(res, 200, { users: rows.map(row => ({ id: row.id, email: row.email, displayName: row.display_name })) })
  }

  if (pathname === "/api/connections") {
    if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" })
    const rows = await sql.unsafe(
      "SELECT c.id, c.requester_user_id, c.recipient_user_id, c.status, c.created_at, c.updated_at, " +
      "CASE WHEN c.requester_user_id=$1 THEN c.recipient_user_id ELSE c.requester_user_id END AS other_user_id, " +
      "CASE WHEN c.requester_user_id=$1 THEN su.email ELSE ru.email END AS other_email, " +
      "CASE WHEN c.requester_user_id=$1 THEN su.display_name ELSE ru.display_name END AS other_name " +
      "FROM connections c JOIN users ru ON ru.id=c.requester_user_id JOIN users su ON su.id=c.recipient_user_id " +
      "WHERE c.requester_user_id=$1 OR c.recipient_user_id=$1 ORDER BY c.updated_at DESC",
      [user.id]
    )
    return send(res, 200, { connections: rows.map(row => ({
      id: row.id,
      otherUserId: row.other_user_id,
      otherEmail: row.other_email,
      otherName: row.other_name,
      status: row.status,
      direction: row.requester_user_id === user.id ? "outgoing" : "incoming",
      createdAt: row.created_at,
      updatedAt: row.updated_at
    })) })
  }

  if (req.method === "POST" && pathname === "/api/connections/invite") {
    const body = await readBody(req)
    const email = String(body.email || "").trim().toLowerCase()
    if (!validEmail(email)) return send(res, 400, { error: "A valid email address is required" })
    const target = (await sql.unsafe("SELECT id, email, is_active, display_name FROM users WHERE email=$1", [email]))[0]
    if (!target || !target.is_active) return send(res, 404, { error: "No active NutriLog account was found for that email" })
    if (target.id === user.id) return send(res, 400, { error: "You cannot connect to yourself" })
    const existing = await connectionBetween(user.id, target.id)
    if (existing?.status === "accepted") return send(res, 409, { error: "You are already connected to this user" })
    if (existing?.status === "pending") return send(res, 409, { error: "A connection request is already pending" })
    if (existing?.status === "declined") {
      await sql.unsafe("DELETE FROM connections WHERE id=$1", [existing.id])
    }
    const row = (await sql.unsafe(
      "INSERT INTO connections (requester_user_id, recipient_user_id, status) VALUES ($1,$2,'pending') RETURNING id, status, created_at, updated_at",
      [user.id, target.id]
    ))[0]
    return send(res, 201, { connection: { id: row.id, otherUserId: target.id, otherEmail: target.email, otherName: target.display_name, status: row.status, direction: "outgoing", createdAt: row.created_at, updatedAt: row.updated_at } })
  }

  const acceptMatch = pathname.match(/^\/api\/connections\/([0-9a-f-]+)\/accept$/i)
  if (acceptMatch && req.method === "POST") {
    const row = (await sql.unsafe(
      "SELECT c.id, c.requester_user_id, c.recipient_user_id FROM connections c WHERE c.id=$1 AND c.recipient_user_id=$2 AND c.status='pending'",
      [acceptMatch[1], user.id]
    ))[0]
    if (!row) return send(res, 404, { error: "Pending connection not found" })
    const updated = (await sql.unsafe(
      "UPDATE connections SET status='accepted', updated_at=NOW() WHERE id=$1 RETURNING id, requester_user_id, recipient_user_id, status, created_at, updated_at",
      [row.id]
    ))[0]
    const other = (await sql.unsafe("SELECT id,email,display_name FROM users WHERE id=$1", [row.requester_user_id]))[0]
    return send(res, 200, { connection: { id: updated.id, otherUserId: other.id, otherEmail: other.email, otherName: other.display_name, status: updated.status, direction: "incoming", createdAt: updated.created_at, updatedAt: updated.updated_at } })
  }

  const declineMatch = pathname.match(/^\/api\/connections\/([0-9a-f-]+)\/decline$/i)
  if (declineMatch && req.method === "POST") {
    const row = (await sql.unsafe(
      "SELECT id FROM connections WHERE id=$1 AND recipient_user_id=$2 AND status='pending'",
      [declineMatch[1], user.id]
    ))[0]
    if (!row) return send(res, 404, { error: "Pending connection not found" })
    await sql.unsafe("UPDATE connections SET status='declined', updated_at=NOW() WHERE id=$1", [row.id])
    return send(res, 200, { ok: true })
  }

  const removeMatch = pathname.match(/^\/api\/connections\/([0-9a-f-]+)$/i)
  if (removeMatch && req.method === "DELETE") {
    const rows = await sql.unsafe("DELETE FROM connections WHERE id=$1 AND (requester_user_id=$2 OR recipient_user_id=$2) RETURNING id", [removeMatch[1], user.id])
    return rows.length ? send(res, 200, { ok: true }) : send(res, 404, { error: "Connection not found" })
  }

  return false
}

async function progressApi(req, res, pathname, user) {
  if (pathname === "/api/progress/sharing") {
    if (req.method === "GET") return send(res, 200, { sharing: await progressSharingFor(user.id) })
    if (req.method === "PUT") {
      const sharing = normalizeSharing(await readBody(req))
      await sql.unsafe(
        "INSERT INTO progress_sharing (user_id,share_calories,share_macros,share_weight,share_weight_history,share_activity,share_goals,share_charts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) " +
        "ON CONFLICT(user_id) DO UPDATE SET share_calories=EXCLUDED.share_calories,share_macros=EXCLUDED.share_macros,share_weight=EXCLUDED.share_weight,share_weight_history=EXCLUDED.share_weight_history,share_activity=EXCLUDED.share_activity,share_goals=EXCLUDED.share_goals,share_charts=EXCLUDED.share_charts,updated_at=NOW()",
        [user.id, sharing.shareCalories, sharing.shareMacros, sharing.shareWeight, sharing.shareWeightHistory, sharing.shareActivity, sharing.shareGoals, sharing.shareCharts]
      )
      return send(res, 200, { sharing })
    }
    return send(res, 405, { error: "Method not allowed" })
  }

  const streamMatch = pathname.match(/^\/api\/progress\/([0-9a-f-]+)\/events$/i)
  if (streamMatch && req.method === "GET") {
    const targetId = streamMatch[1]
    const connection = await connectionBetween(user.id, targetId)
    if (!connection || connection.status !== "accepted") return send(res, 403, { error: "Not connected" })
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" })
    res.write("event: ready\ndata: {}\n\n")
    const key = String(targetId)
    if (!progressSubscribers.has(key)) progressSubscribers.set(key, new Set())
    const clients = progressSubscribers.get(key)
    clients.add(res)
    const heartbeat = setInterval(() => {
      try { res.write(": heartbeat\n\n") } catch { clearInterval(heartbeat) }
    }, 25000)
    req.on("close", () => {
      clearInterval(heartbeat)
      clients.delete(res)
      if (!clients.size) progressSubscribers.delete(key)
    })
    return
  }

  const match = pathname.match(/^\/api\/progress\/([0-9a-f-]+)$/i)
  if (!match || req.method !== "GET") return false
  const targetId = match[1]
  const connection = await connectionBetween(user.id, targetId)
  if (!connection || connection.status !== "accepted") return send(res, 403, { error: "You must be connected to view this progress" })

  const sharing = await progressSharingFor(targetId)
  const target = (await sql.unsafe("SELECT id,email,display_name FROM users WHERE id=$1 AND is_active=TRUE", [targetId]))[0]
  if (!target) return send(res, 404, { error: "User not found" })

  const progress = { user: { id: target.id, displayName: target.display_name }, sharing, generatedAt: new Date().toISOString() }

  if (sharing.shareCalories || sharing.shareMacros || sharing.shareCharts) {
    // Use the sharer's saved device timezone, never the viewer's or database server's.
    // The client synchronizes this IANA timezone with its existing preferences.
    const pref = (await sql.unsafe("SELECT tracker_layout FROM user_preferences WHERE user_id=$1", [targetId]))[0]
    const candidateZone = pref?.tracker_layout?.timeZone
    let timeZone = "UTC"
    if (typeof candidateZone === "string" && candidateZone.length <= 80) {
      try {
        Intl.DateTimeFormat("en-US", { timeZone: candidateZone })
        timeZone = candidateZone
      } catch { /* Invalid stored zone: retain UTC fallback */ }
    }
    const rows = await sql.unsafe(
      "SELECT TO_CHAR((consumed_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS day, COUNT(*)::int AS entry_count, SUM(calories) AS calories, SUM(protein) AS protein, SUM(carbs) AS carbs, SUM(fat) AS fat, SUM(fiber) AS fiber " +
      "FROM log_entries WHERE user_id=$1 AND (consumed_at AT TIME ZONE $2)::date >= (NOW() AT TIME ZONE $2)::date - 13 " +
      "GROUP BY (consumed_at AT TIME ZONE $2)::date ORDER BY day ASC",
      [targetId, timeZone]
    )
    progress.timeZone = timeZone
    progress.today = (await sql.unsafe("SELECT TO_CHAR((NOW() AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS day", [timeZone]))[0].day
    progress.dailyNutrition = rows.map(row => ({
      entryCount: Number(row.entry_count || 0),
      day: row.day,
      ...(sharing.shareCalories ? { calories: Number(row.calories || 0) } : {}),
      ...(sharing.shareMacros ? { protein: Number(row.protein || 0), carbs: Number(row.carbs || 0), fat: Number(row.fat || 0), fiber: Number(row.fiber || 0) } : {})
    }))
    if (!progress.dailyNutrition.some(row => row.day === progress.today)) {
      progress.dailyNutrition.push({ day: progress.today, entryCount: 0,
        ...(sharing.shareCalories ? { calories: 0 } : {}),
        ...(sharing.shareMacros ? { protein: 0, carbs: 0, fat: 0, fiber: 0 } : {}) })
    }
    progress.dailyNutrition.sort((a, b) => a.day.localeCompare(b.day))
  }

  if (sharing.shareWeight || sharing.shareWeightHistory) {
    const rows = await sql.unsafe(
      "SELECT id, weight_kg, recorded_at FROM weight_entries WHERE user_id=$1 ORDER BY recorded_at DESC, created_at DESC LIMIT 90",
      [targetId]
    )
    progress.weight = sharing.shareWeight ? (rows[0] ? { kg: Number(rows[0].weight_kg), recordedAt: rows[0].recorded_at } : null) : null
    progress.weightHistory = sharing.shareWeightHistory ? rows.reverse().map(row => ({ kg: Number(row.weight_kg), recordedAt: row.recorded_at })) : []
  }

  if (sharing.shareActivity) {
    const rows = await sql.unsafe(
      "SELECT activity_date, SUM(duration_minutes) AS minutes, SUM(calories_burned) AS calories, COUNT(*)::int AS workouts FROM activities WHERE user_id=$1 AND activity_date >= CURRENT_DATE - INTERVAL '13 days' GROUP BY activity_date ORDER BY activity_date ASC",
      [targetId]
    )
    progress.activity = rows.map(row => ({ date: row.activity_date, minutes: Number(row.minutes || 0), calories: Number(row.calories || 0), workouts: Number(row.workouts || 0) }))
  }

  if (sharing.shareGoals) {
    const row = (await sql.unsafe("SELECT calories, protein, carbs, fat, fiber FROM user_goals WHERE user_id=$1", [targetId]))[0]
    progress.goals = row ? { calories: Number(row.calories), protein: Number(row.protein), carbs: Number(row.carbs), fat: Number(row.fat), fiber: Number(row.fiber) } : null
  }

  return send(res, 200, progress)
}

async function protectedApi(req, res, pathname, user) {
  const connectionHandled = await connectionsApi(req, res, pathname, user)
  if (connectionHandled !== false) return
  const progressHandled = await progressApi(req, res, pathname, user)
  if (progressHandled !== false) return
  const healthHandled = await healthApi(req, res, pathname, user)
  if (healthHandled !== false) return
  if (pathname === "/api/planned-meals/merge") {
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" })
    const body = await readBody(req)
    if (!Array.isArray(body.plannedMeals) || body.plannedMeals.length > 2000) return send(res, 400, { error: "Invalid planned meals" })
    // Do not silently drop entries: legacy plans may use numeric IDs.
    const incoming = body.plannedMeals.map(item => {
      if (!item || typeof item !== "object" || item.id === null || item.id === undefined) return null
      const id = String(item.id)
      return id.length > 0 && id.length <= 100 ? { ...item, id } : null
    })
    if (incoming.some(item => !item)) return send(res, 400, { error: "A planned meal has a missing or invalid ID; nothing was merged" })
    const requestedDeletes = Array.isArray(body.deletedIds) ? body.deletedIds : []
    if (requestedDeletes.length > 2000 || requestedDeletes.some(id => typeof id !== "string" || !id || id.length > 100)) return send(res, 400, { error: "Invalid deleted meal IDs" })
    // Serialize merges for this account. Do the union in JavaScript so the
    // database cannot silently discard a submitted meal.
    const parsePlannerLayout = value => {
      if (typeof value === "string") {
        try { value = JSON.parse(value) } catch { return {} }
      }
      return value && typeof value === "object" && !Array.isArray(value) ? value : {}
    }
    const mergedResult = await sql.begin(async tx => {
      await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext($1))", ["nutrilog-plans:" + user.id])
      const current = await tx.unsafe(
        "SELECT tracker_layout FROM user_preferences WHERE user_id=$1 FOR UPDATE", [user.id]
      )
      const base = parsePlannerLayout(current[0]?.tracker_layout)
      const existing = Array.isArray(base.plannedMeals) ? base.plannedMeals : []
      const deletedIds = [...new Set([...(Array.isArray(base.plannedMealDeletedIds) ? base.plannedMealDeletedIds : []), ...requestedDeletes])]
      const deleted = new Set(deletedIds)
      // Existing IDs may carry edits from another device. Apply only newer
      // versioned records; unversioned legacy copies never overwrite an edit.
      const merged = existing.filter(item => !item || item.id == null || !deleted.has(String(item.id)))
      const indexById = new Map(merged.map((item, index) => [String(item?.id), index]))
      const revision = item => {
        const time = Date.parse(item?.updatedAt || "")
        return Number.isFinite(time) ? time : 0
      }
      for (const item of incoming) {
        if (deleted.has(item.id)) continue
        const index = indexById.get(item.id)
        if (index === undefined) {
          indexById.set(item.id, merged.length)
          merged.push(item)
        } else if (revision(item) > revision(merged[index])) {
          merged[index] = item
        }
      }
      const unchanged = current.length > 0 &&
        JSON.stringify(merged) === JSON.stringify(existing) &&
        JSON.stringify(deletedIds) === JSON.stringify(Array.isArray(base.plannedMealDeletedIds) ? base.plannedMealDeletedIds : [])
      if (unchanged) {
        return { plannedMeals: merged, deletedIds, syncVersion: (await tx.unsafe("SELECT updated_at FROM user_preferences WHERE user_id=$1", [user.id]))[0].updated_at.toISOString() }
      }
      const updated = await tx.unsafe(
        "INSERT INTO user_preferences (user_id, tracker_layout) VALUES ($1,$2::jsonb) ON CONFLICT (user_id) DO UPDATE SET tracker_layout=EXCLUDED.tracker_layout, updated_at=NOW() RETURNING tracker_layout, updated_at",
        [user.id, JSON.stringify({ ...base, plannedMeals: merged, plannedMealDeletedIds: deletedIds })]
      )
      const returnedLayout = parsePlannerLayout(updated[0]?.tracker_layout)
      const persisted = returnedLayout.plannedMeals
      if (!Array.isArray(persisted) || !incoming.filter(item => !deleted.has(item.id)).every(item => persisted.some(saved => saved && String(saved.id) === item.id)) || requestedDeletes.some(id => persisted.some(saved => saved && String(saved.id) === id))) {
        const returnedType = typeof updated[0]?.tracker_layout
        const returnedIds = Array.isArray(persisted) ? persisted.map(item => item && item.id).slice(0, 10) : []
        const incomingIds = incoming.map(item => item.id).slice(0, 10)
        console.error("Planner merge verification", JSON.stringify({
          returnedType, layoutKeys: returnedLayout && typeof returnedLayout === "object" ? Object.keys(returnedLayout) : [],
          incomingIds, returnedIds, persistedType: Array.isArray(persisted) ? "array" : typeof persisted
        }))
        throw new Error("Planned meal merge did not persist all incoming IDs")
      }
      return { plannedMeals: persisted, deletedIds, syncVersion: updated[0].updated_at.toISOString() }
    })
    return send(res, 200, mergedResult)
  }

  if (pathname === "/api/preferences/appearance") {
    if (req.method !== "PATCH") {
      return send(res, 405, { error: "Method not allowed" })
    }

    const body = await readBody(req)
    const themes = ["green","blue","purple","orange","teal","red","pink","indigo","yellow","slate","custom"]

    if (!themes.includes(body.theme) ||
        !["light", "dark"].includes(body.mode) ||
        !/^#[0-9a-fA-F]{6}$/.test(String(body.customAccent || "")) ||
        !body.previousAppearance ||
        !themes.includes(body.previousAppearance.theme) ||
        !["light", "dark"].includes(body.previousAppearance.mode) ||
        !/^#[0-9a-fA-F]{6}$/.test(String(body.previousAppearance.customAccent || ""))) {
      return send(res, 400, { error: "Invalid appearance preferences or previous appearance" })
    }

    const rows = await sql.unsafe(
      "INSERT INTO user_preferences (user_id, theme, mode, accent_color) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id) DO UPDATE SET theme=EXCLUDED.theme, mode=EXCLUDED.mode, accent_color=EXCLUDED.accent_color, updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', user_preferences.updated_at) + INTERVAL '1 millisecond') WHERE user_preferences.theme=$5 AND user_preferences.mode=$6 AND user_preferences.accent_color=$7 RETURNING updated_at",
      [user.id, body.theme, body.mode, body.customAccent,
       body.previousAppearance.theme, body.previousAppearance.mode,
       body.previousAppearance.customAccent]
    )

    if (!rows.length) {
      return send(res, 409, {
        error: "Account preferences changed on another device. Refresh to review the latest changes.",
        code: "SYNC_CONFLICT"
      })
    }

    return send(res, 200, {
      ok: true,
      syncVersion: rows[0].updated_at.toISOString()
    })
  }

  if (pathname === "/api/preferences") {
    if (req.method === "GET") {
      const rows = await sql.unsafe("SELECT theme, mode, accent_color, tracker_layout, tab_order, updated_at FROM user_preferences WHERE user_id=$1", [user.id])
      return send(res, 200, { preferences: rows[0] ? {
        theme: rows[0].theme,
        mode: rows[0].mode,
        customAccent: rows[0].accent_color,
        trackerLayout: (() => {
          const value = rows[0].tracker_layout
          if (typeof value === "string") {
            try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {} }
            catch { return {} }
          }
          return value && typeof value === "object" && !Array.isArray(value) ? value : {}
        })(),
        tabOrder: (() => {
          const value = rows[0].tab_order
          if (Array.isArray(value)) return value
          if (typeof value === "string") {
            try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
          }
          return []
        })(),
        syncVersion: rows[0].updated_at ? rows[0].updated_at.toISOString() : null
      } : null })
    }
    if (req.method === "PUT") {
      const body = await readBody(req)
      const themes = ["green","blue","purple","orange","teal","red","pink","indigo","yellow","slate","custom"]
      const theme = themes.includes(body.theme) ? body.theme : "green"
      const mode = body.mode === "dark" ? "dark" : "light"
      const accent = /^#[0-9a-fA-F]{6}$/.test(String(body.customAccent || "")) ? String(body.customAccent) : "#6B9080"
      const layout = body.trackerLayout && typeof body.trackerLayout === "object" ? body.trackerLayout : {}
      const order = Array.isArray(body.tabOrder) ? body.tabOrder.filter(value => typeof value === "string").slice(0, 20) : []
      const expectedVersion = body.syncVersion === null || typeof body.syncVersion === "string" ? body.syncVersion : undefined
      if (expectedVersion !== undefined) {
        // Optimistic concurrency: a stale device must not overwrite a newer account save.
        const rows = await sql.unsafe(
          "INSERT INTO user_preferences (user_id, theme, mode, accent_color, tracker_layout, tab_order) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id) DO UPDATE SET theme=CASE WHEN $8::boolean THEN user_preferences.theme ELSE EXCLUDED.theme END, mode=CASE WHEN $8::boolean THEN user_preferences.mode ELSE EXCLUDED.mode END, accent_color=CASE WHEN $8::boolean THEN user_preferences.accent_color ELSE EXCLUDED.accent_color END, tracker_layout=(EXCLUDED.tracker_layout - 'plannedMeals' - 'plannedMealDeletedIds') || jsonb_build_object('plannedMeals', CASE WHEN jsonb_typeof(user_preferences.tracker_layout->'plannedMeals') = 'array' THEN user_preferences.tracker_layout->'plannedMeals' ELSE '[]'::jsonb END, 'plannedMealDeletedIds', CASE WHEN jsonb_typeof(user_preferences.tracker_layout->'plannedMealDeletedIds') = 'array' THEN user_preferences.tracker_layout->'plannedMealDeletedIds' ELSE '[]'::jsonb END), tab_order=EXCLUDED.tab_order, updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', user_preferences.updated_at) + INTERVAL '1 millisecond') WHERE $7::timestamptz IS NOT NULL AND date_trunc('milliseconds', user_preferences.updated_at) = $7::timestamptz RETURNING updated_at",
          [user.id, theme, mode, accent, sql.json(layout), sql.json(order), expectedVersion, body.layoutOnly === true]
        )
        if (!rows.length) return send(res, 409, { error: "Account preferences changed on another device. Refresh to review the latest changes.", code: "SYNC_CONFLICT" })
        return send(res, 200, { ok: true, syncVersion: rows[0].updated_at.toISOString() })
      }
      const rows = await sql.unsafe("INSERT INTO user_preferences (user_id, theme, mode, accent_color, tracker_layout, tab_order) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id) DO UPDATE SET theme=user_preferences.theme, mode=user_preferences.mode, accent_color=user_preferences.accent_color, tracker_layout=(EXCLUDED.tracker_layout - 'plannedMeals' - 'plannedMealDeletedIds') || jsonb_build_object('plannedMeals', CASE WHEN jsonb_typeof(user_preferences.tracker_layout->'plannedMeals') = 'array' THEN user_preferences.tracker_layout->'plannedMeals' ELSE '[]'::jsonb END, 'plannedMealDeletedIds', CASE WHEN jsonb_typeof(user_preferences.tracker_layout->'plannedMealDeletedIds') = 'array' THEN user_preferences.tracker_layout->'plannedMealDeletedIds' ELSE '[]'::jsonb END), tab_order=EXCLUDED.tab_order, updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', user_preferences.updated_at) + INTERVAL '1 millisecond') RETURNING updated_at", [user.id, theme, mode, accent, sql.json(layout), sql.json(order)])
      return send(res, 200, { ok: true, syncVersion: rows[0].updated_at.toISOString() })
    }
    return send(res, 405, { error: "Method not allowed" })
  }

  if (pathname === "/api/goals") {
    if (req.method === "GET") {
      const rows = await sql.unsafe("SELECT calories, protein, carbs, fat, fiber, updated_at FROM user_goals WHERE user_id = $1", [user.id])
      return send(res, 200, { goals: rows[0] || null })
    }
    if (req.method === "PUT") {
      const body = await readBody(req)
      const rows = await sql.unsafe(
        "INSERT INTO user_goals (user_id, calories, protein, carbs, fat, fiber) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id) DO UPDATE SET calories=EXCLUDED.calories, protein=EXCLUDED.protein, carbs=EXCLUDED.carbs, fat=EXCLUDED.fat, fiber=EXCLUDED.fiber, updated_at=NOW() RETURNING calories, protein, carbs, fat, fiber, updated_at",
        [user.id, numberValue(body.calories), numberValue(body.protein), numberValue(body.carbs), numberValue(body.fat), numberValue(body.fiber)]
      )
      return send(res, 200, { goals: rows[0] })
    }
    return send(res, 405, { error: "Method not allowed" })
  }

  const match = pathname.match(/^\/api\/(foods|meals|log-entries)(?:\/([0-9a-f-]+))?$/i)
  if (!match) return false
  const config = resources[match[1]]
  const id = match[2]

  if (req.method === "GET") {
    const query = id
      ? "SELECT " + config.select + " FROM " + config.table + " WHERE user_id = $1 AND id = $2"
      : "SELECT " + config.select + " FROM " + config.table + " WHERE user_id = $1 ORDER BY created_at DESC"
    const rows = id ? await sql.unsafe(query, [user.id, id]) : await sql.unsafe(query, [user.id])
    return id
      ? (rows[0] ? send(res, 200, { item: rows[0] }) : send(res, 404, { error: "Not found" }))
      : send(res, 200, { items: rows })
  }

  // Opt-in optimistic concurrency for future queued offline food edits.
  // Existing online clients omit this header and retain their current behavior.
  const baseVersion = req.headers["x-nutrilog-base-version"]
  if (baseVersion !== undefined && (typeof baseVersion !== "string" || !Number.isFinite(Date.parse(baseVersion)))) {
    return send(res, 400, { error: "Invalid base version" })
  }

  // Idempotent, version-guarded updates for journaled offline writes.
  // Receipt and mutation commit together, so a lost response can be retried.
  if (req.method === "PUT" && id && baseVersion && (match[1] === "foods" || match[1] === "meals") && req.headers["x-nutrilog-operation-id"]) {
    const operationId = req.headers["x-nutrilog-operation-id"]
    if (typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
      return send(res, 400, { error: "Invalid operation ID" })
    }
    const body = await readBody(req)
    if (!body.name || (match[1] === "meals" && !Array.isArray(body.foods))) {
      return send(res, 400, { error: "Valid name and meal foods are required" })
    }
    const values = config.fields.map(field => {
      if (["calories", "protein", "carbs", "fat", "fiber"].includes(field)) return numberValue(body[field])
      if (field === "foods") return JSON.stringify(body.foods)
      if (field === "source") return body[field] || "custom"
      if (field === "serving_size") return body[field] || "1 serving"
      if (field === "serving_amount") return numberValue(body[field] || 1)
      if (field === "serving_unit") return body[field] || "serving"
      return body[field] ?? null
    })
    const resource = match[1]
    const requestHash = crypto.createHash("sha256").update(JSON.stringify({ resource, method: "PUT", id, baseVersion, body: values })).digest("hex")
    const result = await sql.begin(async tx => {
      const reserved = await tx.unsafe(
        "INSERT INTO sync_operation_receipts (user_id, operation_id, resource, method, request_hash, result_id) VALUES ($1,$2,$3,'PUT',$4,$5) ON CONFLICT (user_id, operation_id) DO NOTHING RETURNING operation_id",
        [user.id, operationId, resource, requestHash, id]
      )
      if (!reserved.length) {
        const receipts = await tx.unsafe(
          "SELECT resource, method, request_hash, response_body FROM sync_operation_receipts WHERE user_id=$1 AND operation_id=$2",
          [user.id, operationId]
        )
        const receipt = receipts[0]
        if (!receipt || receipt.resource !== resource || receipt.method !== "PUT" || receipt.request_hash !== requestHash) {
          return { status: 409, body: { error: "Operation ID reused with different data", code: "SYNC_CONFLICT" } }
        }
        if (!receipt.response_body) throw new Error("Incomplete sync receipt")
        // A later deletion must not be undone visually by a delayed PUT replay.
        const current = await tx.unsafe(
          "SELECT " + config.select + " FROM " + config.table + " WHERE user_id=$1 AND id=$2",
          [user.id, id]
        )
        if (!current.length) return { status: 200, body: { replayed: true, deleted: true, item: null } }
        return { status: 200, body: { item: current[0], replayed: true } }
      }
      const setClause = config.fields.map((field, i) => field + "=$" + (i + 2)).join(", ")
      const updated = await tx.unsafe(
        "UPDATE " + config.table + " SET " + setClause + ", updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + INTERVAL '1 millisecond') WHERE user_id=$1 AND id=$" + (config.fields.length + 2) + " AND date_trunc('milliseconds', updated_at)=$" + (config.fields.length + 3) + "::timestamptz RETURNING " + config.select,
        [user.id, ...values, id, baseVersion]
      )
      if (!updated.length) {
        const exists = await tx.unsafe("SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2", [user.id, id])
        throw Object.assign(new Error(exists.length ? "Record changed on another device. Review before retrying." : "Not found"), {
          syncStatus: exists.length ? 409 : 404
        })
      }
      const response = { item: updated[0] }
      await tx.unsafe(
        "UPDATE sync_operation_receipts SET response_body=$3::jsonb, completed_at=NOW() WHERE user_id=$1 AND operation_id=$2",
        [user.id, operationId, JSON.stringify(response)]
      )
      return { status: 200, body: response }
    }).catch(error => {
      if (error.syncStatus) return { status: error.syncStatus, body: { error: error.message, code: error.syncStatus === 409 ? "SYNC_CONFLICT" : "NOT_FOUND" } }
      throw error
    })
    return send(res, result.status, result.body)
  }

  if (req.method === "PUT" && id && match[1] === "foods") {
    const body = await readBody(req)
    if (!body.name) return send(res, 400, { error: "Name is required" })
    const values = config.fields.map(field => {
      if (["calories","protein","carbs","fat","fiber"].includes(field)) return numberValue(body[field])
      if (field === "source") return body[field] || "custom"
      if (field === "serving_size") return body[field] || "1 serving"
      if (field === "serving_amount") return numberValue(body[field] || 1)
      if (field === "serving_unit") return body[field] || "serving"
      return body[field] ?? null
    })
    const setClause = config.fields.map((field, i) => field + " = $" + (i + 2)).join(", ")
    const rows = await sql.unsafe(
      "UPDATE " + config.table + " SET " + setClause + ", updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + INTERVAL '1 millisecond') WHERE user_id = $1 AND id = $" + (config.fields.length + 2) + (baseVersion ? " AND date_trunc('milliseconds', updated_at) = $" + (config.fields.length + 3) + "::timestamptz" : "") + " RETURNING " + config.select,
      [user.id, ...values, id, ...(baseVersion ? [baseVersion] : [])]
    )
    if (!rows.length && baseVersion) {
      const exists = await sql.unsafe("SELECT 1 FROM foods WHERE user_id=$1 AND id=$2", [user.id, id])
      if (exists.length) return send(res, 409, { error: "Food changed on another device. Review before retrying.", code: "SYNC_CONFLICT" })
    }
    return rows.length ? send(res, 200, { item: rows[0] }) : send(res, 404, { error: "Not found" })
  }

  if (req.method === "PUT" && id && match[1] === "meals") {
    const body = await readBody(req)
    if (!body.name || !Array.isArray(body.foods)) return send(res, 400, { error: "Valid meal name and foods are required" })
    const values = config.fields.map(field =>
      field === "foods" ? JSON.stringify(body.foods) :
      ["calories", "protein", "carbs", "fat", "fiber"].includes(field) ? numberValue(body[field]) : body[field] ?? null
    )
    const setClause = config.fields.map((field, i) => field + " = $" + (i + 2)).join(", ")
    const rows = await sql.unsafe(
      "UPDATE meals SET " + setClause + ", updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + INTERVAL '1 millisecond') WHERE user_id=$1 AND id=$" + (config.fields.length + 2) + (baseVersion ? " AND date_trunc('milliseconds', updated_at)=$" + (config.fields.length + 3) + "::timestamptz" : "") + " RETURNING " + config.select,
      [user.id, ...values, id, ...(baseVersion ? [baseVersion] : [])]
    )
    if (!rows.length && baseVersion) {
      const exists = await sql.unsafe("SELECT 1 FROM meals WHERE user_id=$1 AND id=$2", [user.id, id])
      if (exists.length) return send(res, 409, { error: "Meal changed on another device. Review before retrying.", code: "SYNC_CONFLICT" })
    }
    return rows.length ? send(res, 200, { item: rows[0] }) : send(res, 404, { error: "Not found" })
  }

  if (req.method === "PUT" && id && match[1] === "log-entries") {
    const body = await readBody(req)
    if (!body.name || !["food", "meal"].includes(body.entry_type)) return send(res, 400, { error: "Valid log entry data is required" })
    const operationId = req.headers["x-nutrilog-operation-id"]
    if (operationId !== undefined && (typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))) {
      return send(res, 400, { error: "Invalid operation ID" })
    }
    if (operationId && !baseVersion) {
      return send(res, 400, { error: "A base version is required for an idempotent Tracker update" })
    }
    const values = config.fields.map(field => {
      if (["calories","protein","carbs","fat","fiber"].includes(field)) return numberValue(body[field])
      if (field === "foods") return Array.isArray(body[field]) ? body[field] : []
      if (field === "quantity") return Math.max(0.01, numberValue(body[field] || 1))
      return body[field] ?? null
    })
    const setClause = config.fields.map((field, i) => field + " = $" + (i + 2)).join(", ")

    if (operationId && baseVersion) {
      const resource = match[1]
      const requestHash = crypto.createHash("sha256").update(JSON.stringify({
        resource, method: "PUT", id, baseVersion, body: values
      })).digest("hex")

      const result = await sql.begin(async tx => {
        const reserved = await tx.unsafe(
          "INSERT INTO sync_operation_receipts (user_id, operation_id, resource, method, request_hash, result_id) VALUES ($1,$2,$3,'PUT',$4,$5) ON CONFLICT (user_id, operation_id) DO NOTHING RETURNING operation_id",
          [user.id, operationId, resource, requestHash, id]
        )

        if (!reserved.length) {
          const receipts = await tx.unsafe(
            "SELECT resource, method, request_hash, response_body FROM sync_operation_receipts WHERE user_id=$1 AND operation_id=$2",
            [user.id, operationId]
          )
          const receipt = receipts[0]
          if (!receipt || receipt.resource !== resource || receipt.method !== "PUT" || receipt.request_hash !== requestHash) {
            return { status: 409, body: { error: "Operation ID reused with different data", code: "SYNC_CONFLICT" }, changed: false }
          }
          if (!receipt.response_body) throw new Error("Incomplete sync receipt")

          return {
            status: 200,
            body: {
              ...(typeof receipt.response_body === "string"
                ? JSON.parse(receipt.response_body)
                : receipt.response_body),
              replayed: true
            },
            changed: false
          }
        }

        const updated = await tx.unsafe(
          "UPDATE " + config.table + " SET " + setClause +
          ", updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + INTERVAL '1 millisecond')" +
          " WHERE user_id=$1 AND id=$" + (config.fields.length + 2) +
          " AND date_trunc('milliseconds', updated_at)=$" + (config.fields.length + 3) +
          "::timestamptz RETURNING " + config.select,
          [user.id, ...values, id, baseVersion]
        )

        if (!updated.length) {
          const exists = await tx.unsafe(
            "SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2",
            [user.id, id]
          )
          throw Object.assign(
            new Error(exists.length ? "Tracker entry changed on another device. Review before retrying." : "Not found"),
            { syncStatus: exists.length ? 409 : 404 }
          )
        }

        const response = { item: updated[0] }
        await tx.unsafe(
          "UPDATE sync_operation_receipts SET response_body=$3::jsonb, completed_at=NOW() WHERE user_id=$1 AND operation_id=$2",
          [user.id, operationId, JSON.stringify(response)]
        )
        return { status: 200, body: response, changed: true }
      }).catch(error => {
        if (error.syncStatus) {
          return {
            status: error.syncStatus,
            body: {
              error: error.message,
              code: error.syncStatus === 409 ? "SYNC_CONFLICT" : "NOT_FOUND"
            },
            changed: false
          }
        }
        throw error
      })

      if (result.changed) notifyProgressChanged(user.id)
      return send(res, result.status, result.body)
    }

    const rows = await sql.unsafe(
      "UPDATE " + config.table + " SET " + setClause +
      ", updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + INTERVAL '1 millisecond')" +
      " WHERE user_id=$1 AND id=$" + (config.fields.length + 2) +
      (baseVersion ? " AND date_trunc('milliseconds', updated_at)=$" + (config.fields.length + 3) + "::timestamptz" : "") +
      " RETURNING " + config.select,
      [user.id, ...values, id, ...(baseVersion ? [baseVersion] : [])]
    )

    if (!rows.length && baseVersion) {
      const exists = await sql.unsafe(
        "SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2",
        [user.id, id]
      )
      if (exists.length) {
        return send(res, 409, {
          error: "Tracker entry changed on another device. Review before retrying.",
          code: "SYNC_CONFLICT"
        })
      }
    }

    if (rows.length) notifyProgressChanged(user.id)
    return rows.length ? send(res, 200, { item: rows[0] }) : send(res, 404, { error: "Not found" })
  }

  if (req.method === "DELETE" && id && baseVersion && (match[1] === "foods" || match[1] === "meals" || match[1] === "log-entries") && req.headers["x-nutrilog-operation-id"]) {
    const operationId = req.headers["x-nutrilog-operation-id"]
    if (typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
      return send(res, 400, { error: "Invalid operation ID" })
    }
    const resource = match[1]
    const requestHash = crypto.createHash("sha256").update(JSON.stringify({ resource, method: "DELETE", id, baseVersion })).digest("hex")
    const result = await sql.begin(async tx => {
      const reserved = await tx.unsafe(
        "INSERT INTO sync_operation_receipts (user_id, operation_id, resource, method, request_hash, result_id) VALUES ($1,$2,$3,'DELETE',$4,$5) ON CONFLICT (user_id, operation_id) DO NOTHING RETURNING operation_id",
        [user.id, operationId, resource, requestHash, id]
      )
      if (!reserved.length) {
        const receipts = await tx.unsafe(
          "SELECT resource, method, request_hash, response_body FROM sync_operation_receipts WHERE user_id=$1 AND operation_id=$2",
          [user.id, operationId]
        )
        const receipt = receipts[0]
        if (!receipt || receipt.resource !== resource || receipt.method !== "DELETE" || receipt.request_hash !== requestHash) {
          return { status: 409, body: { error: "Operation ID reused with different data", code: "SYNC_CONFLICT" } }
        }
        if (!receipt.response_body) throw new Error("Incomplete sync receipt")
        return {
          status: 200,
          body: {
            ...(typeof receipt.response_body === "string"
              ? JSON.parse(receipt.response_body)
              : receipt.response_body),
            replayed: true
          }
        }
      }
      const deleted = await tx.unsafe(
        "DELETE FROM " + config.table + " WHERE user_id=$1 AND id=$2 AND date_trunc('milliseconds', updated_at)=$3::timestamptz RETURNING id",
        [user.id, id, baseVersion]
      )
      if (!deleted.length) {
        const exists = await tx.unsafe("SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2", [user.id, id])
        // Roll back the uncompleted receipt on conflict or missing record.
        throw Object.assign(new Error(exists.length ? "Record changed on another device. Review before deleting." : "Not found"), {
          syncStatus: exists.length ? 409 : 404
        })
      }
      const response = { ok: true }
      await tx.unsafe(
        "UPDATE sync_operation_receipts SET response_body=$3::jsonb, completed_at=NOW() WHERE user_id=$1 AND operation_id=$2",
        [user.id, operationId, JSON.stringify(response)]
      )
      return { status: 200, body: response }
    }).catch(error => {
      if (error.syncStatus) return { status: error.syncStatus, body: { error: error.message, code: error.syncStatus === 409 ? "SYNC_CONFLICT" : "NOT_FOUND" } }
      throw error
    })
    if (resource === "log-entries" &&
        result.status === 200 &&
        result.body?.ok === true &&
        result.body?.replayed !== true) {
      notifyProgressChanged(user.id)
    }
    return send(res, result.status, result.body)
  }

  if (req.method === "DELETE" && id) {
    const guarded = baseVersion && (match[1] === "foods" || match[1] === "meals" || match[1] === "log-entries")
    const rows = await sql.unsafe(
      "DELETE FROM " + config.table + " WHERE user_id=$1 AND id=$2" + (guarded ? " AND date_trunc('milliseconds', updated_at)=$3::timestamptz" : "") + " RETURNING id",
      [user.id, id, ...(guarded ? [baseVersion] : [])]
    )
    if (!rows.length && guarded) {
      const exists = await sql.unsafe("SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2", [user.id, id])
      if (exists.length) return send(res, 409, { error: "Record changed on another device. Review before deleting.", code: "SYNC_CONFLICT" })
    }
    if (rows.length && match[1] === "log-entries") notifyProgressChanged(user.id)
    return rows.length ? send(res, 200, { ok: true }) : send(res, 404, { error: "Not found" })
  }

  if (req.method === "POST" && !id) {
    const body = await readBody(req)
    if (!body.name) return send(res, 400, { error: "Name is required" })
    if (match[1] === "log-entries" && !["food", "meal"].includes(body.entry_type)) return send(res, 400, { error: "Invalid entry type" })
    const values = config.fields.map(field => {
      if (["calories","protein","carbs","fat","fiber"].includes(field)) return numberValue(body[field])
      if (field === "foods") return Array.isArray(body[field]) ? body[field] : []
      if (field === "source") return body[field] || "custom"
      if (field === "serving_size") return body[field] || "1 serving"
      if (field === "serving_amount") return numberValue(body[field] || 1)
      if (field === "serving_unit") return body[field] || "serving"
      if (field === "quantity") return numberValue(body[field] || 1)
      return body[field] ?? null
    })
    // A stable operation ID makes uncertain network retries safe. The derived
    // UUID is scoped to both account and resource, without a schema migration.
    const operationId = req.headers["x-nutrilog-operation-id"]
    if (operationId !== undefined && (typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))) {
      return send(res, 400, { error: "Invalid operation ID" })
    }
    // For opt-in offline creates, commit the record and its replay receipt
    // in the SAME transaction. Receipts survive subsequent record deletion.
    if (operationId && (match[1] === "foods" || match[1] === "meals" || match[1] === "log-entries")) {
      const resource = match[1]
      const digest = crypto.createHash("sha256").update(user.id + ":" + resource + ":" + operationId).digest("hex")
      const stableId = digest.slice(0, 8) + "-" + digest.slice(8, 12) + "-4" + digest.slice(13, 16) + "-a" + digest.slice(17, 20) + "-" + digest.slice(20, 32)
      const requestHash = crypto.createHash("sha256").update(JSON.stringify({ resource, method: "POST", body: values })).digest("hex")
      const result = await sql.begin(async tx => {
        // Unique key serializes concurrent requests for the same operation.
        const reserved = await tx.unsafe(
          "INSERT INTO sync_operation_receipts (user_id, operation_id, resource, method, request_hash, result_id) VALUES ($1,$2,$3,'POST',$4,$5) ON CONFLICT (user_id, operation_id) DO NOTHING RETURNING operation_id",
          [user.id, operationId, resource, requestHash, stableId]
        )
        if (!reserved.length) {
          const receipts = await tx.unsafe(
            "SELECT resource, method, request_hash, response_body FROM sync_operation_receipts WHERE user_id=$1 AND operation_id=$2",
            [user.id, operationId]
          )
          const receipt = receipts[0]
          if (!receipt || receipt.resource !== resource || receipt.method !== "POST" || receipt.request_hash !== requestHash) {
            return { status: 409, body: { error: "Operation ID reused with different data", code: "SYNC_CONFLICT" } }
          }
          if (!receipt.response_body) throw new Error("Incomplete sync receipt")
          // The original creation may have been deleted since it completed.
          // A replay must neither recreate it nor tell the client to display
          // a stale receipt as a currently existing record.
          const existing = await tx.unsafe(
            "SELECT 1 FROM " + config.table + " WHERE user_id=$1 AND id=$2",
            [user.id, stableId]
          )
          if (!existing.length) {
            return { status: 200, body: { replayed: true, deleted: true, item: null } }
          }
          return {
            status: 200,
            body: {
              ...(typeof receipt.response_body === "string"
                ? JSON.parse(receipt.response_body)
                : receipt.response_body),
              replayed: true
            }
          }
        }
        const placeholders = config.fields.map((_, i) => "$" + (i + 3)).join(", ")
        const insertQuery = "INSERT INTO " + config.table + " (user_id, id, " + config.fields.join(", ") +
          ") VALUES ($1,$2," + placeholders + ") RETURNING " + config.select
        const inserted = await tx.unsafe(insertQuery, [user.id, stableId, ...values])
        const response = { item: inserted[0] }
        await tx.unsafe(
          "UPDATE sync_operation_receipts SET response_body=$3::jsonb, completed_at=NOW() WHERE user_id=$1 AND operation_id=$2",
          [user.id, operationId, JSON.stringify(response)]
        )
        return {
          status: 201,
          body: response,
          createdTrackerEntry: resource === "log-entries"
        }
      })
      if (result.createdTrackerEntry) notifyProgressChanged(user.id)
      return send(res, result.status, result.body)
    }
    const placeholders = config.fields.map((_, i) => "$" + (i + 2)).join(", ")
    const query = "INSERT INTO " + config.table + " (user_id, " + config.fields.join(", ") +
      ") VALUES ($1," + placeholders + ") RETURNING " + config.select
    const rows = await sql.unsafe(query, [user.id, ...values])
    if (match[1] === "log-entries") notifyProgressChanged(user.id)
    return send(res, 201, { item: rows[0] })
  }

  return send(res, 405, { error: "Method not allowed" })
}

async function replaceUserData(res, user, body) {
  if (!body || typeof body !== "object") return send(res, 400, { error: "Invalid sync payload" })
  const goals = body.goals || {}
  const foods = Array.isArray(body.foods) ? body.foods : []
  const meals = Array.isArray(body.meals) ? body.meals : []
  const logs = Array.isArray(body.logs) ? body.logs : []
  if (foods.length > 1000 || meals.length > 500 || logs.length > 5000) {
    return send(res, 400, { error: "Sync payload contains too many records" })
  }
  if (foods.some(food => typeof food?.name !== "string" || food.name.length > 500)) {
    return send(res, 400, { error: "Invalid food data" })
  }
  if (meals.some(meal => typeof meal?.name !== "string" || meal.name.length > 500 || (Array.isArray(meal.foods) && meal.foods.length > 100))) {
    return send(res, 400, { error: "Invalid meal data" })
  }
  if (logs.some(entry => typeof entry?.name !== "string" || entry.name.length > 500 || (Array.isArray(entry.foods) && entry.foods.length > 100))) {
    return send(res, 400, { error: "Invalid log data" })
  }

  await sql.begin(async tx => {
    await tx.unsafe("DELETE FROM log_entries WHERE user_id = $1", [user.id])
    await tx.unsafe("DELETE FROM meals WHERE user_id = $1", [user.id])
    await tx.unsafe("DELETE FROM foods WHERE user_id = $1", [user.id])

    await tx.unsafe(
      "INSERT INTO user_goals (user_id, calories, protein, carbs, fat, fiber) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id) DO UPDATE SET calories=EXCLUDED.calories, protein=EXCLUDED.protein, carbs=EXCLUDED.carbs, fat=EXCLUDED.fat, fiber=EXCLUDED.fiber, updated_at=NOW()",
      [user.id, numberValue(goals.calories), numberValue(goals.protein), numberValue(goals.carbs), numberValue(goals.fat), numberValue(goals.fiber)]
    )

    for (const food of foods) {
      await tx.unsafe(
        "INSERT INTO foods (user_id, name, calories, protein, carbs, fat, fiber, serving_size, serving_amount, serving_unit, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [user.id, food.name, numberValue(food.calories), numberValue(food.protein), numberValue(food.carbs), numberValue(food.fat), numberValue(food.fiber), food.servingSize || food.serving_size || "1 serving", numberValue(food.servingAmount || food.serving_amount || 1), food.servingUnit || food.serving_unit || "serving", food.source || "custom"]
      )
    }

    for (const meal of meals) {
      await tx.unsafe(
        "INSERT INTO meals (user_id, name, calories, protein, carbs, fat, fiber, foods) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [user.id, meal.name, numberValue(meal.calories), numberValue(meal.protein), numberValue(meal.carbs), numberValue(meal.fat), numberValue(meal.fiber), JSON.stringify(Array.isArray(meal.foods) ? meal.foods : [])]
      )
    }

    for (const entry of logs) {
      if (!["food", "meal"].includes(entry.type || entry.entry_type) || !entry.name) continue
      await tx.unsafe(
        "INSERT INTO log_entries (user_id, entry_type, name, calories, protein, carbs, fat, fiber, foods, quantity, consumed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [user.id, entry.type || entry.entry_type, entry.name, numberValue(entry.calories), numberValue(entry.protein), numberValue(entry.carbs), numberValue(entry.fat), numberValue(entry.fiber), JSON.stringify(Array.isArray(entry.foods) ? entry.foods : []), numberValue(entry.quantity || 1), entry.timestamp || entry.consumed_at || new Date().toISOString()]
      )
    }
  })

  notifyProgressChanged(user.id)
  return send(res, 200, { ok: true, counts: { foods: foods.length, meals: meals.length, logs: logs.length } })
}

async function serveStatic(res, pathname) {
  const root = path.resolve(process.cwd(), "dist")
  let relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  if (relative.includes("..")) return false
  let file = path.join(root, relative)
  try {
    const stat = await fs.promises.stat(file)
    if (!stat.isFile()) throw new Error()
  } catch {
    file = path.join(root, "index.html")
  }
  try {
    const ext = path.extname(file)
    const types = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp", ".ico":"image/x-icon" }
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream", "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable" })
    fs.createReadStream(file).pipe(res)
    return true
  } catch {
    return false
  }
}

const server = http.createServer(async (req, res) => {
  const requestOrigin = String(req.headers.origin || "")
  const allowedOrigins = [...CORS_ORIGINS, ...NATIVE_CORS_ORIGINS]
  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin)
    res.setHeader("Access-Control-Allow-Credentials", "true")
    res.setHeader("Vary", "Origin")
  }
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin")
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
  if (PRODUCTION) res.setHeader("Strict-Transport-Security", "max-age=31536000")

  const stateChanging = ["POST", "PUT", "DELETE", "PATCH"].includes(req.method)
  if (stateChanging && requestOrigin && !allowedOrigins.includes(requestOrigin)) {
    return send(res, 403, { error: "Origin not allowed" })
  }

  if (req.method === "OPTIONS") {
    if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": requestOrigin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-NutriLog-Client, X-NutriLog-Operation-Id, X-NutriLog-Base-Version",
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS"
      })
    } else {
      res.writeHead(204)
    }
    return res.end()
  }

  const pathname = new URL(req.url, "http://localhost").pathname

  try {
    const authHandled = await authApi(req, res, pathname)
    if (authHandled !== false) return

    if (pathname.startsWith("/api/admin/")) {
      const user = await userFromRequest(req)
      if (!user) return send(res, 401, { error: "Authentication required" })
      return adminApi(req, res, pathname, user)
    }

    if (req.method === "PUT" && pathname === "/api/sync") {
      const user = await userFromRequest(req)
      if (!user) return send(res, 401, { error: "Authentication required" })
      return replaceUserData(res, user, await readBody(req))
    }

    if (pathname.startsWith("/api/")) {
      const user = await userFromRequest(req)
      if (!user) return send(res, 401, { error: "Authentication required" })
      const handled = await protectedApi(req, res, pathname, user)
      if (handled !== false) return
      return send(res, 404, { error: "API route not found" })
    }

    if (!(await serveStatic(res, pathname))) return send(res, 404, { error: "Not found" })
  } catch (err) {
    console.error(err)
    return send(res, 500, { error: PRODUCTION ? "Internal server error" : err.message })
  }
})

server.listen(PORT, "0.0.0.0", () => console.log("NutriLog server listening on port " + PORT))

const shutdown = async () => {
  server.close()
  await sql.end({ timeout: 5 })
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
