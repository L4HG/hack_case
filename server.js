// ============================================================
// Сервер записи команд на кейсы хакатона.
// Node.js + Express, хранение — JSON-файл (атомарная запись).
// Однопоточная модель Node гарантирует отсутствие гонок:
// проверка лимита и запись происходят синхронно.
//
// ВАЖНО: между проверкой лимита и signups.push() не должно
// появиться ни одного await — иначе две команды смогут занять
// одно последнее место. См. openspec/specs/case-signup/spec.md.
// ============================================================

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { event, tracks, cases } = require("./cases");
const { teams } = require("./teams");

// ---------- Конфигурация (всё из окружения, см. .env.example) ----------
const num = (name, def) => {
  const v = Number.parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
};
const str = (name, def) => (process.env[name] || "").trim() || def;

// "1" / "2" — сколько прокси-хопов доверять; "true"/"false"; либо строка вида "loopback".
const parseTrustProxy = (raw) => {
  if (raw === "true") return true;
  if (raw === "false") return false;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : raw;
};

const PORT = num("PORT", 3000);
const ADMIN_TOKEN = str("ADMIN_TOKEN", "change-me-please");
const DATA_DIR = str("DATA_DIR", path.join(__dirname, "data"));
const MAX_TABLE = num("MAX_TABLE", 150);
const BODY_LIMIT = str("BODY_LIMIT", "10kb");
const STATIC_MAX_AGE = str("STATIC_MAX_AGE", "1m");
const POLL_INTERVAL_MS = num("POLL_INTERVAL_MS", 3000);
const ADMIN_POLL_INTERVAL_MS = num("ADMIN_POLL_INTERVAL_MS", 10000);
const LOW_SEATS_THRESHOLD = num("LOW_SEATS_THRESHOLD", 3);
const TRUST_PROXY = parseTrustProxy(str("TRUST_PROXY", "1"));
const RATE_LIMIT_WINDOW_MS = num("RATE_LIMIT_WINDOW_MS", 60000);
const RATE_LIMIT_MAX = num("RATE_LIMIT_MAX", 10);
const SIGNUP_GLOBAL_RPS = num("SIGNUP_GLOBAL_RPS", 20);

const DATA_FILE = path.join(DATA_DIR, "signups.json");

if (ADMIN_TOKEN === "change-me-please") {
  console.warn(
    "\n!!! ADMIN_TOKEN не задан — админка открыта всем, кто знает адрес /admin.\n" +
      "!!! Задайте ADMIN_TOKEN в окружении перед публикацией сервиса.\n"
  );
}

// ---------- Хранилище ----------
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let signups = [];
try {
  if (fs.existsSync(DATA_FILE)) {
    signups = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
} catch (e) {
  console.error("Не удалось прочитать данные, стартуем с пустого списка:", e.message);
}

function persist() {
  // атомарно: пишем во временный файл, потом переименовываем
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(signups, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- Помощники ----------
const caseById = Object.fromEntries(cases.map((c) => [c.id, c]));
const teamByTable = Object.fromEntries(teams.map((t) => [t.table, t.team]));

function counts() {
  const m = {};
  for (const c of cases) m[c.id] = 0;
  for (const s of signups) if (m[s.caseId] !== undefined) m[s.caseId]++;
  return m;
}

function publicState() {
  const m = counts();
  return {
    event,
    tracks,
    cases: cases.map((c) => ({
      id: c.id,
      track: c.track,
      title: c.title,
      situation: c.situation,
      task: c.task,
      gets: c.gets,
      deliver: c.deliver,
      limit: c.limit,
      taken: m[c.id],
      left: Math.max(0, c.limit - m[c.id]),
      full: m[c.id] >= c.limit,
    })),
    totalTeams: signups.length,
    // Настройки для фронта — чтобы не дублировать константы в HTML.
    pollMs: POLL_INTERVAL_MS,
    adminPollMs: ADMIN_POLL_INTERVAL_MS,
    maxTable: MAX_TABLE,
    // С какого числа свободных мест кейс подсвечивается как «мест мало».
    lowSeats: LOW_SEATS_THRESHOLD,
    updatedAt: new Date().toISOString(),
  };
}

const clean = (v, max = 200) =>
  String(v || "").replace(/\s+/g, " ").trim().slice(0, max);

// ---------- Приложение ----------
const app = express();
app.disable("x-powered-by");
// За nginx без этого req.ip одинаков у всех клиентов и лимитер забанит всех разом.
// Значение — число доверенных хопов, а не true: иначе клиент подделает X-Forwarded-For.
app.set("trust proxy", TRUST_PROXY);
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: STATIC_MAX_AGE }));

// ---------- Защита записи от абьюза ----------
// Столов всего MAX_TABLE, и один стол = одна запись, поэтому скрипт мог бы
// занять большую часть мест за секунды. Лимитер вешается ТОЛЬКО на запись:
// на /api/state 100 req/s — это штатный режим 300 открытых вкладок.
const rateBuckets = new Map();
let globalWindowStart = 0;
let globalCount = 0;

function rateLimitSignup(req, res, next) {
  const now = Date.now();

  // Предохранитель на случай абьюза с разных IP.
  if (now - globalWindowStart >= 1000) {
    globalWindowStart = now;
    globalCount = 0;
  }
  globalCount++;
  if (globalCount > SIGNUP_GLOBAL_RPS) {
    res.set("Retry-After", "1");
    return res.status(429).json({ error: "Сейчас слишком много запросов. Подождите секунду и попробуйте ещё раз." });
  }

  const ip = req.ip || "unknown";
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > RATE_LIMIT_MAX) {
    const retry = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.set("Retry-After", String(retry));
    return res.status(429).json({ error: `Слишком много попыток записи. Попробуйте через ${retry} с.` });
  }
  next();
}

// Чистим протухшие корзины, чтобы Map не росла бесконечно.
setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of rateBuckets) if (now >= b.resetAt) rateBuckets.delete(ip);
}, RATE_LIMIT_WINDOW_MS).unref();

// Живой статус мест (поллинг с фронта)
app.get("/api/state", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(publicState());
});

// Реестр столов -> команд (для автоподстановки в форме)
app.get("/api/teams", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ teams });
});

// Проверка живости для healthcheck в docker-compose
app.get("/healthz", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, signups: signups.length, uptime: Math.round(process.uptime()) });
});

// Запись команды
app.post("/api/signup", rateLimitSignup, (req, res) => {
  const tableRaw = req.body.table;
  const table = Number.parseInt(tableRaw, 10);
  const captain = clean(req.body.captain, 100);
  const contact = clean(req.body.contact, 150);
  const caseId = clean(req.body.caseId, 10);
  let team = clean(req.body.team, 100);

  if (!Number.isInteger(table) || table < 1 || table > MAX_TABLE || !captain || !contact || !caseId) {
    return res.status(400).json({ error: `Заполните все поля (номер стола от 1 до ${MAX_TABLE}).` });
  }
  const c = caseById[caseId];
  if (!c) return res.status(400).json({ error: "Такого кейса нет." });

  // Если стол есть в реестре — берём каноничное имя из базы, не доверяя вводу с клиента
  if (teamByTable[table]) {
    team = teamByTable[table];
  } else if (!team) {
    return res.status(400).json({ error: "Стол не найден в реестре — укажите название команды вручную." });
  }

  if (signups.some((s) => s.table === table)) {
    return res.status(409).json({
      error: "Этот стол уже записан на кейс. Одна команда — один кейс.",
    });
  }

  // Проверка лимита и запись — синхронно, гонки невозможны
  const taken = signups.filter((s) => s.caseId === caseId).length;
  if (taken >= c.limit) {
    return res.status(409).json({ error: "Мест на этот кейс больше нет. Выберите другой." });
  }

  const rec = {
    id: crypto.randomUUID(),
    caseId,
    table,
    team,
    captain,
    contact,
    createdAt: new Date().toISOString(),
  };
  signups.push(rec);
  try {
    persist();
  } catch (e) {
    signups.pop();
    console.error("Ошибка записи на диск:", e);
    return res.status(500).json({ error: "Ошибка сервера, попробуйте ещё раз." });
  }
  res.json({ ok: true, caseTitle: c.title, team, left: c.limit - taken - 1 });
});

// ---------- Админка ----------
// Сравнение через постоянное время: хэшируем оба значения, чтобы длина
// введённого токена тоже не утекала через timingSafeEqual.
const adminTokenHash = crypto.createHash("sha256").update(ADMIN_TOKEN).digest();

function tokenMatches(candidate) {
  if (typeof candidate !== "string" || !candidate) return false;
  const h = crypto.createHash("sha256").update(candidate).digest();
  return crypto.timingSafeEqual(h, adminTokenHash);
}

function checkToken(req, res) {
  const t = req.headers["x-admin-token"] || req.query.token;
  if (!tokenMatches(t)) {
    res.status(403).json({ error: "Неверный токен." });
    return false;
  }
  return true;
}

app.get("/api/admin/data", (req, res) => {
  if (!checkToken(req, res)) return;
  res.set("Cache-Control", "no-store");
  res.json({ state: publicState(), signups });
});

app.delete("/api/admin/signup/:id", (req, res) => {
  if (!checkToken(req, res)) return;
  const before = signups;
  const next = signups.filter((s) => s.id !== req.params.id);
  if (next.length === before.length) return res.status(404).json({ error: "Запись не найдена." });
  signups = next;
  try {
    persist();
  } catch (e) {
    signups = before; // откатываем память к состоянию диска
    console.error("Ошибка записи на диск:", e);
    return res.status(500).json({ error: "Ошибка сервера, попробуйте ещё раз." });
  }
  res.json({ ok: true });
});

app.get("/api/export.csv", (req, res) => {
  if (!checkToken(req, res)) return;
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = [
    ["Кейс", "Название кейса", "№ стола", "Команда", "Капитан", "Контакт", "Время записи"],
    ...signups
      .slice()
      .sort((a, b) => Number(a.caseId) - Number(b.caseId) || a.createdAt.localeCompare(b.createdAt))
      .map((s) => [
        s.caseId,
        caseById[s.caseId] ? caseById[s.caseId].title : "?",
        s.table ?? "",
        s.team,
        s.captain,
        s.contact,
        s.createdAt,
      ]),
  ];
  const csv = "﻿" + rows.map((r) => r.map(esc).join(";")).join("\r\n");
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", 'attachment; filename="hackathon-signups.csv"');
  res.send(csv);
});

app.get("/admin", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "admin.html"))
);

app.get("/board", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "board.html"))
);

app.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
  console.log(`Админка: http://localhost:${PORT}/admin`);
});
