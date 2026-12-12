require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const TelegramBot = require('node-telegram-bot-api');
const XLSX = require('xlsx');

const SCHEDULES_FILE = path.join(__dirname, 'schedules.json');
const SCHEDULES_BACKUP_FILE = path.join(__dirname, 'schedules.backup.json');
let ROOMS_DB = {};
try {
  ROOMS_DB = require('./rooms.json');
} catch {
  ROOMS_DB = {};
}

function loadSchedulesFromDisk() {
  try {
    return JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
  } catch (err) {
    console.error("schedules.json o'qishda xato:", err.message);
    return {};
  }
}

let SCHEDULES = loadSchedulesFromDisk();
let GROUP_NAMES = Object.keys(SCHEDULES);
const USER_SCHEDULES_FILE = path.join(__dirname, 'user_schedules.json');
const USER_PROFILES_FILE = path.join(__dirname, 'user_profiles.json');
const BOT_STATS_FILE = path.join(__dirname, 'bot_stats.json');
const BLOCKED_USERS_FILE = path.join(__dirname, 'blocked_users.json');
const BOT_STARTED_AT = Date.now();
const IS_SESSION_MODE = String(process.env.SESSION_MODE || '').toLowerCase() === 'true';

// ==================== SUPABASE BULUTLI BAZA (DOIMIY SAQLASH) ====================
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';

function getSupabaseHeaders(extra = {}) {
  const h = { 'apikey': SUPABASE_KEY, ...extra };
  if (SUPABASE_KEY.startsWith('eyJ')) h['Authorization'] = `Bearer ${SUPABASE_KEY}`;
  return h;
}

async function supabaseUpsert(key, value) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_storage`, {
      method: 'POST',
      headers: getSupabaseHeaders({
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      }),
      body: JSON.stringify({ key, value, updated_at: new Date().toISOString() })
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      console.warn(`Supabase saqlash ogohlantirishi (${key}):`, res.status, errTxt);
    }
  } catch (err) {
    console.warn(`Supabase saqlash xatosi (${key}):`, err.message);
  }
}

async function supabaseLoadAll() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_storage?select=key,value`, {
      headers: getSupabaseHeaders()
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      console.warn('Supabase yuklash ogohlantirishi:', res.status, errTxt);
      return;
    }
    const rows = await res.json();
    let loadedKeys = [];
    for (const row of rows) {
      if (row.key === 'user_schedules' && row.value && typeof row.value === 'object') {
        userSchedulePrefs.clear();
        for (const [k, v] of Object.entries(row.value)) userSchedulePrefs.set(k, v);
        fs.writeFileSync(USER_SCHEDULES_FILE, JSON.stringify(row.value, null, 2), 'utf8');
        loadedKeys.push('user_schedules');
      } else if (row.key === 'user_profiles' && row.value && typeof row.value === 'object') {
        userProfiles.clear();
        for (const [k, v] of Object.entries(row.value)) userProfiles.set(k, v);
        fs.writeFileSync(USER_PROFILES_FILE, JSON.stringify(row.value, null, 2), 'utf8');
        loadedKeys.push('user_profiles');
      } else if (row.key === 'blocked_users' && Array.isArray(row.value)) {
        blockedUsers.clear();
        for (const id of row.value) blockedUsers.add(String(id));
        fs.writeFileSync(BLOCKED_USERS_FILE, JSON.stringify(row.value, null, 2), 'utf8');
        loadedKeys.push('blocked_users');
      } else if (row.key === 'user_langs' && row.value && typeof row.value === 'object') {
        if (typeof replaceAllLangs === 'function') replaceAllLangs(row.value);
        loadedKeys.push('user_langs');
      } else if (row.key === 'bot_stats' && row.value && typeof row.value === 'object') {
        botStats = { totalActions: 0, users: {}, commands: {}, daily: {}, ...row.value };
        fs.writeFileSync(BOT_STATS_FILE, JSON.stringify(botStats, null, 2), 'utf8');
        loadedKeys.push('bot_stats');
      } else if (row.key === 'schedules' && row.value && typeof row.value === 'object' && Object.keys(row.value).length > 0) {
        SCHEDULES = row.value;
        GROUP_NAMES = Object.keys(SCHEDULES);
        ALL_ROOMS = computeAllRooms(SCHEDULES);
        TEACHERS_LIST = buildTeacherIndex();
        fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(row.value, null, 2), 'utf8');
        loadedKeys.push('schedules');
      }
    }
    console.log(`☁️ Supabase bazasidan yuklandi: ${loadedKeys.length ? loadedKeys.join(', ') : 'bo‘sh (yangi)'}`);
  } catch (err) {
    console.warn('Supabase ulanish xatosi:', err.message);
  }
}
const {
  getLang,
  hasSelectedLang,
  setLang,
  setLangPersistHandler,
  replaceAllLangs,
  getLangStats,
  localizeText,
  localizeMarkup,
  MODES_BY_LANG,
  MAIN_KEYBOARDS,
  getQuickActionMarkup,
  getStudyActionMarkup,
  QUICK_PROMPTS_BY_LANG,
  DAY_LABELS,
  DAY_SHORT,
  FLOOR_INFO,
  tr
} = require('./i18n');

const token = process.env.TELEGRAM_BOT_TOKEN;
const apiKey = process.env.GEMINI_API_KEY;

if (!token || token.includes('BU_YERGA')) {
  console.error("XATOLIK: .env faylida TELEGRAM_BOT_TOKEN kiritilmagan!");
  process.exit(1);
}

if (!apiKey || apiKey.includes('BU_YERGA')) {
  console.error("XATOLIK: .env faylida GEMINI_API_KEY kiritilmagan!");
  process.exit(1);
}

// Shaxsiy himoya (Whitelist): agar ALLOWED_USER_IDS berilgan bo'lsa, faqat shu ID larga ruxsat beriladi
const ALLOWED_IDS = new Set(
  (process.env.ALLOWED_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

const ADMIN_IDS = new Set(
  (process.env.ADMIN_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

function isAdmin(userId) {
  const idStr = String(userId || '');
  if (ADMIN_IDS.size > 0) return ADMIN_IDS.has(idStr);
  if (ALLOWED_IDS.size > 0) return ALLOWED_IDS.has(idStr);
  return false;
}

const bot = new TelegramBot(token, { polling: true });

// Guruh chatlarida (chatId < 0) Telegram web_app tugmalarini taqiqlaydi (BUTTON_TYPE_INVALID)
function sanitizeMarkupForChat(chatId, markup) {
  if (!markup || Number(chatId) >= 0) return markup;
  if (!Array.isArray(markup.inline_keyboard)) return markup;
  const cleaned = markup.inline_keyboard
    .map((row) => row.filter((btn) => !btn.web_app))
    .filter((row) => row.length > 0);
  return { ...markup, inline_keyboard: cleaned };
}

// O'zbek (Kirill) rejimi uchun chiqish xabarlari va tugmalarni avtomatik kirillchaga o'tkazish
const _origSendMessage = bot.sendMessage.bind(bot);
bot.sendMessage = (chatId, text, options = {}) => {
  const lang = getLang(chatId);
  const cleanOpts = { ...options };
  delete cleanOpts._skipAutoCyrl;
  if (cleanOpts.reply_markup) cleanOpts.reply_markup = sanitizeMarkupForChat(chatId, cleanOpts.reply_markup);
  if (lang === 'uz_cyrl' && !options._skipAutoCyrl) {
    if (cleanOpts.reply_markup) cleanOpts.reply_markup = localizeMarkup(lang, cleanOpts.reply_markup);
    return _origSendMessage(chatId, localizeText(lang, text), cleanOpts);
  }
  return _origSendMessage(chatId, text, cleanOpts);
};

const _origEditMessageText = bot.editMessageText.bind(bot);
bot.editMessageText = (text, options = {}) => {
  const chatId = options.chat_id;
  const lang = chatId ? getLang(chatId) : 'uz';
  const cleanOpts = { ...options };
  delete cleanOpts._skipAutoCyrl;
  if (cleanOpts.reply_markup) cleanOpts.reply_markup = sanitizeMarkupForChat(chatId, cleanOpts.reply_markup);
  if (lang === 'uz_cyrl' && !options._skipAutoCyrl) {
    if (cleanOpts.reply_markup) cleanOpts.reply_markup = localizeMarkup(lang, cleanOpts.reply_markup);
    return _origEditMessageText(localizeText(lang, text), cleanOpts);
  }
  return _origEditMessageText(text, cleanOpts);
};

const _origEditMessageReplyMarkup = bot.editMessageReplyMarkup.bind(bot);
bot.editMessageReplyMarkup = (replyMarkup, options = {}) => {
  const chatId = options.chat_id;
  const lang = chatId ? getLang(chatId) : 'uz';
  let safeMarkup = sanitizeMarkupForChat(chatId, replyMarkup);
  if (lang === 'uz_cyrl' && !options._skipAutoCyrl) {
    safeMarkup = localizeMarkup(lang, safeMarkup);
  }
  return _origEditMessageReplyMarkup(safeMarkup, options);
};

// Bot ma'lumotlari (guruhlarda @username ni aniqlash uchun)
let botInfo = { id: null, username: '' };
bot.getMe()
  .then((me) => {
    botInfo = { id: me.id, username: me.username || '' };
    console.log(`🤖 Bot username: @${botInfo.username} (ID: ${botInfo.id})`);
  })
  .catch((err) => console.warn("getMe xatosi:", err.message));

// 24/7 bulutli serverlar (Render, Koyeb, Railway) uchun HTTP port ochib turish
const PORT = process.env.PORT || 3000;
const WEBAPP_BASE_URL = (process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const WEBAPP_FILE = path.join(__dirname, 'webapp.html');
const SCHEDULE_APP_FILE = path.join(__dirname, 'schedule_app.html');
const FOCUS_APP_FILE = path.join(__dirname, 'focus_app.html');
const ROOMS_APP_FILE = path.join(__dirname, 'rooms_app.html');

const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0];
  if (reqPath === '/app' || reqPath === '/gpa-app') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(WEBAPP_FILE, 'utf8'));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('webapp.html topilmadi');
    }
  }
  if (reqPath === '/schedule-app') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(SCHEDULE_APP_FILE, 'utf8'));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('schedule_app.html topilmadi');
    }
  }
  if (reqPath === '/focus-app') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(FOCUS_APP_FILE, 'utf8'));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('focus_app.html topilmadi');
    }
  }
  if (reqPath === '/rooms-app') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(ROOMS_APP_FILE, 'utf8'));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('rooms_app.html topilmadi');
    }
  }
  if (reqPath === '/snow.js') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'snow.js'), 'utf8'));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end('');
    }
  }
  if (reqPath === '/api/rooms') {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { weekday, hhmm } = getTashkentTimeInfo();
    const defaultShift = hhmm >= '17:00' ? 'eve' : 'day';
    const shift = reqUrl.searchParams.get('shift') === 'day' ? 'day' : (reqUrl.searchParams.get('shift') === 'eve' ? 'eve' : defaultShift);
    const activeDay = WEEKDAYS.includes(weekday) ? weekday : 'Monday';
    const { slot, status } = getActiveOrNextSlot(hhmm, shift);
    const busyObj = {};
    const bMap = getBusyRoomsMap(activeDay, slot);
    for (const [k, v] of bMap.entries()) {
      busyObj[k] = { ...v, group: formatGroupDisplayName(v.group) };
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ rooms: ROOMS_DB, busy: busyObj, slot, status, shift, weekday: activeDay }));
  }
  if (reqPath === '/api/schedule') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(SCHEDULES));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('🤖 IUSI Telegram Bot 24/7 faol ishlamoqda!');
});
server.on('error', (err) => {
  console.warn(`HTTP server port (${PORT}) ogohlantirishi:`, err.message);
});
server.listen(PORT, () => {
  console.log(`🌐 Healthcheck server port ${PORT} da tinglamoqda.`);
});

// Barqaror va tezkor modellar ro'yxati
const MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.8-flash'
];

const TTS_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts'
];

const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB limit

function getModes(chatId) {
  return MODES_BY_LANG[getLang(chatId)] || MODES_BY_LANG.uz;
}

// Xotira saqlagichlar
const chatHistories = new Map();
const chatModes = new Map();
const sentRawMessages = new Map();
const activeReminders = new Map();
const pendingProfileEdit = new Map();
const pendingGroupType = new Set();
const pendingScheduleUpload = new Map();
const pendingParsedSchedules = new Map();

function loadUserProfiles() {
  try {
    if (fs.existsSync(USER_PROFILES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(USER_PROFILES_FILE, 'utf8'));
      return new Map(Object.entries(raw));
    }
  } catch (err) {
    console.warn("user_profiles.json o'qishda xato:", err.message);
  }
  return new Map();
}

const userProfiles = loadUserProfiles();

function saveUserProfiles() {
  try {
    const obj = Object.fromEntries(userProfiles.entries());
    fs.writeFileSync(USER_PROFILES_FILE, JSON.stringify(obj, null, 2), 'utf8');
    supabaseUpsert('user_profiles', obj);
  } catch (err) {
    console.warn("user_profiles.json saqlashda xato:", err.message);
  }
}

function loadBlockedUsers() {
  try {
    if (fs.existsSync(BLOCKED_USERS_FILE)) {
      const arr = JSON.parse(fs.readFileSync(BLOCKED_USERS_FILE, 'utf8'));
      if (Array.isArray(arr)) return new Set(arr.map(String));
    }
  } catch (err) {
    console.warn("blocked_users.json o'qishda xato:", err.message);
  }
  return new Set();
}

const blockedUsers = loadBlockedUsers();

function saveBlockedUsers() {
  try {
    const arr = [...blockedUsers];
    fs.writeFileSync(BLOCKED_USERS_FILE, JSON.stringify(arr, null, 2), 'utf8');
    supabaseUpsert('blocked_users', arr);
  } catch (err) {
    console.warn("blocked_users.json saqlashda xato:", err.message);
  }
}

function banUserById(targetId) {
  const uid = String(targetId || '').trim();
  if (!uid || isAdmin(uid)) return false;
  blockedUsers.add(uid);
  saveBlockedUsers();
  if (userSchedulePrefs.delete(uid)) saveSchedulePrefs();
  chatHistories.delete(Number(uid));
  chatHistories.delete(uid);
  return true;
}

function unbanUserById(targetId) {
  const uid = String(targetId || '').trim();
  if (!uid) return false;
  const removed = blockedUsers.delete(uid);
  if (removed) saveBlockedUsers();
  return removed;
}

// ==================== STATISTIKA VA BOSHQARUV MODULI (/stat) ====================
function loadBotStats() {
  try {
    if (fs.existsSync(BOT_STATS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(BOT_STATS_FILE, 'utf8'));
      return {
        totalActions: Number(raw.totalActions) || 0,
        users: (raw.users && typeof raw.users === 'object') ? raw.users : {},
        commands: (raw.commands && typeof raw.commands === 'object') ? raw.commands : {},
        daily: (raw.daily && typeof raw.daily === 'object') ? raw.daily : {}
      };
    }
  } catch (err) {
    console.warn("bot_stats.json o'qishda xato:", err.message);
  }
  return { totalActions: 0, users: {}, commands: {}, daily: {} };
}

let botStats = loadBotStats();
let statsSaveTimer = null;

function saveBotStatsImmediate() {
  if (statsSaveTimer) {
    clearTimeout(statsSaveTimer);
    statsSaveTimer = null;
  }
  try {
    fs.writeFileSync(BOT_STATS_FILE, JSON.stringify(botStats, null, 2), 'utf8');
    supabaseUpsert('bot_stats', botStats);
  } catch (err) {
    console.warn("bot_stats.json saqlashda xato:", err.message);
  }
}

function scheduleBotStatsSave() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null;
    saveBotStatsImmediate();
  }, 5000);
}

function trackStat(msgOrFrom, featureKey) {
  try {
    const from = msgOrFrom?.from || msgOrFrom;
    const uid = String(from?.id || '');
    if (!uid) return;
    const { dateStr } = getTashkentTimeInfo();

    botStats.totalActions += 1;
    botStats.commands[featureKey] = (botStats.commands[featureKey] || 0) + 1;
    botStats.daily[dateStr] = (botStats.daily[dateStr] || 0) + 1;

    // Oxirgi 30 kunni saqlaymiz
    const dailyKeys = Object.keys(botStats.daily).sort();
    while (dailyKeys.length > 30) {
      const oldest = dailyKeys.shift();
      delete botStats.daily[oldest];
    }

    const prev = botStats.users[uid];
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || 'User';
    if (!prev) {
      botStats.users[uid] = {
        name,
        username: from.username || '',
        firstSeen: dateStr,
        lastSeen: dateStr,
        actions: 1
      };
    } else {
      prev.name = name;
      if (from.username) prev.username = from.username;
      prev.lastSeen = dateStr;
      prev.actions = (prev.actions || 0) + 1;
    }

    scheduleBotStatsSave();
  } catch {
    // Statistikadagi xato bot ishiga ta'sir qilmasligi kerak
  }
}

function rememberSentMessage(messageId, rawText) {
  if (!messageId || !rawText) return;
  sentRawMessages.set(messageId, rawText);
  if (sentRawMessages.size > 200) {
    const oldestKey = sentRawMessages.keys().next().value;
    sentRawMessages.delete(oldestKey);
  }
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getMode(chatId) {
  return chatModes.get(chatId) || 'assistant';
}

function getHistory(chatId) {
  return chatHistories.get(chatId) || [];
}

function pushHistory(chatId, role, text) {
  const history = getHistory(chatId);
  history.push({ role, parts: [{ text }] });
  if (history.length > 20) history.splice(0, history.length - 20);
  chatHistories.set(chatId, history);
}

function getSystemPrompt(chatId, userId, overrideMode = null) {
  const lang = getLang(chatId);
  const modeKey = overrideMode || getMode(chatId);
  const modes = getModes(chatId);
  let prompt = (modes[modeKey] || modes.assistant).prompt;
  const profile = userProfiles.get(String(userId));
  if (profile) {
    prompt += lang === 'ru'
      ? `\n\nЛичная информация о пользователе (адаптируй ответы под неё): ${profile}`
      : `\n\nFoydalanuvchi haqida shaxsiy ma'lumot (javoblarni shunga moslashtir): ${profile}`;
  }
  return prompt;
}

function isAuthorized(userId) {
  const idStr = String(userId || '');
  if (blockedUsers.has(idStr) && !isAdmin(userId)) return false;
  if (ALLOWED_IDS.size === 0) return true;
  return ALLOWED_IDS.has(idStr);
}

function isGroupChat(msg) {
  return msg.chat && (msg.chat.type === 'group' || msg.chat.type === 'supergroup');
}

console.log("======================================");
console.log("🤖 Gemini Telegram Super-Bot ishga tushdi!");
console.log("Asosiy model:", MODELS[0]);
console.log("Shaxsiy himoya (Whitelist):", ALLOWED_IDS.size > 0 ? `YOQILGAN (${ALLOWED_IDS.size} ta ID)` : "O'CHIRILGAN (barcha uchun ochiq)");
console.log("======================================");

// Telegram chap tomondagi Menu tugmasini sozlash (O'zbekcha va Ruscha)
bot.setMyCommands([
  { command: 'jadval', description: '📅 Dars jadvali (guruh tanlash va ko‘rish)' },
  { command: 'xona', description: '🚪 Xonalar: bo‘sh aud., dekanat, kutubxona (/xona 210)' },
  { command: 'ustoz', description: "👨‍🏫 O'qituvchini topish (/ustoz Ism)" },
  { command: 'gpa', description: '📊 GPA ball kalkulyatori (/gpa 4:88, 6:76)' },
  { command: 'fokus', description: '🍅 Pomodoro dars taymeri (/fokus 25)' },
  { command: 'karta', description: '🃏 Imtihon uchun Flashcard (/karta Fizika)' },
  { command: 'mode', description: "🎭 Rejimni tanlash (O'qituvchi, Dasturchi...)" },
  { command: 'test', description: '📝 Interaktiv test / viktorina (/test Fizika)' },
  { command: 'eslat', description: '⏰ Eslatma qo‘yish (/eslat 15m Dars)' },
  { command: 'wiki', description: '📖 Wikipedia qidiruv (/wiki Amir Temur)' },
  { command: 'qr', description: '📱 QR-kod yaratish (/qr https://t.me)' },
  { command: 'profile', description: '👤 Shaxsiy profilni sozlash' },
  { command: 'settings', description: '⚙️ Sozlamalar (til, bildirishnomalar, profil)' },
  { command: 'lang', description: "🌐 Tilni o'zgartirish (O'zbekcha / Русский)" },
  { command: 'clear', description: '🧹 Suhbat tarixini tozalash' },
  { command: 'about', description: '👨‍💻 Loyiha va muallif haqida' },
  { command: 'help', description: "ℹ️ Yordam va qo'llanma" }
]).catch((err) => console.warn("Menu sozlashda ogohlantirish:", err.message));

bot.setMyCommands([
  { command: 'jadval', description: '📅 Расписание занятий (выбор группы)' },
  { command: 'xona', description: '🚪 Кабинеты: свободные ауд., деканат, ИРЦ (/xona 210)' },
  { command: 'ustoz', description: '👨‍🏫 Поиск преподавателя (/ustoz Имя)' },
  { command: 'gpa', description: '📊 Калькулятор GPA (/gpa 4:88, 6:76)' },
  { command: 'fokus', description: '🍅 Таймер Помодоро (/fokus 25)' },
  { command: 'karta', description: '🃏 Карточки для экзамена (/karta Физика)' },
  { command: 'mode', description: '🎭 Выбор режима ИИ (Учитель, Программист...)' },
  { command: 'test', description: '📝 Интерактивный тест (/test Физика)' },
  { command: 'eslat', description: '⏰ Напоминание (/eslat 15m Пара)' },
  { command: 'wiki', description: '📖 Поиск в Википедии (/wiki Амир Темур)' },
  { command: 'qr', description: '📱 Создать QR-код (/qr https://t.me)' },
  { command: 'profile', description: '👤 Настроить личный профиль' },
  { command: 'settings', description: '⚙️ Настройки (язык, уведомления, профиль)' },
  { command: 'lang', description: '🌐 Сменить язык (O‘zbekcha / Русский)' },
  { command: 'clear', description: '🧹 Очистить историю диалога' },
  { command: 'about', description: '👨‍💻 О проекте и авторе' },
  { command: 'help', description: 'ℹ️ Помощь и инструкция' }
], { language_code: 'ru' }).catch((err) => console.warn("RU Menu sozlashda ogohlantirish:", err.message));

// "Bu bot nimalar qila oladi?" (Startdan oldingi tavsif) va "About" matnini avtomatik yangilash
(async function updateBotDescriptions() {
  const uzDesc =
    "🎓 IUSI — Xalqaro Ijtimoiy Innovatsiyalar Universiteti talabalari uchun yordamchi bot.\n\n" +
    "📅 Dars jadvali va eslatmalar\n" +
    "🚪 Bo‘sh xonalar va ustozlar jadvali\n" +
    "🤖 O‘qishda yordam beruvchi AI yordamchi\n\n" +
    "Boshlash uchun START tugmasini bosing 👇";

  const ruDesc =
    "🎓 Бот-помощник для студентов IUSI (Международного университета социальных инноваций).\n\n" +
    "📅 Расписание пар и напоминания\n" +
    "🚪 Свободные аудитории и преподаватели\n" +
    "🤖 Умный ИИ-помощник для учёбы\n\n" +
    "Нажмите START, чтобы начать 👇";

  const uzShort = "🎓 IUSI (Xalqaro Ijtimoiy Innovatsiyalar Universiteti) talabalari uchun dars jadvali, bo‘sh xonalar va AI yordamchi bot.";
  const ruShort = "🎓 ИИ-помощник для студентов IUSI: расписание пар, свободные аудитории, преподаватели, GPA и учёба.";

  const postTg = (method, body) =>
    fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).catch(() => {});

  // BotFather orqali qo'lda o'rnatilgan tavsiflar qayta yozilmasligi uchun o'chirilgan:
  // await postTg('setMyDescription', { description: uzDesc });
  // await postTg('setMyDescription', { description: ruDesc, language_code: 'ru' });
  // await postTg('setMyShortDescription', { short_description: uzShort });
  // await postTg('setMyShortDescription', { short_description: ruShort, language_code: 'ru' });
})();

// LaTeX ni Unicode ga tozalash
function cleanLatexToUnicode(text) {
  const subMap = { '0':'₀','1':'₁','2':'₂','3':'₃','4':'₄','5':'₅','6':'₆','7':'₇','8':'₈','9':'₉' };
  const supMap = { '0':'⁰','1':'¹','2':'²','3':'³','4':'⁴','5':'⁵','6':'⁶','7':'⁷','8':'⁸','9':'⁹' };

  return text
    .replace(/\$\$([\s\S]+?)\$\$/g, '$1')
    .replace(/\$([^$\n]+?)\$/g, '$1')
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1 / $2')
    .replace(/\\text\{([^{}]+)\}/g, '$1')
    .replace(/\\mathrm\{([^{}]+)\}/g, '$1')
    .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
    .replace(/\\cdot/g, '·')
    .replace(/\\times/g, '×')
    .replace(/\\div/g, '÷')
    .replace(/\\pm/g, '±')
    .replace(/\\approx/g, '≈')
    .replace(/\\neq/g, '≠')
    .replace(/\\leq/g, '≤')
    .replace(/\\geq/g, '≥')
    .replace(/\^\\circ/g, '°')
    .replace(/\\circ/g, '°')
    .replace(/_\{([0-9]+)\}/g, (_, d) => d.split('').map(c => subMap[c] || c).join(''))
    .replace(/_([0-9])/g, (_, d) => subMap[d] || d)
    .replace(/\^\{([0-9]+)\}/g, (_, d) => d.split('').map(c => supMap[c] || c).join(''))
    .replace(/\^([0-9])/g, (_, d) => supMap[d] || d);
}

// Markdown ni Telegram HTML formatiga o'tkazish
function markdownToTelegramHtml(text) {
  let out = cleanLatexToUnicode(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  out = out.replace(/```(?:\w+)?\n?([\s\S]*?)```/g, '<pre><code>$1</code></pre>');
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  out = out.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  out = out.replace(/^\s*[\*\-]\s+/gm, '• ');
  out = out.replace(/\*\*([\s\S]+?)\*\*/g, '<b>$1</b>');
  out = out.replace(/(?<!\*)\*([^\s*][^*\n]*?[^\s*]|\S)\*(?!\*)/g, '<i>$1</i>');

  return out;
}

// Word (.doc) hujjat yaratish uchun HTML shablon
function buildWordHtmlDocument(rawMarkdown) {
  const bodyHtml = markdownToTelegramHtml(rawMarkdown)
    .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, '<pre style="background:#f3f4f6;padding:10px;border-radius:4px;font-family:Consolas,monospace;">$1</pre>')
    .replace(/\n/g, '<br>\n');

  return `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>Gemini Javobi</title>
<style>
  body { font-family: 'Calibri', 'Arial', sans-serif; font-size: 12pt; line-height: 1.6; color: #111827; margin: 24px; }
  code { background: #f3f4f6; padding: 2px 4px; font-family: Consolas, monospace; }
</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

// TTS uchun oddiy toza matn tayyorlash
function cleanTextForSpeech(text) {
  return cleanLatexToUnicode(text)
    .replace(/```[\s\S]*?```/g, ' kod bloki. ')
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}

// Raw PCM kelib qolsa WAV sarlavha qo'shish (ehtiyot chorasi)
function wrapPcmAsWav(pcmBuffer, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

async function synthesizeSpeech(text) {
  const speechText = cleanTextForSpeech(text);
  if (!speechText) throw new Error("Ovozga aylantirish uchun matn topilmadi.");

  let lastError = null;
  for (const modelName of TTS_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `Read the following text aloud naturally and clearly:\n\n${speechText}` }] }],
          generationConfig: { responseModalities: ['AUDIO'] }
        })
      });
      const data = await res.json();
      const audioPart = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (res.ok && audioPart) {
        let buf = Buffer.from(audioPart.inlineData.data, 'base64');
        const mime = (audioPart.inlineData.mimeType || '').toLowerCase();
        if (!mime.includes('wav') && buf.slice(0, 4).toString('ascii') !== 'RIFF') {
          buf = wrapPcmAsWav(buf);
        }
        return { buffer: buf, modelName };
      }
      lastError = data.error?.message || `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.message;
    }
  }
  throw new Error(lastError || "Ovoz yaratib bo'lmadi.");
}

async function sendFormattedMessage(chatId, text, replyToId = null, withActions = true) {
  const chunks = [];
  for (let i = 0; i < text.length; i += 3800) {
    chunks.push(text.substring(i, i + 3800));
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isLast = i === chunks.length - 1;
    const htmlChunk = markdownToTelegramHtml(chunk);
    const extraOptions = {};
    if (isLast && withActions) {
      extraOptions.reply_markup = (typeof withActions === 'object') ? withActions : getQuickActionMarkup(getLang(chatId));
    }
    if (i === 0 && replyToId) extraOptions.reply_to_message_id = replyToId;

    try {
      const sent = await bot.sendMessage(chatId, htmlChunk, { parse_mode: 'HTML', ...extraOptions });
      rememberSentMessage(sent.message_id, text);
    } catch {
      const cleanPlain = cleanLatexToUnicode(chunk).replace(/\*\*/g, '');
      const sent = await bot.sendMessage(chatId, cleanPlain, extraOptions);
      rememberSentMessage(sent.message_id, text);
    }
  }
}

async function downloadTelegramFile(fileId) {
  const fileLink = await bot.getFileLink(fileId);
  const res = await fetch(fileLink);
  if (!res.ok) {
    throw new Error(`Faylni yuklab bo'lmadi (HTTP ${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

async function fetchFreeWebSearchContext(query) {
  const q = String(query || '').trim();
  if (!q || q.length < 3 || q.length > 260) return '';
  const results = [];

  // 1. Google News RSS (eng yangi voqealar va sport/yangiliklar uchun, CAPTCHA siz)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const rssRes = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=uz&gl=UZ&ceid=UZ:uz`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    if (rssRes.ok) {
      const xml = await rssRes.text();
      const itemRe = /<item>[\s\S]*?<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/gi;
      const itemRePlain = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/gi;
      let m;
      while ((m = itemRe.exec(xml) || itemRePlain.exec(xml)) !== null && results.length < 4) {
        const title = m[1].replace(/<[^>]+>/g, '').trim();
        const dt = m[2].trim().slice(0, 16);
        if (title) results.push(`• [Yangilik ${dt}] ${title}`);
      }
    }
  } catch {}

  // 2. Inglizcha Google News RSS (xalqaro sport/turnirlar uchun)
  if (results.length < 2) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const rssEn = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`, {
        signal: controller.signal
      });
      clearTimeout(timer);
      if (rssEn.ok) {
        const xml = await rssEn.text();
        const itemRePlain = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/gi;
        let m;
        while ((m = itemRePlain.exec(xml)) !== null && results.length < 5) {
          const title = m[1].replace(/<!\[CDATA\[|\]\]>|<[^>]+>/g, '').trim();
          const dt = m[2].trim().slice(0, 16);
          if (title) results.push(`• [News ${dt}] ${title}`);
        }
      }
    } catch {}
  }

  // 3. DuckDuckGo HTML
  if (results.length < 2) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const ddgRes = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IUSIBot/1.0)' },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (ddgRes.ok) {
        const html = await ddgRes.text();
        const snippetRe = /<a[^>]+class="result__a"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = snippetRe.exec(html)) !== null && results.length < 5) {
          const title = m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          const snip = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          if (title && snip) results.push(`• ${title}: ${snip}`);
        }
      }
    } catch {}
  }

  // 4. Wikipedia (O'zbekcha)
  if (results.length === 0) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const wikiRes = await fetch(`https://uz.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&utf8=1&srlimit=2`, {
        signal: controller.signal
      });
      clearTimeout(timer);
      if (wikiRes.ok) {
        const wData = await wikiRes.json();
        for (const item of (wData.query?.search || [])) {
          const clean = String(item.snippet || '').replace(/<[^>]+>/g, '').trim();
          if (clean) results.push(`• ${item.title}: ${clean}`);
        }
      }
    } catch {}
  }

  return results.join('\n');
}

async function askGemini(contents, systemPrompt, extraGenConfig = {}) {
  let lastError = null;
  const userTexts = Array.isArray(contents)
    ? contents.filter((c) => c.role === 'user').map((c) => c.parts?.find((p) => typeof p.text === 'string')?.text || '').filter(Boolean)
    : [];
  const lastUserPart = userTexts[userTexts.length - 1] || '';
  const prevUserPart = userTexts.length >= 2 ? userTexts[userTexts.length - 2] : '';
  // Agar oxirgi savol juda qisqa yoki olmosh bilan bo'lsa ("u hozirda..."), oldingi savol mavzusini qo'shib qidiramiz
  const searchQuery = (lastUserPart.length < 45 && prevUserPart && /\b(u|bu|ular|uni|o'sha|он|она|они)\b/i.test(lastUserPart))
    ? `${prevUserPart.slice(0, 60)} ${lastUserPart}`
    : lastUserPart;
  const isSimpleTextQuery = extraGenConfig.responseMimeType !== 'application/json' && lastUserPart.trim().length >= 3 && lastUserPart.trim().length <= 260;
  let freeWebContext = null;
  const todayStr = getTashkentTimeInfo().dateStr;

  for (const modelName of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    try {
      const reqBody = {
        contents,
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: {
          temperature: 0.6,
          maxOutputTokens: 2048,
          ...extraGenConfig
        }
      };
      if (isSimpleTextQuery) reqBody.tools = [{ google_search: {} }];

      let apiRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody)
      });
      let data = await apiRes.json();

      // Agar model google_search ni qo'llamasa yoki Search kvotasi tugagan bo'lsa (400/403/429), bepul Google News / DDG / Wiki zaxirasi bilan qayta urinamiz
      if (!apiRes.ok && isSimpleTextQuery && (apiRes.status === 400 || apiRes.status === 403 || apiRes.status === 429)) {
        delete reqBody.tools;
        if (freeWebContext === null) {
          freeWebContext = await fetchFreeWebSearchContext(searchQuery);
        }
        reqBody.systemInstruction = {
          parts: [{
            text: `${systemPrompt}\n\n📅 Bugungi sana: ${todayStr}` +
              (freeWebContext ? `\n🌐 Internetdan topilgan yangi ma'lumotlar (bugungi holat uchun shularga asoslanib javob ber):\n${freeWebContext}` : '')
          }]
        };
        apiRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody)
        });
        data = await apiRes.json();
      }

      if (apiRes.ok && data.candidates && data.candidates[0]?.content?.parts) {
        let reply = data.candidates[0].content.parts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
          .trim();

        const chunks = data.candidates[0]?.groundingMetadata?.groundingChunks;
        if (reply && Array.isArray(chunks) && chunks.length > 0) {
          const links = [];
          const seen = new Set();
          for (const ch of chunks) {
            const uri = ch.web?.uri;
            const title = ch.web?.title || uri;
            if (uri && !seen.has(uri)) {
              seen.add(uri);
              links.push(`• [${title}](${uri})`);
              if (links.length >= 3) break;
            }
          }
          if (links.length > 0) {
            reply += `\n\n🌐 **Manbalar:**\n${links.join('\n')}`;
          }
        }

        if (reply) {
          return { reply, modelName };
        }
      }

      lastError = data.error ? `${modelName}: ${data.error.message}` : `${modelName}: HTTP ${apiRes.status}`;
      console.warn("Model o'tkazib yuborildi ->", lastError);
    } catch (err) {
      lastError = `${modelName}: ${err.message}`;
      console.warn("So'rov xatosi ->", lastError);
    }
  }

  throw new Error(lastError || "Barcha modellar band yoki javob bermadi.");
}

function checkAuthOrReject(msg) {
  const userId = msg.from?.id;
  if (isAuthorized(userId)) return true;

  if (!isGroupChat(msg)) {
    const lang = getLang(msg.chat.id);
    if (blockedUsers.has(String(userId))) {
      bot.sendMessage(
        msg.chat.id,
        lang === 'ru'
          ? "⛔ Вы заблокированы администратором и не можете пользоваться ботом."
          : "⛔ Siz admin tomonidan botdan chiqarib yuborilgansiz."
      ).catch(() => {});
      return false;
    }
    bot.sendMessage(
      msg.chat.id,
      `⛔ Kechirasiz, bu shaxsiy bot.\nRuxsat olish uchun adminstratorga o'z ID raqamingizni yuboring:\n<code>${userId}</code>`,
      { parse_mode: 'HTML' }
    );
  }
  return false;
}

function sendLanguagePicker(chatId, showWelcomeAfter = false, editMessageId = null) {
  const suffix = showWelcomeAfter ? ':welcome' : '';
  const header = showWelcomeAfter
    ? "🎓 <b>Xalqaro Ijtimoiy Innovatsiyalar Universiteti (IUSI)</b>\n" +
      "<i>Международный университет социальных инноваций (IUSI)</i>\n\n"
    : "";
  const text =
    header +
    "🌐 <b>Tilni tanlang / Выберите язык:</b>\n\n" +
    "🇺🇿 O'zbek tili — <i>Lotin yoki Кирилл alifbosida</i>\n" +
    "🇷🇺 Русский язык — <i>бот будет работать на русском</i>";
  const replyMarkup = {
    inline_keyboard: [[
      { text: "🇺🇿 O'zbek tili", callback_data: `lang:uz_ask${suffix}` },
      { text: "🇷🇺 Русский язык", callback_data: `lang:ru${suffix}` }
    ]]
  };

  if (editMessageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: editMessageId,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
      _skipAutoCyrl: true
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: replyMarkup,
    _skipAutoCyrl: true
  });
}

function sendUzbekScriptPicker(chatId, showWelcomeAfter = false, editMessageId = null) {
  const suffix = showWelcomeAfter ? ':welcome' : '';
  const text =
    "🇺🇿 <b>Yozuv turini tanlang / Ёзув турини танланг:</b>\n\n" +
    "• <b>Lotin:</b> <code>Salom, bugungi dars jadvali</code>\n" +
    "• <b>Кирилл:</b> <code>Салом, бугунги дарс жадвали</code>";
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: "🇺🇿 Lotin (O'zbekcha)", callback_data: `lang:uz${suffix}` },
        { text: "🇺🇿 Кирилл (Ўзбекча)", callback_data: `lang:uz_cyrl${suffix}` }
      ],
      [
        { text: "⬅️ Orqaga / Назад", callback_data: `lang:back${suffix}` }
      ]
    ]
  };

  if (editMessageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: editMessageId,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
      _skipAutoCyrl: true
    }).catch(() => {});
  }
  return bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: replyMarkup,
    _skipAutoCyrl: true
  });
}

function sendSettingsMenu(chatId, userId, editMessageId = null) {
  const lang = getLang(chatId);
  const pref = userSchedulePrefs.get(String(chatId)) || {};
  const groupName = Number.isInteger(pref.groupIdx) && GROUP_NAMES[pref.groupIdx]
    ? GROUP_NAMES[pref.groupIdx]
    : null;
  const morningOn = pref.notify !== false;
  const beforeOn = pref.beforeLesson === true;
  const focusOn = pref.focusNotify !== false;
  const allMuted = !morningOn && !beforeOn && !focusOn;
  const profile = userProfiles.get(String(userId));

  const groupDisplayName = groupName ? formatGroupDisplayName(groupName) : null;
  const dailyTimeLabel = groupName && isEveningGroup(groupName) ? '15:00' : '07:30';
  const langLabel = lang === 'ru'
    ? '🇷🇺 Русский язык'
    : (lang === 'uz_cyrl' ? '🇺🇿 Ўзбек тили (Кирилл)' : "🇺🇿 O'zbek tili (Lotin)");

  const text = lang === 'ru'
    ? `⚙️ <b>Настройки</b>\n\n` +
      `🌐 <b>Язык:</b> ${langLabel}\n` +
      `🎓 <b>Группа:</b> ${groupDisplayName ? `<code>${escapeHtml(groupDisplayName)}</code>` : '<i>Не выбрана</i>'}\n` +
      `🔔 <b>${dailyTimeLabel} Расписание:</b> ${morningOn ? '✅ Вкл' : '❌ Выкл'}\n` +
      `⏰ <b>За 10 мин до пары:</b> ${beforeOn ? '✅ Вкл' : '❌ Выкл'}\n` +
      `🍅 <b>Уведомления Помодоро:</b> ${focusOn ? '✅ Вкл' : '❌ Выкл'}\n` +
      `👤 <b>Личный профиль:</b> ${profile ? `<i>${escapeHtml(profile)}</i>` : '<i>Не задан</i>'}`
    : `⚙️ <b>Sozlamalar</b>\n\n` +
      `🌐 <b>Til:</b> ${langLabel}\n` +
      `🎓 <b>Guruh:</b> ${groupDisplayName ? `<code>${escapeHtml(groupDisplayName)}</code>` : '<i>Tanlanmagan</i>'}\n` +
      `🔔 <b>${dailyTimeLabel} Kunlik jadval:</b> ${morningOn ? '✅ Yoqilgan' : '❌ O‘chirilgan'}\n` +
      `⏰ <b>Darsdan 10 daq oldin:</b> ${beforeOn ? '✅ Yoqilgan' : '❌ O‘chirilgan'}\n` +
      `🍅 <b>Fokus taymer xabarlari:</b> ${focusOn ? '✅ Yoqilgan' : '❌ O‘chirilgan'}\n` +
      `👤 <b>Shaxsiy profil:</b> ${profile ? `<i>${escapeHtml(profile)}</i>` : '<i>Kiritilmagan</i>'}`;

  const keyboard = [
    [{ text: lang === 'ru' ? '🌐 Сменить язык (Узб / Рус)' : '🌐 Tilni tanlash (Lotin / Кирилл / Рус)', callback_data: 'cfg:lang' }],
    [
      { text: `${morningOn ? '🔔' : '🔕'} ${dailyTimeLabel}: ${morningOn ? '✅' : '❌'}`, callback_data: 'cfg:notif:morning' },
      { text: `${beforeOn ? '⏰' : '⏱'} 10 daq: ${beforeOn ? '✅' : '❌'}`, callback_data: 'cfg:notif:before' }
    ],
    [
      { text: `🍅 Fokus: ${focusOn ? '✅' : '❌'}`, callback_data: 'cfg:notif:focus' },
      {
        text: allMuted
          ? (lang === 'ru' ? '🔔 Включить все' : '🔔 Barchasini yoqish')
          : (lang === 'ru' ? '🔕 Отключить все' : '🔕 Barchasini o‘chirish'),
        callback_data: 'cfg:notif:toggleall'
      }
    ],
    [
      { text: lang === 'ru' ? '✏️ Редактировать профиль' : '✏️ Profilni tahrirlash', callback_data: 'cfg:profile_edit' },
      { text: lang === 'ru' ? '🎓 Выбрать группу' : '🎓 Guruhni tanlash', callback_data: 'sch:shifts' }
    ]
  ];

  if (lang === 'ru') {
    keyboard[1][1].text = `${beforeOn ? '⏰' : '⏱'} За 10 мин: ${beforeOn ? '✅' : '❌'}`;
    keyboard[2][0].text = `🍅 Фокус: ${focusOn ? '✅' : '❌'}`;
  }

  if (profile) {
    keyboard.push([{ text: lang === 'ru' ? '🗑 Очистить профиль' : '🗑 Profilni tozalash', callback_data: 'cfg:profile_clear' }]);
  }

  if (editMessageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: editMessageId,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard }
    }).catch(() => {});
  }

  return bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard }
  });
}

function sendWelcome(msg) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const firstName = msg.from?.first_name || (lang === 'ru' ? "Друг" : "Do'stim");
  const modes = getModes(chatId);
  const currentMode = (modes[getMode(chatId)] || modes.assistant).label;
  const groupTag = botInfo.username ? `@${botInfo.username}` : (lang === 'ru' ? 'бота' : 'botni');

  const welcomeText = lang === 'ru'
    ? `<b>Привет, ${escapeHtml(firstName)}! 👋</b>

🎓 <b>Международный университет социальных инноваций (IUSI)</b> — умный ИИ-помощник для студентов.
Расписание пар (${GROUP_NAMES.length} групп), свободные аудитории, расписание преподавателей, калькулятор GPA и все учебные инструменты в одном месте.

🎓 <b>Учёба и Кампус:</b>
• 📅 <b>/jadval</b> — Расписание всех групп (напоминания в 07:30 / 15:00 и за 10 мин до пары)
• 🚪 <b>/xona [номер/этаж]</b> — Свободные аудитории (☀️ дневные / 🌙 вечерние) и кабинеты
• 👨‍🏫 <b>/ustoz [имя]</b> — Расписание преподавателя и в какой он аудитории
• 📊 <b>/gpa</b> — Кредитно-модульный калькулятор GPA

🤖 <b>ИИ-помощник:</b>
• 💬 Отвечаю на любые учебные и общие вопросы
• 🖼 <b>Анализ фото:</b> отправьте фото — прочитаю и решу задачу
• 🎙 <b>Голосовые:</b> отправьте голосовое — прослушаю и отвечу
• 📄 <b>Файлы:</b> анализирую PDF, TXT, код (конспект, карточки, тест)
• 🔊 <b>Озвучка и Экспорт:</b> прослушивание ответов, экспорт в <b>Word (.doc)</b> или <b>.txt</b>
• 🎭 <b>/mode</b> — Роли: Учитель, Программист, Переводчик

⚙️ <b>Инструменты и Настройки:</b>
• 🍅 <b>/fokus [мин]</b> — Таймер Помодоро (25/5) • 🃏 <b>/karta [тема]</b> — Карточки
• 📝 <b>/test [тема]</b> — Викторина • ⏰ <b>/eslat [время] [текст]</b> — Напоминания
• 📖 <b>/wiki [тема]</b> — Википедия • 📱 <b>/qr [текст]</b> — QR-код
• 👤 <b>/profile</b> — Профиль • ⚙️ <b>/settings</b> — Настройки • 🌐 <b>/lang</b> — Язык
• 👥 <b>В группах:</b> упомяните ${groupTag} или сделайте Reply на моё сообщение

<b>Текущий режим:</b> ${currentMode}
👨‍💻 <i>Разработчик: @Mds_12_2 • /about</i>`
    : `<b>Salom, ${escapeHtml(firstName)}! 👋</b>

🎓 <b>Xalqaro Ijtimoiy Innovatsiyalar Universiteti (IUSI)</b> — talabalar uchun aqlli AI yordamchi bot.
Dars jadvali (${GROUP_NAMES.length} ta guruh), bo'sh xonalar, ustozlar jadvali, GPA kalkulyatori va o'qishda yordam beradigan barcha vositalar bir joyda.

🎓 <b>O'quv va Kampus:</b>
• 📅 <b>/jadval</b> — Barcha guruhlar dars jadvali (07:30 / 15:00 va 10 daq oldin eslatma)
• 🚪 <b>/xona [raqam/qavat]</b> — Bo'sh xonalar (☀️ kunduzgi / 🌙 kechki) va kabinetlar
• 👨‍🏫 <b>/ustoz [ism]</b> — O'qituvchining dars jadvali va qaysi xonada ekanini topish
• 📊 <b>/gpa</b> — Kredit-modul GPA kalkulyatori

🤖 <b>AI Yordamchi:</b>
• 💬 Istalgan savolga javob beraman
• 🖼 <b>Rasm tahlili:</b> rasm yuboring — o'qib, masalani yechib beraman
• 🎙 <b>Ovozli xabar:</b> ovozli xabar yuboring — eshitib javob qaytaraman
• 📄 <b>Fayllar:</b> PDF, TXT, kod fayllarni tahlil qilaman (konspekt, flashcard, test)
• 🔊 <b>Ovozli javob & Eksport:</b> javoblarni eshitish, <b>Word (.doc)</b> yoki <b>.txt</b> yuklash
• 🎭 <b>/mode</b> — O'qituvchi, Dasturchi, Tarjimon rollari

⚙️ <b>Vositalar va Sozlamalar:</b>
• 🍅 <b>/fokus [daq]</b> — Pomodoro taymer • 🃏 <b>/karta [mavzu]</b> — Flashcard
• 📝 <b>/test [mavzu]</b> — Viktorina • ⏰ <b>/eslat [vaqt] [matn]</b> — Eslatmalar
• 📖 <b>/wiki [mavzu]</b> — Wikipedia • 📱 <b>/qr [matn]</b> — QR-kod yasash
• 👤 <b>/profile</b> — Profil • ⚙️ <b>/settings</b> — Sozlamalar • 🌐 <b>/lang</b> — Til
• 👥 <b>Guruhlarda:</b> ${groupTag} deb belgilang yoki xabarimga Reply qiling

<b>Hozirgi rejim:</b> ${currentMode}
👨‍💻 <i>Ishlab chiquvchi: @Mds_12_2 • /about</i>`;

  const opts = { parse_mode: 'HTML' };
  if (!isGroupChat(msg)) opts.reply_markup = MAIN_KEYBOARDS[lang] || MAIN_KEYBOARDS.uz;
  bot.sendMessage(chatId, welcomeText, opts);
}

function sendModeSelector(chatId) {
  const lang = getLang(chatId);
  const modes = getModes(chatId);
  const current = getMode(chatId);
  const keyboard = Object.entries(modes).map(([key, info]) => ([{
    text: (key === current ? "✅ " : "") + info.label,
    callback_data: `set_mode:${key}`
  }]));

  bot.sendMessage(chatId, `${tr(lang, 'mode_select')} ${(modes[current] || modes.assistant).label}`, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard }
  });
}

function clearUserHistory(msg) {
  const lang = getLang(msg.chat.id);
  chatHistories.delete(msg.chat.id);
  const opts = !isGroupChat(msg) ? { reply_markup: MAIN_KEYBOARDS[lang] || MAIN_KEYBOARDS.uz } : {};
  bot.sendMessage(msg.chat.id, tr(lang, 'cleared'), opts);
}

// Umumiy viktorina (Quiz Poll) yuborish yordamchisi
async function sendQuizPolls(chatId, topicLabel, prompt, isPrivateChat = true) {
  const lang = getLang(chatId);
  bot.sendChatAction(chatId, 'typing');
  try {
    const sysPrompt = lang === 'ru'
      ? "Вы — эксперт по составлению точных тестов на русском языке. Возвращайте только чистый JSON-массив."
      : "Siz o'zbek tilida aniq test tuzuvchi mutaxassissiz. Faqat toza JSON array qaytaring.";
    const { reply } = await askGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      sysPrompt,
      { responseMimeType: 'application/json', temperature: 0.5 }
    );

    const jsonMatch = reply.match(/\[[\s\S]*\]/);
    const questions = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new Error("Test savollari shakllanmadi.");
    }

    const startMsg = lang === 'ru'
      ? `📝 Тест по теме <b>${escapeHtml(topicLabel)}</b>:`
      : `📝 <b>${escapeHtml(topicLabel)}</b> mavzusida test boshlandi:`;
    await bot.sendMessage(chatId, startMsg, { parse_mode: 'HTML' });

    for (const q of questions.slice(0, 3)) {
      const questionText = cleanLatexToUnicode(String(q.question || '')).slice(0, 250);
      const options = Array.isArray(q.options)
        ? q.options.slice(0, 4).map((o) => cleanLatexToUnicode(String(o)).slice(0, 95))
        : [];
      const correctId = Number.isInteger(q.correct_option_id) && q.correct_option_id >= 0 && q.correct_option_id < options.length
        ? q.correct_option_id
        : 0;
      const explanation = q.explanation ? cleanLatexToUnicode(String(q.explanation)).slice(0, 190) : '';

      if (!questionText || options.length < 2) continue;

      const pollOpts = {
        type: 'quiz',
        correct_option_id: correctId
      };
      if (explanation) pollOpts.explanation = explanation;
      if (isPrivateChat) pollOpts.is_anonymous = false;

      await bot.sendPoll(chatId, questionText, options, pollOpts);
    }
  } catch (err) {
    console.error("Test tuzish xatosi:", err.message);
    bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⚠️ Ошибка при создании теста. Попробуйте другую тему."
        : "⚠️ Test tuzishda xatolik yuz berdi. Boshqa mavzu bilan qayta urinib ko'ring."
    );
  }
}

// Interaktiv Test / Viktorina (/test [mavzu])
async function handleTestCommand(msg, topicArg) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const topic = (topicArg || '').trim();

  if (!topic) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "📝 <b>Интерактивный Тест (Викторина)</b>\n\nНапишите тему, и я составлю тест из 3 вопросов.\n<b>Примеры:</b>\n<code>/test Физика</code>\n<code>/test Английский язык A2</code>\n<code>/test История Узбекистана</code>"
        : "📝 <b>Interaktiv Test (Viktorina)</b>\n\nMavzuni yozing, sizga 3 ta savoldan iborat test tuzib beraman.\n<b>Misollar:</b>\n<code>/test Fizika</code>\n<code>/test Ingliz tili A2</code>\n<code>/test O'zbekiston tarixi</code>",
      { parse_mode: 'HTML' }
    );
  }

  const prompt = lang === 'ru'
    ? `Составь 3 качественных тестовых вопроса по теме "${topic}" на русском языке. ` +
      `Верни ТОЛЬКО чистый JSON-массив (без лишнего текста). ` +
      `Формат: [{"question": "...", "options": ["...", "...", "...", "..."], "correct_option_id": 0, "explanation": "..."}]. ` +
      `Правила: question до 200 символов, ровно 4 варианта в options (каждый до 85 символов), correct_option_id от 0 до 3, explanation до 160 символов (без LaTeX).`
    : `"${topic}" mavzusi bo'yicha 3 ta sifatli test savoli tuzib ber. ` +
      `Faqat va faqat toza JSON massiv qaytar (boshqa matn yozma). ` +
      `Format: [{"question": "...", "options": ["...", "...", "...", "..."], "correct_option_id": 0, "explanation": "..."}]. ` +
      `Qoidalar: question 200 belgidan oshmasin, options ro'yxatida aniq 4 ta variant bo'lsin (har biri 85 belgidan oshmasin), ` +
      `correct_option_id 0 dan 3 gacha butun son bo'lsin, explanation 160 belgidan oshmasin (LaTeX ishlatma).`;

  await sendQuizPolls(chatId, topic, prompt, msg.chat.type === 'private');
}

// Aqlli eslatma (/eslat <vaqt> <matn>)
function handleReminderCommand(msg, argText) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const input = (argText || '').trim();

  if (!input) {
    const list = activeReminders.get(chatId) || [];
    const activeText = list.length > 0
      ? (lang === 'ru' ? `\n\n<b>Активные напоминания (${list.length}):</b>\n` : `\n\n<b>Faol eslatmalaringiz (${list.length} ta):</b>\n`) +
        list.map((r, i) => `${i + 1}. ${escapeHtml(r.text)} (${r.fireAt})`).join('\n')
      : '';

    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `⏰ <b>Умное напоминание</b>\n\n<b>Как использовать:</b>\n<code>/eslat 10s Выключить чайник</code> (секунды)\n<code>/eslat 30m Почитать книгу</code> (минуты)\n<code>/eslat 2h Пара по английскому</code> (часы)${activeText}`
        : `⏰ <b>Aqlli eslatma</b>\n\n<b>Ishlatish tartibi:</b>\n<code>/eslat 10s Choyni o'chirish</code> (soniya)\n<code>/eslat 30m Kitob o'qish</code> (daqiqa)\n<code>/eslat 2h Ingliz tili darsi</code> (soat)${activeText}`,
      { parse_mode: 'HTML' }
    );
  }

  const m = input.match(/^(\d+)\s*(s|sek|soniya|сек|m|min|minut|мин|d|daq|daqiqa|h|soat|ч|час)\s+([\s\S]+)$/i);
  if (!m) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⚠️ Неверный формат времени.\nПример: <code>/eslat 15m Заниматься</code> (<code>s</code>=сек, <code>m</code>=мин, <code>h</code>=час)"
        : "⚠️ Vaqt formati noto'g'ri.\nMisol: <code>/eslat 15m Dars qilish</code> (<code>s</code>=soniya, <code>m</code>=daqiqa, <code>h</code>=soat)",
      { parse_mode: 'HTML' }
    );
  }

  const amount = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const reminderText = m[3].trim();

  let multiplierMs = 60 * 1000;
  let unitLabel = lang === 'ru' ? 'мин.' : 'daqiqa';
  if ((unit.startsWith('s') && !unit.startsWith('soat')) || unit === 'сек') {
    multiplierMs = 1000;
    unitLabel = lang === 'ru' ? 'сек.' : 'soniya';
  } else if (unit === 'h' || unit === 'soat' || unit.startsWith('ч')) {
    multiplierMs = 3600 * 1000;
    unitLabel = lang === 'ru' ? 'ч.' : 'soat';
  }

  const delayMs = amount * multiplierMs;
  if (amount <= 0 || delayMs > 24 * 3600 * 1000) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⚠️ Время должно быть от 1 секунды до 24 часов."
        : "⚠️ Vaqt 1 soniyadan 24 soatgacha bo'lishi kerak."
    );
  }

  const fireDate = new Date(Date.now() + delayMs);
  const fireAt = fireDate.toLocaleTimeString('uz-UZ', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' });

  const item = { text: reminderText, fireAt };
  const list = activeReminders.get(chatId) || [];
  list.push(item);
  activeReminders.set(chatId, list);

  setTimeout(() => {
    const curList = activeReminders.get(chatId) || [];
    const idx = curList.indexOf(item);
    if (idx !== -1) curList.splice(idx, 1);

    bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `⏰ <b>НАПОМИНАНИЕ!</b>\n\n🔔 ${escapeHtml(reminderText)}`
        : `⏰ <b>ESLATMA!</b>\n\n🔔 ${escapeHtml(reminderText)}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }, delayMs);

  bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `✅ Напоминание установлено!\n⏳ Через <b>${amount} ${unitLabel}</b> (~${fireAt}) напомню:\n<i>"${escapeHtml(reminderText)}"</i>`
      : `✅ Eslatma belgilandi!\n⏳ <b>${amount} ${unitLabel}</b> dan keyin (~${fireAt}) xabar beraman:\n<i>"${escapeHtml(reminderText)}"</i>`,
    { parse_mode: 'HTML' }
  );
}

// Bepul Wikipedia qidiruvi (/wiki <mavzu>)
async function fetchWikiSummary(lang, query) {
  const headers = { 'User-Agent': 'GeminiTelegramBot/1.0' };
  const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&utf8=1&srlimit=1`;
  const searchRes = await fetch(searchUrl, { headers });
  const searchData = await searchRes.json();
  const title = searchData.query?.search?.[0]?.title;
  if (!title) return null;

  const sumUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;
  const sumRes = await fetch(sumUrl, { headers });
  if (!sumRes.ok) return null;
  const sumData = await sumRes.json();
  if (!sumData.extract) return null;

  return {
    title: sumData.title || title,
    extract: sumData.extract,
    url: sumData.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`,
    lang
  };
}

async function handleWikiCommand(msg, queryArg) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const query = (queryArg || '').trim();
  const replyToId = isGroupChat(msg) ? msg.message_id : null;

  if (!query) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "📖 <b>Поиск в Википедии</b>\n\nНапишите тему.\nПример: <code>/wiki Амир Темур</code> или <code>/wiki Квантовая физика</code>"
        : "📖 <b>Wikipedia qidiruvi</b>\n\nMavzu nomini yozing.\nMisol: <code>/wiki Amir Temur</code> yoki <code>/wiki Kvant fizikasi</code>",
      { parse_mode: 'HTML' }
    );
  }

  bot.sendChatAction(chatId, 'typing');
  try {
    let wiki = await fetchWikiSummary(lang === 'ru' ? 'ru' : 'uz', query);
    if (!wiki) wiki = await fetchWikiSummary('en', query);

    if (!wiki) {
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? `⚠️ По запросу «${escapeHtml(query)}» статья в Википедии не найдена.`
          : `⚠️ "${escapeHtml(query)}" bo'yicha Wikipedia’da maqola topilmadi.`,
        { parse_mode: 'HTML' }
      );
    }

    let summaryText = wiki.extract;
    try {
      const sumPrompt = lang === 'ru'
        ? `Кратко, понятно и красиво перескажи этот фрагмент статьи из Википедии на русском языке:\n\nЗаголовок: ${wiki.title}\nТекст: ${wiki.extract}`
        : `Quyidagi Wikipedia maqolasi parchasini o'zbek tilida qisqa, tushunarli va chiroyli xulosa qilib ber:\n\nSarlavha: ${wiki.title}\nMatn: ${wiki.extract}`;
      const { reply } = await askGemini(
        [{ role: 'user', parts: [{ text: sumPrompt }] }],
        getSystemPrompt(chatId, msg.from?.id)
      );
      summaryText = reply;
    } catch {
      // Gemini band bo'lsa Wikipedia matnining o'zini chiqaramiz
    }

    const srcLabel = lang === 'ru' ? 'Источник' : 'Manba';
    const fullReply = `📖 **${wiki.title}**\n\n${summaryText}\n\n🔗 ${srcLabel}: ${wiki.url}`;
    await sendFormattedMessage(chatId, fullReply, replyToId);
  } catch (err) {
    bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка поиска в Википедии: " : "⚠️ Wikipedia qidiruvida xatolik: ") + err.message);
  }
}

// QR-kod yaratish (/qr <matn>)
async function handleQrCommand(msg, textArg) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const text = (textArg || '').trim();

  if (!text) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "📱 <b>Создание QR-кода</b>\n\nОтправьте ссылку или текст.\nПример: <code>/qr https://t.me</code>"
        : "📱 <b>QR-kod yaratish</b>\n\nHavola yoki matn yozing.\nMisol: <code>/qr https://t.me</code>",
      { parse_mode: 'HTML' }
    );
  }

  bot.sendChatAction(chatId, 'upload_photo');
  try {
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=512x512&margin=2&data=${encodeURIComponent(text)}`;
    const res = await fetch(qrUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);

    await bot.sendPhoto(
      chatId,
      buffer,
      { caption: `${lang === 'ru' ? '📱 QR-код готов' : '📱 QR-kod tayyor'}:\n${text.slice(0, 200)}` },
      { filename: 'qr-code.png', contentType: 'image/png' }
    );
  } catch (err) {
    bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка создания QR-кода: " : "⚠️ QR-kod yaratishda xatolik: ") + err.message);
  }
}

// Shaxsiy profil ko'rish va sozlash
function handleProfileCommand(msg, argText) {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const userId = msg.from?.id;
  const text = (argText || '').trim();

  if (!text) {
    const existing = userProfiles.get(String(userId));
    const statusLine = existing
      ? `<b>${lang === 'ru' ? 'Ваш текущий профиль:' : 'Hozirgi profilingiz:'}</b>\n<i>${escapeHtml(existing)}</i>`
      : (lang === 'ru' ? "Профиль пока не настроен." : "Hozircha profil kiritilmagan.");
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `👤 <b>Личный профиль</b>\n\n${statusLine}\n\n<b>Чтобы настроить, напишите:</b>\n<code>/profile Меня зовут Тимур, студент 2 курса, изучаю программирование</code>\n\nДля удаления: <code>/profile clear</code>`
        : `👤 <b>Shaxsiy profil</b>\n\n${statusLine}\n\n<b>Sozlash uchun yozing:</b>\n<code>/profile Ismim Azizbek, 2-kurs talabasiman, fizika va dasturlashga qiziqaman</code>\n\nO'chirish uchun: <code>/profile clear</code>`,
      { parse_mode: 'HTML' }
    );
  }

  if (text.toLowerCase() === 'clear') {
    userProfiles.delete(String(userId));
    saveUserProfiles();
    return bot.sendMessage(
      chatId,
      lang === 'ru' ? "🧹 Ваш личный профиль удалён." : "🧹 Shaxsiy profilingiz o'chirildi."
    );
  }

  userProfiles.set(String(userId), text);
  saveUserProfiles();
  bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `✅ Профиль сохранён!\nТеперь буду адаптировать все ответы под вас.`
      : `✅ Profilingiz saqlandi!\nEndi barcha javoblarni shunga moslashtirib beraman.`,
    { parse_mode: 'HTML' }
  );
}

// ==================== DARS JADVALI MODULI ====================
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

const SCHEDULE_CATEGORIES = [
  { key: 'yuris', label: '⚖️ Yurisprudensiya', labelRu: '⚖️ Юриспруденция', match: /yuris|юрисп/i },
  { key: 'iqt', label: '📊 Iqtisodiyot & Turizm', labelRu: '📊 Экономика и Туризм', match: /iqtisod|эконом|turizm|туризм/i },
  { key: 'it', label: '💻 IT & Kiberxavfsizlik', labelRu: '💻 IT и Кибербезопасность', match: /axborot|sun['‘’`]?iy|кибер|искусств/i },
  { key: 'arx', label: '🏛 Arxitektura', labelRu: '🏛 Архитектура', match: /arxitekt|архитект/i },
  { key: 'lang', label: '🌐 Tillar (EN/AR/ZH/RU)', labelRu: '🌐 Языки (EN/AR/ZH/RU)', match: /english|arab|xitoy|русск/i },
  { key: 'other', label: '📰 Jurnalistika & Pedagogika', labelRu: '📰 Журналистика и Педагогика', match: /jurnalist|boshlang/i }
];

function isEveningGroup(groupName) {
  if (/kechki|вечер|26k-/i.test(String(groupName || ''))) return true;
  const days = SCHEDULES[groupName] || {};
  for (const lessons of Object.values(days)) {
    for (const l of lessons) {
      const m = String(l.time || '').match(/^(\d{1,2}):/);
      if (m && parseInt(m[1], 10) >= 17) return true;
    }
  }
  return false;
}

function normGroupText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/['‘ʻʼ’`]/g, '')
    .replace(/(\d{2})[-\s]?0?(\d{1,2})\b/g, '$1-$2')
    .replace(/[xh]/g, 'x')
    .replace(/f/g, 'p')
    .replace(/[^a-zа-яёўқғҳ0-9\s-]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshteinDist(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function findClosestGroups(query, limit = 5) {
  const qNorm = normGroupText(query);
  if (!qNorm) return [];
  const qNumMatch = qNorm.match(/\b\d{2}-\d{1,2}\b/);
  const qNum = qNumMatch ? qNumMatch[0] : '';
  const qWords = qNorm.replace(/\b\d{2}-\d{1,2}\b/, '').trim().split(/\s+/).filter(Boolean);

  const scored = [];
  GROUP_NAMES.forEach((name, idx) => {
    const disp = formatGroupDisplayName(name);
    const dNorm = normGroupText(disp);
    let score = 0;

    if (dNorm === qNorm) score += 200;
    else if (dNorm.includes(qNorm)) score += 120;

    if (qNum && dNorm.includes(qNum)) score += 80;

    const dWords = dNorm.replace(/\b\d{2}-\d{1,2}\b/, '').trim().split(/\s+/).filter(Boolean);
    for (const qw of qWords) {
      let bestWordScore = 0;
      for (const dw of dWords) {
        if (dw === qw) bestWordScore = Math.max(bestWordScore, 40);
        else if (dw.startsWith(qw) || dw.includes(qw)) bestWordScore = Math.max(bestWordScore, 28);
        else {
          const dist = levenshteinDist(qw, dw);
          const maxLen = Math.max(qw.length, dw.length);
          if (maxLen >= 4 && dist <= Math.ceil(maxLen * 0.4)) {
            bestWordScore = Math.max(bestWordScore, 30 - dist * 5);
          }
        }
      }
      score += bestWordScore;
    }

    if (score >= 25) {
      scored.push({ idx, disp, isEve: isEveningGroup(name), score });
    }
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function formatGroupDisplayName(groupName) {
  return String(groupName || '')
    .replace(/^(\d{2})K-(\d)\b/i, '$1-0$2')
    .replace(/^(\d{2})K-/i, '$1-')
    .replace(/^Kechki\s+/i, '')
    .replace(/YЮРИСПРУДЕНЦИЯ/g, 'ЮРИСПРУДЕНЦИЯ')
    .trim();
}

function buildShiftKeyboard(lang = 'uz') {
  return {
    inline_keyboard: [[
      { text: lang === 'ru' ? '☀️ Дневное обучение' : "☀️ Kunduzgi ta'lim", callback_data: 'sch:shift:day' },
      { text: lang === 'ru' ? '🌙 Вечернее обучение' : "🌙 Kechki ta'lim", callback_data: 'sch:shift:eve' }
    ]]
  };
}

function loadSchedulePrefs() {
  try {
    if (fs.existsSync(USER_SCHEDULES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(USER_SCHEDULES_FILE, 'utf8'));
      return new Map(Object.entries(raw));
    }
  } catch (err) {
    console.warn("user_schedules.json o'qishda xato:", err.message);
  }
  return new Map();
}

const userSchedulePrefs = loadSchedulePrefs();

function saveSchedulePrefs() {
  try {
    const obj = Object.fromEntries(userSchedulePrefs);
    fs.writeFileSync(USER_SCHEDULES_FILE, JSON.stringify(obj, null, 2), 'utf8');
    supabaseUpsert('user_schedules', obj);
  } catch (err) {
    console.warn("user_schedules.json saqlashda xato:", err.message);
  }
}

function getTashkentTimeInfo() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tashkent',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    weekday: map.weekday,
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute: map.minute,
    hhmm: `${hour}:${map.minute}`
  };
}

function getTomorrowDay(todayWeekday) {
  const order = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const idx = order.indexOf(todayWeekday);
  return idx === -1 ? 'Monday' : order[(idx + 1) % 7];
}

function formatDayScheduleText(groupName, dayName, isMorningNotice = false, lang = 'uz', showSaveHint = false) {
  const groupData = SCHEDULES[groupName];
  if (!groupData) return lang === 'ru' ? "⚠️ Группа не найдена." : "⚠️ Guruh topilmadi.";

  const dayLabel = (DAY_LABELS[lang] || DAY_LABELS.uz)[dayName] || dayName;
  const lessons = groupData[dayName] || [];
  const isEve = isEveningGroup(groupName);
  const shiftBadge = isEve
    ? (lang === 'ru' ? '🌙 <i>Вечернее обучение</i>' : "🌙 <i>Kechki ta'lim</i>")
    : (lang === 'ru' ? '☀️ <i>Дневное обучение</i>' : "☀️ <i>Kunduzgi ta'lim</i>");
  const headerPrefix = isMorningNotice
    ? (isEve
        ? (lang === 'ru' ? `🌙 <b>Добрый день! Ваше вечернее расписание на сегодня</b>` : `🌙 <b>Xayrli kun! Bugungi kechki dars jadvalingiz</b>`)
        : (lang === 'ru' ? `🌅 <b>Доброе утро! Ваше расписание на сегодня</b>` : `🌅 <b>Xayrli tong! Bugungi dars jadvalingiz</b>`))
    : (lang === 'ru' ? `📅 <b>Расписание занятий</b>` : `📅 <b>Dars jadvali</b>`);

  let text = lang === 'ru'
    ? `${headerPrefix}\n${shiftBadge}\n🎓 Группа: <b>${escapeHtml(formatGroupDisplayName(groupName))}</b>\n📆 День: <b>${dayLabel}</b>\n\n`
    : `${headerPrefix}\n${shiftBadge}\n🎓 Guruh: <b>${escapeHtml(formatGroupDisplayName(groupName))}</b>\n📆 Kun: <b>${dayLabel}</b>\n\n`;

  if (lessons.length === 0) {
    text += lang === 'ru'
      ? `🎉 В <b>${dayLabel}</b> пар нет (выходной / самостоятельный день).`
      : `🎉 <b>${dayLabel}</b> kuni darslar yo'q (dam olish / mustaqil kun).`;
  } else {
    lessons.forEach((item, i) => {
      const typeTag = item.type ? ` <i>(${escapeHtml(item.type)})</i>` : '';
      const roomLine = item.room ? `\n   🚪 ${lang === 'ru' ? 'Аудитория' : 'Xona'}: <b>${escapeHtml(item.room)}</b>` : '';
      const teacherLine = item.teacher ? `\n   👨‍🏫 ${lang === 'ru' ? 'Препод.' : 'Ustoz'}: ${escapeHtml(item.teacher)}` : '';
      text += `${i + 1}. ⏰ <b>${escapeHtml(item.time)}</b>\n   📚 <b>${escapeHtml(item.subject)}</b>${typeTag}${teacherLine}${roomLine}\n\n`;
    });
  }

  if (showSaveHint && !isMorningNotice) {
    text += lang === 'ru'
      ? `\n\n<i>💡 Если это ваша группа, нажмите <b>«📌 Сделать моей группой»</b> ниже, чтобы получать ежедневное расписание и напоминания.</i>`
      : `\n\n<i>💡 Agar bu sizning guruhingiz bo‘lsa, kunlik jadval va eslatmalar kelishi uchun pastdagi <b>«📌 Mening guruhim sifatida saqlash»</b> tugmasini bosing.</i>`;
  }

  return text.trim();
}

function buildScheduleKeyboard(chatId, groupIdx, activeDay) {
  const lang = getLang(chatId);
  const pref = userSchedulePrefs.get(String(chatId)) || {};
  const isMyGroup = pref.groupIdx === groupIdx;
  const dailyTimeLabel = isEveningGroup(GROUP_NAMES[groupIdx]) ? '15:00' : '07:30';
  const notifyOn = pref.notify !== false;
  const beforeOn = pref.beforeLesson === true;
  const { weekday } = getTashkentTimeInfo();
  const tomorrow = getTomorrowDay(weekday);
  const dayShortMap = DAY_SHORT[lang] || DAY_SHORT.uz;

  const dayButtons = WEEKDAYS.map((day) => ({
    text: (day === activeDay ? '• ' : '') + dayShortMap[day],
    callback_data: `sch:d:${groupIdx}:${day}`
  }));

  return {
    inline_keyboard: [
      [
        { text: lang === 'ru' ? '📅 Сегодня' : '📅 Bugun', callback_data: `sch:d:${groupIdx}:${weekday}` },
        { text: lang === 'ru' ? '⏭ Завтра' : '⏭ Ertaga', callback_data: `sch:d:${groupIdx}:${tomorrow}` }
      ],
      dayButtons,
      [
        {
          text: lang === 'ru'
            ? (notifyOn ? `🔔 ${dailyTimeLabel} Расписание: Вкл` : `🔕 ${dailyTimeLabel} Расписание: Выкл`)
            : (notifyOn ? `🔔 ${dailyTimeLabel} Jadval: Yoqilgan` : `🔕 ${dailyTimeLabel} Jadval: O'chirilgan`),
          callback_data: `sch:n:${groupIdx}`
        }
      ],
      [
        {
          text: lang === 'ru'
            ? (beforeOn ? '⏰ За 10 мин до пары: Вкл' : '⏱ За 10 мин до пары: Выкл')
            : (beforeOn ? '⏰ Darsdan 10 daq oldin: Yoqilgan' : "⏱ Darsdan 10 daq oldin: O'chirilgan"),
          callback_data: `sch:b:${groupIdx}`
        }
      ],
      [
        {
          text: isMyGroup
            ? (lang === 'ru' ? '✅ Моя основная группа' : '✅ Mening asosiy guruhim')
            : (lang === 'ru' ? '📌 Сделать моей группой' : '📌 Mening guruhim sifatida saqlash'),
          callback_data: `sch:setmy:${groupIdx}`
        }
      ],
      [
        { text: lang === 'ru' ? '🔄 Другая группа' : "🔄 Boshqa guruhni ko'rish", callback_data: 'sch:shifts' }
      ],
      ...(WEBAPP_BASE_URL ? [[{
        text: lang === 'ru' ? '📊 Расписание (Web)' : '📊 Haftalik jadval (Web)',
        web_app: { url: `${WEBAPP_BASE_URL}/schedule-app?group=${groupIdx}&lang=${lang}` }
      }]] : [])
    ]
  };
}

function buildCategoryKeyboard(lang = 'uz', shift = 'day') {
  const isEve = shift === 'eve';
  const availableCats = [];
  SCHEDULE_CATEGORIES.forEach((cat, idx) => {
    const hasGroups = GROUP_NAMES.some((name) => isEveningGroup(name) === isEve && cat.match.test(name));
    if (hasGroups) availableCats.push({ cat, idx });
  });

  // Agar kechki guruhlar alohida kategoriyaga tushmasa, barcha mos guruhlarni to'g'ridan-to'g'ri chiqaramiz
  if (availableCats.length === 0) {
    const matched = [];
    GROUP_NAMES.forEach((name, idx) => {
      if (isEveningGroup(name) === isEve) matched.push({ name, idx });
    });
    const rows = [];
    for (let i = 0; i < matched.length; i += 2) {
      const row = [{ text: matched[i].name, callback_data: `sch:g:${matched[i].idx}` }];
      if (matched[i + 1]) row.push({ text: matched[i + 1].name, callback_data: `sch:g:${matched[i + 1].idx}` });
      rows.push(row);
    }
    rows.push([{ text: lang === 'ru' ? '⬅️ Назад (Дневное / Вечернее)' : '⬅️ Orqaga (Kunduzgi / Kechki)', callback_data: 'sch:shifts' }]);
    return { inline_keyboard: rows };
  }

  const rows = [];
  for (let i = 0; i < availableCats.length; i += 2) {
    const c1 = availableCats[i];
    const row = [{
      text: lang === 'ru' ? c1.cat.labelRu : c1.cat.label,
      callback_data: `sch:c:${c1.idx}:${shift}`
    }];
    if (availableCats[i + 1]) {
      const c2 = availableCats[i + 1];
      row.push({
        text: lang === 'ru' ? c2.cat.labelRu : c2.cat.label,
        callback_data: `sch:c:${c2.idx}:${shift}`
      });
    }
    rows.push(row);
  }
  rows.push([{ text: lang === 'ru' ? '⬅️ Назад (Дневное / Вечернее)' : '⬅️ Orqaga (Kunduzgi / Kechki)', callback_data: 'sch:shifts' }]);
  return { inline_keyboard: rows };
}

function buildGroupsInCategoryKeyboard(catIdx, lang = 'uz', shift = 'day') {
  const isEve = shift === 'eve';
  const cat = SCHEDULE_CATEGORIES[catIdx];
  const matched = [];
  GROUP_NAMES.forEach((name, idx) => {
    if (cat && cat.match.test(name) && isEveningGroup(name) === isEve) {
      matched.push({ name, idx });
    }
  });

  const rows = [];
  for (let i = 0; i < matched.length; i += 2) {
    const row = [{
      text: formatGroupDisplayName(matched[i].name),
      callback_data: `sch:g:${matched[i].idx}`
    }];
    if (matched[i + 1]) {
      row.push({
        text: formatGroupDisplayName(matched[i + 1].name),
        callback_data: `sch:g:${matched[i + 1].idx}`
      });
    }
    rows.push(row);
  }
  rows.push([{ text: lang === 'ru' ? '⬅️ Назад к направлениям' : '⬅️ Yo‘nalishlarga qaytish', callback_data: `sch:shift:${shift}` }]);
  return { inline_keyboard: rows };
}

function handleScheduleCommand(msg, queryArg = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);

  if (IS_SESSION_MODE) {
    const sessMsg = lang === 'ru'
      ? `📝 <b>Сейчас период итоговых экзаменов (сессия)</b>\n\nЗанятия завершены, поэтому расписание временно отключено.\n\n<i>Удачи на экзаменах! 💪🎓</i>`
      : `📝 <b>Hozir yakuniy imtihonlar (sessiya) davri</b>\n\nDarslar yakunlangani sababli dars jadvali vaqtinchalik to‘xtatilgan.\n\n<i>Imtihonlarda omad! 💪🎓</i>`;
    return bot.sendMessage(chatId, sessMsg, { parse_mode: 'HTML' });
  }
  const search = (queryArg || '').trim().toLowerCase();

  if (search) {
    const matches = [];
    GROUP_NAMES.forEach((name, idx) => {
      const displayName = formatGroupDisplayName(name);
      if (name.toLowerCase().includes(search) || displayName.toLowerCase().includes(search)) {
        matches.push({ name, displayName, idx, isEve: isEveningGroup(name) });
      }
    });

    if (matches.length === 1) {
      const idx = matches[0].idx;
      const { weekday } = getTashkentTimeInfo();
      return bot.sendMessage(chatId, formatDayScheduleText(GROUP_NAMES[idx], weekday, false, lang), {
        parse_mode: 'HTML',
        reply_markup: buildScheduleKeyboard(chatId, idx, weekday)
      });
    }

    if (matches.length > 1) {
      const rows = matches.slice(0, 12).map((m) => ([{
        text: `${m.isEve ? '🌙' : '☀️'} ${m.displayName}`,
        callback_data: `sch:g:${m.idx}`
      }]));
      return bot.sendMessage(
        chatId,
        lang === 'ru' ? "🔍 Найдено несколько групп, выберите свою:" : "🔍 Bir nechta guruh topildi, o'zingiznikini tanlang:",
        { reply_markup: { inline_keyboard: rows } }
      );
    }

    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `⚠️ Группа по запросу «${escapeHtml(queryArg)}» не найдена. Выберите из списка:`
        : `⚠️ "${escapeHtml(queryArg)}" bo'yicha guruh topilmadi. Ro'yxatdan tanlang:`,
      {
        parse_mode: 'HTML',
        reply_markup: buildShiftKeyboard(lang)
      }
    );
  }

  const pref = userSchedulePrefs.get(String(chatId));
  if (pref && Number.isInteger(pref.groupIdx) && GROUP_NAMES[pref.groupIdx]) {
    const { weekday } = getTashkentTimeInfo();
    return bot.sendMessage(chatId, formatDayScheduleText(GROUP_NAMES[pref.groupIdx], weekday, false, lang), {
      parse_mode: 'HTML',
      reply_markup: buildScheduleKeyboard(chatId, pref.groupIdx, weekday)
    });
  }

  return bot.sendMessage(
    chatId,
    lang === 'ru'
      ? "📅 <b>Расписание занятий</b>\n\nВыберите форму обучения (или найдите группу через <code>/jadval 26-01</code>):\n\n<i>💡 Открыв свою группу, нажмите <b>«📌 Сделать моей группой»</b> — тогда бот будет присылать вам ежедневное расписание и напоминания.</i>"
      : "📅 <b>Dars jadvali</b>\n\nTa'lim shaklini tanlang (yoki <code>/jadval 26-01</code> deb qidiring):\n\n<i>💡 O‘z guruhingizni ochgach, kunlik jadval va eslatmalar kelishi uchun pastdagi <b>«📌 Mening guruhim sifatida saqlash»</b> tugmasini bosing.</i>",
    { parse_mode: 'HTML', reply_markup: buildShiftKeyboard(lang) }
  );
}

function getMinus10Time(startTimeStr) {
  const m = String(startTimeStr || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const totalMins = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) - 10;
  if (totalMins < 0) return null;
  const hh = String(Math.floor(totalMins / 60)).padStart(2, '0');
  const mm = String(totalMins % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

// Har kuni 07:30 da kunduzgi va 15:00 da kechki kunlik jadval + darsdan 10 daqiqa oldin eslatma (Toshkent vaqti)
let lastMorningSentDate = '';
let lastEveningSentDate = '';
let lastSessionWishDate = '';
let lastPreLessonDate = '';
const sentPreLessonKeys = new Set();

setInterval(async () => {
  try {
    const { weekday, dateStr, hour, minute, hhmm } = getTashkentTimeInfo();
    if (!WEEKDAYS.includes(weekday)) return;

    if (IS_SESSION_MODE) {
      if (hour === '08' && minute === '00' && lastSessionWishDate !== dateStr) {
        lastSessionWishDate = dateStr;
        const recipientIds = new Set([...userSchedulePrefs.keys(), ...Object.keys(botStats.users || {})]);
        console.log(`🎓 08:00 sessiya omad tilagi yuborilmoqda (${recipientIds.size} ta foydalanuvchi)...`);
        for (const cid of recipientIds) {
          if (Number(cid) < 0 || blockedUsers.has(String(cid))) continue;
          const lang = getLang(cid);
          const wishText = lang === 'ru'
            ? `☀️ <b>Доброе утро!</b>\n\n` +
              `📝 Желаем всем <b>удачи, сил и высоких баллов</b> в период итоговых экзаменов (сессии)!\n` +
              `Не сдавайтесь в подготовке — каждое ваше усилие обязательно принесёт результат! 💪🎓\n\n` +
              `<i>С уважением, <b>команда My IUSI</b> 🎓</i>`
            : `☀️ <b>Xayrli tong!</b>\n\n` +
              `📝 Yakuniy imtihonlar (sessiya) davrida barchangizga <b>omad, kuch-quvvat va yuqori ballar</b> tilaymiz!\n` +
              `Tayyorgarlikda charchamang — har bir harakatingiz albatta o‘z samarasini beradi! 💪🎓\n\n` +
              `<i>Hurmat bilan, <b>My IUSI jamoasi</b> 🎓</i>`;
          await bot.sendMessage(cid, wishText, { parse_mode: 'HTML' }).catch(() => {});
        }
      }
      return;
    }

    if (lastPreLessonDate !== dateStr) {
      lastPreLessonDate = dateStr;
      sentPreLessonKeys.clear();
    }

    // 1. 07:30 kunlik jadval (Kunduzgi ta'lim)
    if (hour === '07' && minute === '30' && lastMorningSentDate !== dateStr) {
      lastMorningSentDate = dateStr;
      console.log(`🌅 07:30 kunduzgi dars jadvali tarqatilmoqda (${dateStr}, ${weekday})...`);

      for (const [chatId, pref] of userSchedulePrefs.entries()) {
        if (pref.notify === false) continue;
        const groupName = GROUP_NAMES[pref.groupIdx];
        if (!groupName || isEveningGroup(groupName)) continue;

        const lang = getLang(chatId);
        const text = formatDayScheduleText(groupName, weekday, true, lang);
        await bot.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          reply_markup: buildScheduleKeyboard(chatId, pref.groupIdx, weekday)
        }).catch((err) => {
          console.warn(`07:30 eslatma xatosi (${chatId}):`, err.message);
        });
      }
    }

    // 1.5. 15:00 kunlik jadval (Kechki ta'lim)
    if (hour === '15' && minute === '00' && lastEveningSentDate !== dateStr) {
      lastEveningSentDate = dateStr;
      console.log(`🌙 15:00 kechki dars jadvali tarqatilmoqda (${dateStr}, ${weekday})...`);

      for (const [chatId, pref] of userSchedulePrefs.entries()) {
        if (pref.notify === false) continue;
        const groupName = GROUP_NAMES[pref.groupIdx];
        if (!groupName || !isEveningGroup(groupName)) continue;

        const lang = getLang(chatId);
        const text = formatDayScheduleText(groupName, weekday, true, lang);
        await bot.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          reply_markup: buildScheduleKeyboard(chatId, pref.groupIdx, weekday)
        }).catch((err) => {
          console.warn(`15:00 eslatma xatosi (${chatId}):`, err.message);
        });
      }
    }

    // 2. Dars boshlanishidan 10 daqiqa oldin eslatma
    for (const [chatId, pref] of userSchedulePrefs.entries()) {
      if (pref.beforeLesson !== true) continue;
      const groupName = GROUP_NAMES[pref.groupIdx];
      if (!groupName) continue;

      const lang = getLang(chatId);
      const lessons = SCHEDULES[groupName]?.[weekday] || [];
      for (const lesson of lessons) {
        const startPart = String(lesson.time || '').split('-')[0].trim();
        const alertTime = getMinus10Time(startPart);
        if (alertTime !== hhmm) continue;

        const key = `${dateStr}:${chatId}:${lesson.time}`;
        if (sentPreLessonKeys.has(key)) continue;
        sentPreLessonKeys.add(key);

        const roomText = lesson.room ? `\n🚪 ${lang === 'ru' ? 'Аудитория' : 'Xona'}: <b>${escapeHtml(lesson.room)}</b>` : '';
        const teacherText = lesson.teacher ? `\n👨‍🏫 ${lang === 'ru' ? 'Препод.' : 'Ustoz'}: ${escapeHtml(lesson.teacher)}` : '';
        const displayGroup = formatGroupDisplayName(groupName);
        const msgText = lang === 'ru'
          ? `⏰ <b>Пара через 10 минут!</b> (<code>${escapeHtml(displayGroup)}</code>)\n\n` +
            `📚 <b>${escapeHtml(lesson.subject)}</b>` +
            `${teacherText}${roomText}\n` +
            `🕒 Время: <b>${escapeHtml(lesson.time)}</b>`
          : `⏰ <b>10 daqiqadan keyin dars!</b> (<code>${escapeHtml(displayGroup)}</code>)\n\n` +
            `📚 <b>${escapeHtml(lesson.subject)}</b>` +
            `${teacherText}${roomText}\n` +
            `🕒 Vaqt: <b>${escapeHtml(lesson.time)}</b>`;

        await bot.sendMessage(chatId, msgText, { parse_mode: 'HTML' }).catch((err) => {
          console.warn(`Pre-lesson eslatma xatosi (${chatId}):`, err.message);
        });
      }
    }
  } catch (err) {
    console.warn("Morning scheduler xatosi:", err.message);
  }
}, 30 * 1000);

// ==================== ANTI-SPAM (FLOOD HIMOYASI) ====================
const AI_COOLDOWN_MS = 2500;
const userCooldowns = new Map();

function checkRateLimit(userId, chatId) {
  const key = String(userId || chatId);
  const now = Date.now();
  const prev = userCooldowns.get(key);
  if (prev && now - prev.ts < AI_COOLDOWN_MS) {
    if (!prev.warned) {
      prev.warned = true;
      const lang = getLang(chatId);
      bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "⏳ Пожалуйста, помедленнее — подождите 2–3 секунды между сообщениями."
          : "⏳ Iltimos, biroz sekinroq — xabarlar orasida 2–3 soniya kuting."
      ).catch(() => {});
    }
    return false;
  }
  userCooldowns.set(key, { ts: now, warned: false });
  return true;
}

// ==================== BO'SH XONALAR MODULI (/xona) ====================
const DAY_TIME_SLOTS = ['10:00-11:20', '11:30-12:50', '13:30-14:50', '15:00-16:20'];
const EVE_TIME_SLOTS = ['18:00-19:10', '19:20-20:30'];
const TIME_SLOTS = [...DAY_TIME_SLOTS, ...EVE_TIME_SLOTS];

function getSlotsForShift(shift = 'day') {
  return shift === 'eve' ? EVE_TIME_SLOTS : DAY_TIME_SLOTS;
}
function getRoomFloor(roomNum) {
  const key = String(roomNum || '').trim();
  if (ROOMS_DB[key] && Number.isInteger(ROOMS_DB[key].floor)) return ROOMS_DB[key].floor;
  const n = Number(key);
  if (!isNaN(n)) return n < 100 ? -1 : Math.floor(n / 100);
  return 1;
}
function getRoomLabel(roomNum, lang = 'uz') {
  const info = ROOMS_DB[String(roomNum || '').trim()];
  if (!info) return '';
  return lang === 'ru' ? (info.nameRu || info.name) : info.name;
}
function computeAllRooms(schedulesObj) {
  const set = new Set();
  for (const [rNum, info] of Object.entries(ROOMS_DB)) {
    if (info.block === 'study' || info.block === 'special') {
      set.add(rNum);
    }
  }
  for (const g of Object.values(schedulesObj)) {
    for (const lessons of Object.values(g)) {
      for (const l of lessons) {
        const r = String(l.room || '').trim();
        if (r && /^\d+$/.test(r)) {
          const blk = ROOMS_DB[r]?.block;
          if (!blk || blk === 'study' || blk === 'special') {
            set.add(r);
          }
        }
      }
    }
  }
  return [...set].sort((a, b) => Number(a) - Number(b));
}
let ALL_ROOMS = computeAllRooms(SCHEDULES);

function getActiveOrNextSlot(hhmm, shift = null) {
  const slots = shift ? getSlotsForShift(shift) : TIME_SLOTS;
  for (const slot of slots) {
    const [start, end] = slot.split('-');
    if (hhmm >= start && hhmm <= end) return { slot, status: 'now' };
  }
  for (const slot of slots) {
    const [start] = slot.split('-');
    if (hhmm < start) return { slot, status: 'next' };
  }
  return { slot: slots[0], status: 'after' };
}

function getBusyRoomsMap(dayName, slot) {
  const busy = new Map(); // room -> { group, subject, teacher }
  for (const [groupName, days] of Object.entries(SCHEDULES)) {
    const lessons = days[dayName] || [];
    for (const l of lessons) {
      if (l.time === slot && l.room) {
        const r = l.room.trim();
        if (!busy.has(r)) {
          busy.set(r, { group: groupName, subject: l.subject, teacher: l.teacher });
        }
      }
    }
  }
  return busy;
}

function getFreeUntilLabel(room, dayName, currentSlot, lang = 'uz') {
  const idx = TIME_SLOTS.indexOf(currentSlot);
  if (idx === -1) return '';
  for (let i = idx + 1; i < TIME_SLOTS.length; i++) {
    const nextSlot = TIME_SLOTS[i];
    const nextBusy = getBusyRoomsMap(dayName, nextSlot);
    if (nextBusy.has(room)) {
      const startT = nextSlot.split('-')[0];
      return lang === 'ru' ? ` (до ${startT})` : ` (${startT} gacha)`;
    }
  }
  return lang === 'ru' ? ' (свободна до конца дня)' : ' (kun oxirigacha bo‘sh)';
}

function formatRoomsText(dayName, slotIdx, floorFilter = null, viewMode = 'free', lang = 'uz', shift = 'day') {
  const slots = getSlotsForShift(shift);
  const safeSlotIdx = (Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < slots.length) ? slotIdx : 0;
  const slot = slots[safeSlotIdx];
  const paraIndex = safeSlotIdx + 1;
  const { weekday: todayWeekday, hhmm } = getTashkentTimeInfo();
  const dayLabel = (DAY_LABELS[lang] || DAY_LABELS.uz)[dayName] || dayName;
  const floorDescMap = FLOOR_INFO[lang] || FLOOR_INFO.uz;
  const shiftTag = shift === 'eve'
    ? (lang === 'ru' ? '🌙 <i>Вечернее</i>' : '🌙 <i>Kechki</i>')
    : (lang === 'ru' ? '☀️ <i>Дневное</i>' : '☀️ <i>Kunduzgi</i>');

  if (!WEEKDAYS.includes(dayName)) {
    return lang === 'ru'
      ? `🚪 <b>Статус аудиторий</b>\n\nСегодня (${dayLabel}) пар нет (выходной день).\n\n<i>⚠️ Примечание: список составлен по расписанию, перед походом проверьте аудиторию на месте.</i>`
      : `🚪 <b>Xonalar holati</b>\n\nBugun (${dayLabel}) darslar yo'q (dam olish kuni).\n\n<i>⚠️ Eslatma: Bu ro'yxat dars jadvali asosida tuzilgan, borishdan oldin xonani ko'zdan kechiring.</i>`;
  }

  const { slot: currentSlot, status } = getActiveOrNextSlot(hhmm);
  const isViewingNow = (dayName === todayWeekday && slot === currentSlot && status === 'now');
  const nowBadge = isViewingNow
    ? (lang === 'ru' ? ' 🟢 <i>(сейчас идёт пара)</i>' : ' 🟢 <i>(hozir dars ketmoqda)</i>')
    : '';

  const busy = getBusyRoomsMap(dayName, slot);
  const floorTitle = floorFilter
    ? (lang === 'ru'
        ? `${floorFilter}-й этаж (${floorDescMap[floorFilter] || 'Учебные аудитории'})`
        : `${floorFilter}-qavat (${floorDescMap[floorFilter] || 'Dars xonalari'})`)
    : (lang === 'ru' ? 'Все этажи (-1–5)' : 'Barcha qavatlar (-1–5)');

  if (viewMode === 'busy') {
    const busyRooms = ALL_ROOMS.filter((r) => {
      if (!busy.has(r)) return false;
      if (floorFilter) return getRoomFloor(r) === floorFilter;
      return true;
    });

    let text = lang === 'ru'
      ? `🔴 <b>Занятые аудитории — ${floorTitle}</b>\n${shiftTag} | 📆 <b>${dayLabel}</b> | ⏰ <b>${paraIndex}-я пара (${slot})</b>${nowBadge}\n\n`
      : `🔴 <b>Band xonalar — ${floorTitle}</b>\n${shiftTag} | 📆 <b>${dayLabel}</b> | ⏰ <b>${paraIndex}-para (${slot})</b>${nowBadge}\n\n`;
    if (busyRooms.length === 0) {
      text += lang === 'ru'
        ? `✅ В это время на <b>${floorTitle}</b> занятых аудиторий нет.\n`
        : `✅ Bu vaqtda <b>${floorTitle}</b> bo'yicha band xona yo'q.\n`;
    } else {
      for (const r of busyRooms) {
        const info = busy.get(r);
        text += `• <code>${r}</code> — <b>${escapeHtml(formatGroupDisplayName(info.group))}</b> <i>(${escapeHtml(info.subject)})</i>\n`;
      }
    }
    text += lang === 'ru'
      ? `\n<i>💡 Проверить конкретную аудиторию: <code>/xona 210</code></i>`
      : `\n<i>💡 Aniq xonani tekshirish: <code>/xona 210</code></i>`;
    return text;
  }

  const freeRooms = ALL_ROOMS.filter((r) => {
    if (busy.has(r)) return false;
    if (floorFilter) return getRoomFloor(r) === floorFilter;
    return true;
  });

  let text = lang === 'ru'
    ? `🟢 <b>Свободные аудитории — ${floorTitle}</b>\n${shiftTag} | 📆 <b>${dayLabel}</b> | ⏰ <b>${paraIndex}-я пара (${slot})</b>${nowBadge}\n\n`
    : `🟢 <b>Bo'sh xonalar — ${floorTitle}</b>\n${shiftTag} | 📆 <b>${dayLabel}</b> | ⏰ <b>${paraIndex}-para (${slot})</b>${nowBadge}\n\n`;

  if (freeRooms.length === 0) {
    text += lang === 'ru'
      ? `😔 В это время на <b>${floorTitle}</b> свободных аудиторий не найдено.\n`
      : `😔 Bu vaqtda <b>${floorTitle}</b> bo'yicha bo'sh xona topilmadi.\n`;
  } else {
    const byFloor = {};
    for (const r of freeRooms) {
      const fl = getRoomFloor(r);
      if (!byFloor[fl]) byFloor[fl] = [];
      const until = floorFilter ? getFreeUntilLabel(r, dayName, slot, lang) : '';
      byFloor[fl].push(`<code>${r}</code>${until}`);
    }
    for (const fl of Object.keys(byFloor).sort((a, b) => Number(a) - Number(b))) {
      const flNum = Number(fl);
      const desc = floorDescMap[flNum] ? ` <i>(${floorDescMap[flNum]})</i>` : '';
      text += lang === 'ru'
        ? `🏢 <b>${fl}-й этаж</b>${desc}:\n   ${byFloor[fl].join(', ')}\n`
        : `🏢 <b>${fl}-qavat</b>${desc}:\n   ${byFloor[fl].join(', ')}\n`;
    }
  }

  text += lang === 'ru'
    ? `\n🍽 <b>-1-й этаж:</b> Столовая\n💡 <i>Расписание аудитории:</i> <code>/xona 210</code>\n⚠️ <i>Примечание: список составлен по расписанию, перед походом проверьте аудиторию на месте.</i>`
    : `\n🍽 <b>-1-qavat:</b> Oshxona\n💡 <i>Xona jadvalini ko'rish:</i> <code>/xona 210</code>\n⚠️ <i>Eslatma: Bu ro'yxat dars jadvali asosida tuzilgan, borishdan oldin xonani ko'zdan kechiring.</i>`;
  return text;
}

function buildRoomKeyboard(dayName, slotIdx, floorFilter = null, viewMode = 'free', lang = 'uz', shift = 'day') {
  const slots = getSlotsForShift(shift);
  const flVal = floorFilter || 0;
  const safeSlotIdx = (Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < slots.length) ? slotIdx : 0;
  const dayShortMap = DAY_SHORT[lang] || DAY_SHORT.uz;

  const dayBtns = WEEKDAYS.map((d) => ({
    text: (d === dayName ? '• ' : '') + dayShortMap[d],
    callback_data: `rm:${d}:${safeSlotIdx}:${flVal}:${viewMode}:${shift}`
  }));

  const slotBtns = slots.map((s, idx) => ({
    text: (idx === safeSlotIdx ? '• ' : '') + `${idx + 1}) ${s.split('-')[0]}`,
    callback_data: `rm:${dayName}:${idx}:${flVal}:${viewMode}:${shift}`
  }));

  const floorBtns = [-1, 1, 2, 3, 4, 5].map((fl) => ({
    text: (floorFilter === fl ? '• ' : '') + (lang === 'ru' ? `${fl}-эт` : `${fl}-qv`),
    callback_data: `rm:${dayName}:${safeSlotIdx}:${fl}:${viewMode}:${shift}`
  }));

  const nextMode = viewMode === 'free' ? 'busy' : 'free';
  const modeBtnText = lang === 'ru'
    ? (viewMode === 'free' ? '🔴 Занятые' : '🟢 Свободные')
    : (viewMode === 'free' ? '🔴 Bandlar' : '🟢 Bo‘shlar');

  const nextShift = shift === 'eve' ? 'day' : 'eve';
  const shiftBtnText = shift === 'eve'
    ? (lang === 'ru' ? '☀️ Дневные пары' : '☀️ Kunduzgi paralar')
    : (lang === 'ru' ? '🌙 Вечерние пары' : '🌙 Kechki paralar');

  return {
    inline_keyboard: [
      dayBtns,
      slotBtns,
      floorBtns,
      [
        { text: (flVal === 0 ? '• ' : '') + (lang === 'ru' ? '🌐 Все этажи' : '🌐 Barcha qavatlar'), callback_data: `rm:${dayName}:${safeSlotIdx}:0:${viewMode}:${shift}` },
        { text: modeBtnText, callback_data: `rm:${dayName}:${safeSlotIdx}:${flVal}:${nextMode}:${shift}` },
        { text: shiftBtnText, callback_data: `rm:${dayName}:0:${flVal}:${viewMode}:${nextShift}` }
      ],
      [
        { text: lang === 'ru' ? '🎯 Спец. и практические ауд.' : '🎯 Maxsus va amaliyot xonalari', callback_data: 'rmblk:special' },
        { text: lang === 'ru' ? '🏢 Деканат и отделы' : '🏢 Dekanat va bo‘limlar', callback_data: 'rmblk:admin' }
      ],
      [
        { text: lang === 'ru' ? '🏛 Кампус и сервисы' : '🏛 Kampus va xizmatlar', callback_data: 'rmblk:service' },
        { text: lang === 'ru' ? '🏥 Медпункт (114)' : '🏥 Tibbiyot xonasi (114)', callback_data: 'rmblk:med' }
      ],
      ...(WEBAPP_BASE_URL ? [[{
        text: lang === 'ru' ? '🗺 Карта аудиторий (Web)' : '🗺 Xonalar xaritasi (Web)',
        web_app: { url: `${WEBAPP_BASE_URL}/rooms-app?lang=${lang}` }
      }]] : [])
    ]
  };
}

function formatSingleRoomInfo(roomNum, dayName, lang = 'uz') {
  const { hhmm } = getTashkentTimeInfo();
  const dayLabel = (DAY_LABELS[lang] || DAY_LABELS.uz)[dayName] || dayName;
  const { slot: curSlot, status } = getActiveOrNextSlot(hhmm);
  const dbInfo = ROOMS_DB[String(roomNum || '').trim()];
  const roomDesc = dbInfo ? (lang === 'ru' ? (dbInfo.nameRu || dbInfo.name) : dbInfo.name) : '';
  const floorNum = getRoomFloor(roomNum);
  const floorTag = dbInfo
    ? (lang === 'ru' ? `${floorNum}-й этаж` : `${floorNum}-qavat`)
    : '';

  if (dbInfo && (dbInfo.block === 'admin' || dbInfo.block === 'service' || dbInfo.block === 'unnamed')) {
    return lang === 'ru'
      ? `🚪 <b>Аудитория ${escapeHtml(roomNum)}</b> (${floorTag})\n📌 <b>Назначение:</b> ${escapeHtml(roomDesc)}\n\n<i>ℹ️ Это не учебная аудитория (в расписании пар не используется).</i>`
      : `🚪 <b>${escapeHtml(roomNum)}-xona</b> (${floorTag})\n📌 <b>Vazifasi:</b> ${escapeHtml(roomDesc)}\n\n<i>ℹ️ Bu dars xonasi emas (dars jadvalida ishlatilmaydi).</i>`;
  }

  const daySchedule = [];
  for (const s of TIME_SLOTS) {
    const busy = getBusyRoomsMap(dayName, s);
    daySchedule.push({ time: s, info: busy.get(roomNum) || null });
  }

  const titleDesc = roomDesc ? ` — <i>${escapeHtml(roomDesc)}</i>` : '';
  let text = lang === 'ru'
    ? `🚪 <b>Статус аудитории ${escapeHtml(roomNum)} (${dayLabel})</b>${titleDesc}\n\n`
    : `🚪 <b>${escapeHtml(roomNum)}-xona holati (${dayLabel})</b>${titleDesc}\n\n`;

  if (!WEEKDAYS.includes(dayName)) {
    text += lang === 'ru'
      ? `✅ Сегодня выходной — по расписанию аудитория свободна.\n`
      : `✅ Bugun dam olish kuni — xona jadval bo'yicha bo'sh.\n`;
  } else {
    const nowEntry = daySchedule.find((x) => x.time === curSlot);
    if (status === 'now') {
      if (lang === 'ru') {
        text += nowEntry?.info
          ? `🔴 <b>Сейчас (${curSlot}) ЗАНЯТА:</b> ${escapeHtml(formatGroupDisplayName(nowEntry.info.group))} — ${escapeHtml(nowEntry.info.subject)}\n\n`
          : `🟢 <b>Сейчас (${curSlot}) СВОБОДНА!</b>\n\n`;
      } else {
        text += nowEntry?.info
          ? `🔴 <b>Hozir (${curSlot}) BAND:</b> ${escapeHtml(formatGroupDisplayName(nowEntry.info.group))} — ${escapeHtml(nowEntry.info.subject)}\n\n`
          : `🟢 <b>Hozir (${curSlot}) BO'SH!</b>\n\n`;
      }
    }
    text += lang === 'ru' ? `<b>Расписание на день:</b>\n` : `<b>Kunlik jadvali:</b>\n`;
    for (const item of daySchedule) {
      if (item.info) {
        const t = item.info.teacher ? ` — ${escapeHtml(item.info.teacher)}` : '';
        text += `🔴 ${item.time}: <b>${escapeHtml(formatGroupDisplayName(item.info.group))}</b> (${escapeHtml(item.info.subject)}${t})\n`;
      } else {
        text += `🟢 ${item.time}: <i>${lang === 'ru' ? 'Свободна' : "Bo'sh"}</i>\n`;
      }
    }
  }

  text += lang === 'ru'
    ? `\n<i>⚠️ Примечание: данные приведены по расписанию, перед походом проверьте аудиторию на месте.</i>`
    : `\n<i>⚠️ Eslatma: Bu xona dars jadvali bo'yicha ko'rsatilmoqda, borishdan oldin yana bir bor tekshirib ko'ring.</i>`;
  return text;
}

function formatRoomBlockText(blockKey, lang = 'uz') {
  if (blockKey === 'med') {
    return lang === 'ru'
      ? `🏥 <b>Медпункт (Экстренная помощь)</b>\n\n📍 <b>Этаж:</b> 1-й этаж\n🚪 <b>Кабинет:</b> <code>114</code>\n\n<i>При плохом самочувствии или травме сразу обращайтесь в 114-й кабинет.</i>`
      : `🏥 <b>Tibbiyot xonasi (Tezkor yordam)</b>\n\n📍 <b>Qavat:</b> 1-qavat\n🚪 <b>Xona:</b> <code>114</code>\n\n<i>O'zingizni yomon his qilsangiz yoki yordam kerak bo'lsa, darhol 114-xonaga murojaat qiling.</i>`;
  }

  const titles = {
    special: lang === 'ru' ? '🎯 <b>Спец. и практические аудитории</b>' : '🎯 <b>Maxsus va amaliyot xonalari</b>',
    admin: lang === 'ru' ? '🏢 <b>Деканат и отделы</b>' : '🏢 <b>Dekanat va bo‘limlar</b>',
    service: lang === 'ru' ? '🏛 <b>Кампус и сервисы</b>' : '🏛 <b>Kampus va xizmatlar</b>'
  };

  const { weekday, hhmm } = getTashkentTimeInfo();
  const { slot, status } = getActiveOrNextSlot(hhmm);
  const busyNow = (blockKey === 'special' && WEEKDAYS.includes(weekday) && status === 'now')
    ? getBusyRoomsMap(weekday, slot)
    : null;

  const byFloor = {};
  for (const [rNum, info] of Object.entries(ROOMS_DB)) {
    if (info.block !== blockKey) continue;
    const fl = info.floor;
    if (!byFloor[fl]) byFloor[fl] = [];
    const label = lang === 'ru' ? (info.nameRu || info.name) : info.name;
    let statusTag = '';
    if (busyNow) {
      statusTag = busyNow.has(rNum) ? ' 🔴' : ' 🟢';
    }
    byFloor[fl].push(`• <code>${rNum}</code>${statusTag} — ${escapeHtml(label)}`);
  }

  let text = `${titles[blockKey] || ''}\n\n`;
  const floors = Object.keys(byFloor).sort((a, b) => Number(a) - Number(b));
  for (const fl of floors) {
    text += `🏢 <b>${fl}-${lang === 'ru' ? 'й этаж' : 'qavat'}</b>\n${byFloor[fl].join('\n')}\n\n`;
  }
  if (busyNow) {
    text += lang === 'ru' ? '<i>🟢 Свободна сейчас | 🔴 Занята</i>' : '<i>🟢 Hozir bo‘sh | 🔴 Band</i>';
  }
  return text.trim();
}

function handleRoomCommand(msg, argText = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const arg = (argText || '').trim();
  const { weekday, hhmm } = getTashkentTimeInfo();
  const activeDay = WEEKDAYS.includes(weekday) ? weekday : 'Monday';
  const shift = hhmm >= '17:00' ? 'eve' : 'day';
  const slots = getSlotsForShift(shift);
  const { slot } = getActiveOrNextSlot(hhmm, shift);
  const slotIdx = Math.max(0, slots.indexOf(slot));

  if (arg) {
    const floorMatch = arg.match(/^(-1|[1-5])(?:-?\s*(?:qavat|эт|этаж))?$/i);
    if (floorMatch) {
      const fl = parseInt(floorMatch[1], 10);
      return bot.sendMessage(chatId, formatRoomsText(activeDay, slotIdx, fl, 'free', lang, shift), {
        parse_mode: 'HTML',
        reply_markup: buildRoomKeyboard(activeDay, slotIdx, fl, 'free', lang, shift)
      });
    }

    if (/^\d{2,4}$/.test(arg) || /^library$/i.test(arg)) {
      const normalizedRoom = /^library$/i.test(arg) ? 'Library' : arg;
      return bot.sendMessage(chatId, formatSingleRoomInfo(normalizedRoom, activeDay, lang), {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: lang === 'ru' ? '🚪 Все свободные аудитории' : '🚪 Barcha bo‘sh xonalar', callback_data: `rm:${activeDay}:${slotIdx}:0:free:${shift}` }]]
        }
      });
    }
  }

  return bot.sendMessage(chatId, formatRoomsText(activeDay, slotIdx, null, 'free', lang, shift), {
    parse_mode: 'HTML',
    reply_markup: buildRoomKeyboard(activeDay, slotIdx, null, 'free', lang, shift)
  });
}

// ==================== GPA KALKULYATORI (/gpa) ====================
function scoreTo4Scale(score) {
  if (score >= 90) return 4.0;
  if (score >= 85) return 3.7;
  if (score >= 80) return 3.3;
  if (score >= 75) return 3.0;
  if (score >= 70) return 2.7;
  if (score >= 65) return 2.3;
  if (score >= 60) return 2.0;
  return 0.0;
}

function scoreTo5Scale(score) {
  if (score >= 90) return 5;
  if (score >= 70) return 4;
  if (score >= 60) return 3;
  return 2;
}

function handleGpaCommand(msg, argText = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const input = (argText || '').trim();

  if (!input) {
    const gpaOpts = { parse_mode: 'HTML' };
    if (WEBAPP_BASE_URL && !isGroupChat(msg)) {
      gpaOpts.reply_markup = {
        inline_keyboard: [[{
          text: lang === 'ru' ? '🚀 Интерактивный калькулятор GPA' : '🚀 Interaktiv GPA Kalkulyator',
          web_app: { url: `${WEBAPP_BASE_URL}/app?lang=${lang}` }
        }]]
      };
    }
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `📊 <b>Калькулятор GPA</b>\n\n` +
          `Введите для каждого предмета <code>кредит:балл</code>:\n\n` +
          `<b>Пример (100-балльная система):</b>\n<code>/gpa 4:88, 6:76, 4:92, 2:85</code>\n\n` +
          `<b>Пример (5-балльная оценка):</b>\n<code>/gpa 4:5, 6:4, 4:5</code>`
        : `📊 <b>GPA Kalkulyatori</b>\n\n` +
          `Har bir fan uchun <code>kredit:ball</code> ko'rinishida yozing:\n\n` +
          `<b>Misol (100 ballik tizim):</b>\n<code>/gpa 4:88, 6:76, 4:92, 2:85</code>\n\n` +
          `<b>Misol (5 ballik baho):</b>\n<code>/gpa 4:5, 6:4, 4:5</code>`,
      gpaOpts
    );
  }

  const tokens = input.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean);
  const items = [];
  for (const tok of tokens) {
    const m = tok.match(/^(\d+(?:\.\d+)?)\s*[:\s\-]\s*(\d+(?:\.\d+)?)$/);
    if (m) {
      const credit = parseFloat(m[1]);
      const grade = parseFloat(m[2]);
      if (credit > 0 && grade >= 0 && grade <= 100) {
        items.push({ credit, grade });
      }
    }
  }

  if (items.length === 0) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⚠️ Неверный формат. Пример: <code>/gpa 4:88, 6:76, 4:92</code>"
        : "⚠️ Format noto'g'ri. Misol: <code>/gpa 4:88, 6:76, 4:92</code>",
      { parse_mode: 'HTML' }
    );
  }

  const isFiveScale = items.every((x) => x.grade <= 5);
  let totalCredits = 0;
  let sum5 = 0;
  let sum4 = 0;
  let sum100 = 0;

  for (const it of items) {
    totalCredits += it.credit;
    if (isFiveScale) {
      sum5 += it.credit * it.grade;
      const gpa4 = it.grade >= 5 ? 4.0 : it.grade >= 4 ? 3.0 : it.grade >= 3 ? 2.0 : 0.0;
      sum4 += it.credit * gpa4;
    } else {
      sum100 += it.credit * it.grade;
      sum5 += it.credit * scoreTo5Scale(it.grade);
      sum4 += it.credit * scoreTo4Scale(it.grade);
    }
  }

  const avg5 = (sum5 / totalCredits).toFixed(2);
  const avg4 = (sum4 / totalCredits).toFixed(2);
  const avg100 = isFiveScale ? null : (sum100 / totalCredits).toFixed(1);

  let text = lang === 'ru' ? `📊 <b>Результат расчёта GPA</b>\n\n` : `📊 <b>GPA Hisoblash Natijasi</b>\n\n`;
  if (lang === 'ru') {
    text += `• Количество предметов: <b>${items.length}</b>\n`;
    text += `• Всего кредитов: <b>${totalCredits}</b>\n`;
    if (avg100) text += `• Средний процент (100-балльная): <b>${avg100}%</b>\n`;
    text += `• <b>GPA (по 5.0 шкале): ${avg5}</b>\n`;
    text += `• <b>GPA (по 4.0 шкале): ${avg4}</b>`;
  } else {
    text += `• Fanlar soni: <b>${items.length} ta</b>\n`;
    text += `• Jami kredit: <b>${totalCredits}</b>\n`;
    if (avg100) text += `• O'rtacha foiz (100 ballik): <b>${avg100}%</b>\n`;
    text += `• <b>GPA (5.0 tizimda): ${avg5}</b>\n`;
    text += `• <b>GPA (4.0 tizimda): ${avg4}</b>`;
  }

  bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
}

// ==================== POMODORO FOKUS TAYMERI (/fokus) ====================
const activeFocusTimers = new Map();

function handleFocusCommand(msg, argText = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const arg = (argText || '').trim().toLowerCase();

  if (arg === 'stop' || arg === 'toxtat' || arg === "to'xta" || arg === 'стоп') {
    const existing = activeFocusTimers.get(chatId);
    if (!existing) {
      return bot.sendMessage(
        chatId,
        lang === 'ru' ? "ℹ️ Сейчас нет активного таймера фокуса." : "ℹ️ Hozir faol fokus taymeri yo'q."
      );
    }
    clearTimeout(existing.timerId);
    activeFocusTimers.delete(chatId);
    return bot.sendMessage(
      chatId,
      lang === 'ru' ? "🛑 Таймер фокуса остановлен." : "🛑 Fokus taymeri to'xtatildi."
    );
  }

  if (activeFocusTimers.has(chatId)) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "🍅 У вас уже запущен таймер фокуса! Чтобы остановить: <code>/fokus stop</code>"
        : "🍅 Sizda allaqachon fokus taymeri ishlamoqda! To'xtatish uchun: <code>/fokus stop</code>",
      { parse_mode: 'HTML' }
    );
  }

  let minutes = 25;
  if (arg) {
    const parsed = parseInt(arg, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > 90) {
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "⚠️ Введите минуты от 1 до 90. Пример: <code>/fokus 25</code>"
          : "⚠️ Daqiqani 1 dan 90 gacha kiriting. Misol: <code>/fokus 25</code>",
        { parse_mode: 'HTML' }
      );
    }
    minutes = parsed;
  }

  const breakMins = minutes >= 20 ? 5 : 2;
  const timerId = setTimeout(() => {
    activeFocusTimers.delete(chatId);
    const curPref = userSchedulePrefs.get(String(chatId)) || {};
    if (curPref.focusNotify !== false) {
      bot.sendMessage(
        chatId,
        lang === 'ru'
          ? `🔔 <b>Время фокуса вышло (${minutes} мин)!</b>\n\nОтличная работа! Теперь отдохните <b>${breakMins} мин</b> (дайте глазам отдых, попейте воды).`
          : `🔔 <b>Fokus vaqti tugadi (${minutes} daqiqa)!</b>\n\nAjoyib ish! Endi <b>${breakMins} daqiqa</b> tanaffus qiling (ko'zlarga dam bering, suv iching).`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }

    const breakId = setTimeout(() => {
      activeFocusTimers.delete(chatId);
      const latestPref = userSchedulePrefs.get(String(chatId)) || {};
      if (latestPref.focusNotify !== false) {
        bot.sendMessage(
          chatId,
          lang === 'ru'
            ? "⚡ <b>Перерыв закончился!</b>\nЧтобы начать новый раунд, нажмите <code>/fokus</code>."
            : "⚡ <b>Tanaffus tugadi!</b>\nYangi raundni boshlash uchun <code>/fokus</code> bosing.",
          { parse_mode: 'HTML' }
        ).catch(() => {});
      }
    }, breakMins * 60 * 1000);

    activeFocusTimers.set(chatId, { timerId: breakId });
  }, minutes * 60 * 1000);

  activeFocusTimers.set(chatId, { timerId });
  const focusOpts = { parse_mode: 'HTML' };
  if (WEBAPP_BASE_URL && !isGroupChat(msg)) {
    focusOpts.reply_markup = {
      inline_keyboard: [[{
        text: lang === 'ru' ? '🍅 Живой таймер Фокуса' : '🍅 Jonli Fokus Taymer',
        web_app: { url: `${WEBAPP_BASE_URL}/focus-app?lang=${lang}` }
      }]]
    };
  }
  bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `🍅 <b>Таймер фокуса запущен: ${minutes} мин!</b>\n\nСосредоточьтесь, я сообщу, когда время выйдет.\n<i>Остановить:</i> <code>/fokus stop</code>`
      : `🍅 <b>Fokus taymeri boshlandi: ${minutes} daqiqa!</b>\n\nDiqqatni jamlang, vaqt tugaganda o'zim xabar beraman.\n<i>To'xtatish:</i> <code>/fokus stop</code>`,
    focusOpts
  );
}

// ==================== FLASHCARD YODLASH KARTALARI (/karta) ====================
// Umumiy Flashcard yuborish yordamchisi
async function sendFlashcards(chatId, topicLabel, prompt) {
  const lang = getLang(chatId);
  bot.sendChatAction(chatId, 'typing');
  try {
    const sysPrompt = lang === 'ru'
      ? "Вы — преподаватель, создающий карточки для экзамена на русском языке. Возвращайте только чистый JSON-массив."
      : "Siz o'zbek tilida imtihon kartochkalari tuzuvchi ustozsiz. Faqat toza JSON massiv qaytaring.";
    const { reply } = await askGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      sysPrompt,
      { responseMimeType: 'application/json', temperature: 0.5 }
    );

    const jsonMatch = reply.match(/\[[\s\S]*\]/);
    const cards = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
    if (!Array.isArray(cards) || cards.length === 0) throw new Error("Kartalar shakllanmadi.");

    let text = lang === 'ru'
      ? `🃏 <b>Карточки: ${escapeHtml(topicLabel)}</b>\n<i>Нажмите на скрытый текст, чтобы увидеть ответ:</i>\n\n`
      : `🃏 <b>Flashcard: ${escapeHtml(topicLabel)}</b>\n<i>Javobni ko'rish uchun qora chiziq ustiga bosing:</i>\n\n`;
    cards.slice(0, 6).forEach((c, i) => {
      const q = escapeHtml(cleanLatexToUnicode(String(c.q || '')));
      const a = escapeHtml(cleanLatexToUnicode(String(c.a || '')));
      if (q && a) {
        text += `<b>${i + 1}. ${q}</b>\n👉 <tg-spoiler>${a}</tg-spoiler>\n\n`;
      }
    });

    await bot.sendMessage(chatId, text.trim(), { parse_mode: 'HTML' });
  } catch (err) {
    console.error("Flashcard xatosi:", err.message);
    bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⚠️ Ошибка при создании карточек. Попробуйте ещё раз."
        : "⚠️ Flashcard yaratishda xatolik yuz berdi. Qayta urinib ko'ring."
    );
  }
}

async function handleFlashcardCommand(msg, topicArg = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const userId = msg.from?.id;
  const topic = (topicArg || '').trim();

  if (!topic) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `🃏 <b>Карточки (Flashcards) для экзамена</b>\n\nНапишите тему, и я создам карточки со скрытым ответом:\n\n<b>Примеры:</b>\n<code>/karta Квантовая физика</code>\n<code>/karta Неправильные глаголы</code>\n<code>/karta Основы права</code>`
        : `🃏 <b>Imtihon uchun Flashcard kartalari</b>\n\nMavzu nomini yozing, sizga yashirin javobli savol-javob kartalarini tuzib beraman:\n\n<b>Misollar:</b>\n<code>/karta Kvant fizikasi</code>\n<code>/karta Ingliz tili irregular verbs</code>\n<code>/karta Konstitutsiya asoslari</code>`,
      { parse_mode: 'HTML' }
    );
  }

  if (!checkRateLimit(userId, chatId)) return;

  const prompt = lang === 'ru'
    ? `Составь 5 самых важных карточек (вопрос-ответ) для подготовки к экзамену по теме "${topic}" на русском языке. ` +
      `Верни ТОЛЬКО чистый JSON-массив: [{"q": "Вопрос", "a": "Короткий точный ответ"}]. Не используй LaTeX.`
    : `"${topic}" mavzusi bo'yicha imtihonga tayyorlanish uchun 5 ta eng muhim savol-javob (flashcard) tuzib ber. ` +
      `Faqat toza JSON massiv qaytar: [{"q": "Savol", "a": "Qisqa aniq javob"}]. ` +
      `LaTeX ishlatma (oddiy Unicode ishlat).`;

  await sendFlashcards(chatId, topic, prompt);
}

// ==================== O'QITUVCHINI TOPISH (/ustoz) ====================
const CYR_TO_LAT = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'j',
  'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o',
  'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'x', 'ц': 's',
  'ч': 'ch', 'ш': 'sh', 'щ': 'sh', 'ъ': '', 'ы': 'i', 'ь': '', 'э': 'e', 'ю': 'yu',
  'я': 'ya', 'ў': "o'", 'қ': 'q', 'ғ': "g'", 'ҳ': 'h'
};

function normalizeTeacherSearch(str) {
  let out = String(str || '').toLowerCase()
    .replace(/[ʻʼ’`']/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  let res = '';
  for (const ch of out) {
    res += (CYR_TO_LAT[ch] !== undefined) ? CYR_TO_LAT[ch] : ch;
  }
  return res;
}

function buildTeacherIndex() {
  const map = new Map(); // canonicalKey -> { name, searchKey, lessonsByDay: { Monday: [...] } }
  for (const [groupName, days] of Object.entries(SCHEDULES)) {
    for (const [dayName, lessons] of Object.entries(days)) {
      for (const l of lessons) {
        const rawName = (l.teacher || '').trim();
        if (!rawName) continue;
        const searchKey = normalizeTeacherSearch(rawName);
        const canonicalKey = searchKey.replace(/'/g, '');
        if (!map.has(canonicalKey)) {
          map.set(canonicalKey, {
            name: rawName,
            searchKey,
            canonicalKey,
            lessonsByDay: {}
          });
        }
        const entry = map.get(canonicalKey);
        if (!entry.lessonsByDay[dayName]) entry.lessonsByDay[dayName] = [];
        entry.lessonsByDay[dayName].push({
          time: l.time || '',
          subject: l.subject || '',
          type: l.type || '',
          room: l.room || '',
          group: groupName
        });
      }
    }
  }
  for (const entry of map.values()) {
    for (const dayName of Object.keys(entry.lessonsByDay)) {
      entry.lessonsByDay[dayName].sort((a, b) => a.time.localeCompare(b.time));
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

let TEACHERS_LIST = buildTeacherIndex();
if (typeof setLangPersistHandler === 'function') {
  setLangPersistHandler((langsObj) => supabaseUpsert('user_langs', langsObj));
}
supabaseLoadAll();

// ==================== ADMIN: JADVALNI JONLI YANGILASH ====================
const EXCEL_DAY_MAP = {
  monday: 'Monday',
  dushanba: 'Monday',
  'понедельник': 'Monday',
  tuesday: 'Tuesday',
  seshanba: 'Tuesday',
  'вторник': 'Tuesday',
  wednesday: 'Wednesday',
  chorshanba: 'Wednesday',
  'среда': 'Wednesday',
  thursday: 'Thursday',
  payshanba: 'Thursday',
  'четверг': 'Thursday',
  friday: 'Friday',
  juma: 'Friday',
  'пятница': 'Friday',
  saturday: 'Saturday',
  shanba: 'Saturday',
  'суббота': 'Saturday'
};

function parseMatrixExcelBufferToSchedules(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error("Excel faylida varaq (sheet) topilmadi.");
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' })
    .map((row) => row.map((cell) => String(cell ?? '').replace(/\s+/g, ' ').trim()));

  const headerIdx = rows.findIndex(
    (row) => row.length >= 3 && row[0].toLowerCase() === 'sana' && row[1].toLowerCase() === 'vaqt'
  );
  if (headerIdx === -1) {
    throw new Error("'Sana, Vaqt' sarlavha qatori topilmadi (universitet matritsa formati kutilmoqda).");
  }

  const headerRow = rows[headerIdx];
  const groupCols = [];
  for (let col = 2; col < headerRow.length; col += 2) {
    const gName = headerRow[col];
    if (gName) groupCols.push({ col, gName });
  }
  if (groupCols.length === 0) {
    throw new Error("Excel sarlavhasida guruh nomlari topilmadi.");
  }

  const result = {};
  for (const { gName } of groupCols) {
    result[gName] = { Monday: [], Tuesday: [], Wednesday: [], Thursday: [], Friday: [] };
  }

  let currentDay = null;
  let r = headerIdx + 1;
  while (r < rows.length) {
    const subjectRow = rows[r] || [];
    const dayCell = (subjectRow[0] || '').toLowerCase();
    if (EXCEL_DAY_MAP[dayCell]) currentDay = EXCEL_DAY_MAP[dayCell];

    const timeClean = (subjectRow[1] || '').replace(/[–—]/g, '-').replace(/\s+/g, '');
    const timeMatch = timeClean.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!timeMatch || !currentDay) {
      r += 1;
      continue;
    }
    const normalizedTime = `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}-${timeMatch[3].padStart(2, '0')}:${timeMatch[4]}`;

    const teacherRow = rows[r + 1] || [];
    const metaRow = rows[r + 2] || [];

    for (const { col, gName } of groupCols) {
      const subject = subjectRow[col] || '';
      if (!subject) continue;

      const teacher = teacherRow[col] || '';
      const type = metaRow[col] || '';
      const room = metaRow[col + 1] || '';

      if (!result[gName][currentDay]) result[gName][currentDay] = [];
      result[gName][currentDay].push({
        time: normalizedTime,
        subject,
        teacher,
        type,
        room
      });
    }

    r += 3;
  }

  return result;
}

function validateSchedulesObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error("Noto'g'ri JSON tuzilmasi (obyekt bo'lishi kerak).");
  }
  const groupKeys = Object.keys(obj);
  if (groupKeys.length === 0) {
    throw new Error("Jadval bo'sh (hech qanday guruh topilmadi).");
  }
  let lessonCount = 0;
  for (const g of groupKeys) {
    const days = obj[g];
    if (!days || typeof days !== 'object') {
      throw new Error(`"${g}" guruhi ma'lumotlari noto'g'ri formatda.`);
    }
    for (const list of Object.values(days)) {
      if (Array.isArray(list)) lessonCount += list.length;
    }
  }
  if (lessonCount === 0) {
    throw new Error("Faylda birorta ham dars topilmadi.");
  }
  return lessonCount;
}

function detectShiftOfSchedules(obj) {
  let dayLessons = 0;
  let eveLessons = 0;
  for (const days of Object.values(obj || {})) {
    for (const list of Object.values(days || {})) {
      if (!Array.isArray(list)) continue;
      for (const l of list) {
        const m = String(l.time || '').match(/^(\d{1,2}):/);
        if (m) {
          if (parseInt(m[1], 10) >= 17) eveLessons++;
          else dayLessons++;
        }
      }
    }
  }
  if (eveLessons > 0 && dayLessons === 0) return 'eve';
  if (dayLessons > 0 && eveLessons === 0) return 'day';
  return 'mixed';
}

function makeEveningKey(g) {
  const s = String(g || '').trim();
  if (/^\d{2}K-/i.test(s) || /^kechki\s+/i.test(s)) return s;
  if (/^\d{2}-/.test(s)) return s.replace(/^(\d{2})-/, '$1K-');
  return `Kechki ${s}`;
}

function reloadSchedulesInMemory(newSchedulesObj) {
  validateSchedulesObject(newSchedulesObj);

  // Jadval yangilanishidan oldin talabalarning eski guruh nomlarini eslab qolamiz (indeks siljimasligi uchun)
  const oldGroupNames = GROUP_NAMES.slice();
  const userOldGroups = new Map();
  for (const [cid, pref] of userSchedulePrefs.entries()) {
    if (pref && Number.isInteger(pref.groupIdx) && oldGroupNames[pref.groupIdx]) {
      userOldGroups.set(cid, oldGroupNames[pref.groupIdx]);
    }
  }

  if (fs.existsSync(SCHEDULES_FILE)) {
    fs.copyFileSync(SCHEDULES_FILE, SCHEDULES_BACKUP_FILE);
  }
  fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(newSchedulesObj, null, 2), 'utf8');
  supabaseUpsert('schedules', newSchedulesObj);

  SCHEDULES = newSchedulesObj;
  GROUP_NAMES = Object.keys(SCHEDULES);
  ALL_ROOMS = computeAllRooms(SCHEDULES);
  TEACHERS_LIST = buildTeacherIndex();

  // Talabalarning groupIdx larini yangi GROUP_NAMES dagi mos guruhga qayta bog'laymiz
  let remapped = false;
  for (const [cid, oldName] of userOldGroups.entries()) {
    let newIdx = GROUP_NAMES.indexOf(oldName);
    if (newIdx === -1) {
      const oldDisp = formatGroupDisplayName(oldName).toLowerCase();
      const oldIsEve = /kechki|вечер|\d{2}k-/i.test(oldName);
      newIdx = GROUP_NAMES.findIndex((g) => formatGroupDisplayName(g).toLowerCase() === oldDisp && isEveningGroup(g) === oldIsEve);
    }
    const pref = userSchedulePrefs.get(cid);
    if (pref && newIdx !== -1 && pref.groupIdx !== newIdx) {
      userSchedulePrefs.set(cid, { ...pref, groupIdx: newIdx });
      remapped = true;
    }
  }
  if (remapped) saveSchedulePrefs();

  return {
    groupsCount: GROUP_NAMES.length,
    roomsCount: ALL_ROOMS.length,
    teachersCount: TEACHERS_LIST.length
  };
}

function handleScheduleUpdateCommand(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const lang = getLang(chatId);

  if (!isAdmin(userId)) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `⛔ Эта команда доступна только администратору.\n\nЕсли вы администратор, добавьте в <code>.env</code> (или переменные Render):\n<code>ADMIN_USER_IDS=${userId}</code>`
        : `⛔ Bu buyruq faqat admin uchun.\n\nAgar admin bo'lsangiz, <code>.env</code> (yoki Render Environment) ga qo'shing:\n<code>ADMIN_USER_IDS=${userId}</code>`,
      { parse_mode: 'HTML' }
    );
  }

  pendingScheduleUpload.set(chatId, true);
  return bot.sendMessage(
    chatId,
    lang === 'ru'
      ? "📤 <b>Обновление расписания</b>\n\nОтправьте новый файл <b>Excel (.xlsx)</b> или <b>schedules.json</b>.\nБот автоматически проверит файл и обновит расписание, аудитории и преподавателей <b>без перезагрузки</b>."
      : "📤 <b>Dars jadvalini yangilash</b>\n\nYangi <b>Excel (.xlsx)</b> yoki <b>schedules.json</b> faylini yuboring.\nBot faylni tekshirib, jadval, xonalar va ustozlar ro'yxatini <b>qayta ishga tushirmasdan</b> darhol yangilaydi.",
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: lang === 'ru' ? '❌ Отмена' : '❌ Bekor qilish', callback_data: 'cfg:sched_cancel' }]]
      }
    }
  );
}

function formatTeacherScheduleText(teacherIdx, dayName = 'ALL', lang = 'uz') {
  const teacher = TEACHERS_LIST[teacherIdx];
  if (!teacher) return lang === 'ru' ? "⚠️ Преподаватель не найден." : "⚠️ O'qituvchi topilmadi.";

  const { weekday, hhmm } = getTashkentTimeInfo();
  let text = `👨‍🏫 <b>${escapeHtml(teacher.name)}</b>\n`;

  // Hozirgi holat (agar ish kuni bo'lsa)
  if (WEEKDAYS.includes(weekday)) {
    const todayLessons = teacher.lessonsByDay[weekday] || [];
    const currentLesson = todayLessons.find((l) => {
      const [s, e] = String(l.time).split('-');
      return s && e && hhmm >= s && hhmm <= e;
    });
    if (currentLesson) {
      const roomPart = currentLesson.room
        ? (lang === 'ru' ? ` — <b>ауд. ${escapeHtml(currentLesson.room)}</b>` : ` — <b>${escapeHtml(currentLesson.room)}-xona</b>`)
        : '';
      text += lang === 'ru'
        ? `🟢 <i>Сейчас на паре:</i> ${escapeHtml(formatGroupDisplayName(currentLesson.group))}${roomPart} (${escapeHtml(currentLesson.time)})\n`
        : `🟢 <i>Hozir darsda:</i> ${escapeHtml(formatGroupDisplayName(currentLesson.group))}${roomPart} (${escapeHtml(currentLesson.time)})\n`;
    } else {
      text += lang === 'ru'
        ? `⚪️ <i>Сейчас пары нет</i>\n`
        : `⚪️ <i>Ayni damda darsi yo'q</i>\n`;
    }
  }
  text += '\n';

  const dayLabelsMap = DAY_LABELS[lang] || DAY_LABELS.uz;

  if (dayName === 'ALL') {
    let totalCount = 0;
    for (const d of WEEKDAYS) {
      const list = teacher.lessonsByDay[d] || [];
      if (list.length === 0) continue;
      totalCount += list.length;
      text += `📅 <b>${dayLabelsMap[d]}</b>:\n`;
      for (const l of list) {
        const roomTag = l.room ? ` | 🚪 <b>${escapeHtml(l.room)}</b>` : '';
        text += `  • ⏰ <code>${escapeHtml(l.time)}</code> — <b>${escapeHtml(formatGroupDisplayName(l.group))}</b>${roomTag}\n    📚 ${escapeHtml(l.subject)}\n`;
      }
      text += '\n';
    }
    if (totalCount === 0) {
      text += lang === 'ru' ? "Расписание для этого преподавателя не найдено." : "Bu o'qituvchi uchun dars jadvali topilmadi.";
    }
    return text.trim();
  }

  const dayLabel = dayLabelsMap[dayName] || dayName;
  const list = teacher.lessonsByDay[dayName] || [];
  text += `📅 <b>${dayLabel}</b>\n\n`;
  if (list.length === 0) {
    text += lang === 'ru' ? `🎉 В этот день пар нет.` : `🎉 Bu kunda darslari yo'q.`;
  } else {
    list.forEach((l, i) => {
      const roomLine = l.room ? `\n   🚪 ${lang === 'ru' ? 'Аудитория' : 'Xona'}: <b>${escapeHtml(l.room)}</b>` : '';
      const typeTag = l.type ? ` <i>(${escapeHtml(l.type)})</i>` : '';
      text += `${i + 1}. ⏰ <b>${escapeHtml(l.time)}</b> — 👥 <code>${escapeHtml(formatGroupDisplayName(l.group))}</code>\n   📚 ${escapeHtml(l.subject)}${typeTag}${roomLine}\n\n`;
    });
  }
  return text.trim();
}

function buildTeacherKeyboard(teacherIdx, activeDay = 'ALL', lang = 'uz') {
  const { weekday } = getTashkentTimeInfo();
  const todayTarget = WEEKDAYS.includes(weekday) ? weekday : 'Monday';
  const dayShortMap = DAY_SHORT[lang] || DAY_SHORT.uz;
  const dayButtons = WEEKDAYS.map((d) => ({
    text: (d === activeDay ? '• ' : '') + dayShortMap[d],
    callback_data: `ustoz:d:${teacherIdx}:${d}`
  }));

  const todayTxt = lang === 'ru' ? '📅 Пары сегодня' : '📅 Bugungi darslar';
  const weekTxt = lang === 'ru' ? '🗓 На неделю' : '🗓 Haftalik';

  return {
    inline_keyboard: [
      dayButtons,
      [
        { text: (activeDay === todayTarget ? '• ' : '') + todayTxt, callback_data: `ustoz:d:${teacherIdx}:${todayTarget}` },
        { text: (activeDay === 'ALL' ? '• ' : '') + weekTxt, callback_data: `ustoz:d:${teacherIdx}:ALL` }
      ]
    ]
  };
}

function handleTeacherCommand(msg, queryArg = '') {
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const rawQuery = (queryArg || '').trim();

  if (!rawQuery) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `👨‍🏫 <b>Поиск преподавателя</b>\n\nВ базе всего <b>${TEACHERS_LIST.length}</b> преподавателей.\nВведите имя или фамилию:\n\n<b>Примеры:</b>\n<code>/ustoz Ахмедов</code>\n<code>/ustoz Дадахон</code>\n<code>/ustoz Babayarov</code>`
        : `👨‍🏫 <b>O'qituvchini topish</b>\n\nJadvalda jami <b>${TEACHERS_LIST.length}</b> nafar ustoz mavjud.\nQaysi ustozni qidiryapsiz? Ism yoki familiyasini yozing:\n\n<b>Misollar:</b>\n<code>/ustoz Axmedov</code>\n<code>/ustoz Dadaxon</code>\n<code>/ustoz Babayarov</code>`,
      { parse_mode: 'HTML' }
    );
  }

  const normQuery = normalizeTeacherSearch(rawQuery).replace(/'/g, '');
  const matches = [];
  TEACHERS_LIST.forEach((t, idx) => {
    if (t.canonicalKey.includes(normQuery)) {
      matches.push({ idx, teacher: t });
    }
  });

  if (matches.length === 0) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? `😔 Преподаватель по запросу «<b>${escapeHtml(rawQuery)}</b>» не найден.\nПопробуйте ввести только фамилию или часть имени (напр.: <code>/ustoz Axmedov</code>).`
        : `😔 "<b>${escapeHtml(rawQuery)}</b>" bo'yicha o'qituvchi topilmadi.\nIsm yoki familiyaning bir qismini yozib ko'ring (masalan: <code>/ustoz Axmedov</code>).`,
      { parse_mode: 'HTML' }
    );
  }

  if (matches.length === 1) {
    const idx = matches[0].idx;
    const { weekday } = getTashkentTimeInfo();
    const initialDay = WEEKDAYS.includes(weekday) ? weekday : 'ALL';
    return bot.sendMessage(chatId, formatTeacherScheduleText(idx, initialDay, lang), {
      parse_mode: 'HTML',
      reply_markup: buildTeacherKeyboard(idx, initialDay, lang)
    });
  }

  const buttons = matches.slice(0, 10).map(({ idx, teacher }) => ([{
    text: `👨‍🏫 ${teacher.name}`,
    callback_data: `ustoz:pick:${idx}`
  }]));

  return bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `🔍 По запросу «<b>${escapeHtml(rawQuery)}</b>» найдено преподавателей: <b>${matches.length}</b>. Выберите нужного:`
      : `🔍 "<b>${escapeHtml(rawQuery)}</b>" bo'yicha <b>${matches.length}</b> ta ustoz topildi. Keraklisini tanlang:`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } }
  );
}

// Buyruqlar
bot.onText(/^\/jadval(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleScheduleCommand(msg, match[1]);
});

bot.onText(/^\/xona(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleRoomCommand(msg, match[1]);
});

bot.onText(/^\/ustoz(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleTeacherCommand(msg, match[1]);
});

bot.onText(/^\/gpa(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleGpaCommand(msg, match[1]);
});

bot.onText(/^\/fokus(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleFocusCommand(msg, match[1]);
});

bot.onText(/^\/karta(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleFlashcardCommand(msg, match[1]);
});
bot.onText(/^\/start(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendLanguagePicker(msg.chat.id, true);
});

bot.onText(/^\/help(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendWelcome(msg);
});

bot.onText(/^\/about(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  const text = lang === 'ru'
    ? `🎓 <b>My IUSI</b> — умный учебный помощник для студентов Международного университета социальных инноваций.\n\n` +
      `Проект разработан для удобства студентов: расписание занятий, поиск свободных аудиторий и преподавателей, калькулятор GPA и ИИ-ассистент.\n\n` +
      `👨‍💻 <b>Разработчик:</b> @Mds_12_2\n` +
      `⚙️ <b>Технологии:</b> Node.js • Gemini AI • Telegram WebApps\n` +
      `📩 <b>Предложения и вопросы:</b> @Mds_12_2`
    : lang === 'uz_cyrl'
      ? `🎓 <b>My IUSI</b> — Халқаро Ижтимоий Инновациялар Университети талабалари учун ақлли ўқув ёрдамчиси.\n\n` +
        `Лойиҳа талабаларнинг ўқув жараёнини енгиллаштириш мақсадида ишлаб чиқилган: дарс жадвали, бўш хоналар, устозлар жадвали, GPA калькулятори ва AI ёрдамчи.\n\n` +
        `👨‍💻 <b>Ишлаб чиқувчи:</b> @Mds_12_2\n` +
        `⚙️ <b>Технологиялар:</b> Node.js • Gemini AI • Telegram WebApps\n` +
        `📩 <b>Таклиф ва мурожаатлар:</b> @Mds_12_2`
      : `🎓 <b>My IUSI</b> — Xalqaro Ijtimoiy Innovatsiyalar Universiteti talabalari uchun aqlli o‘quv yordamchisi.\n\n` +
        `Loyiha talabalarning o‘quv jarayonini yengillashtirish maqsadida ishlab chiqilgan: dars jadvali, bo‘sh xonalar, ustozlar jadvali, GPA kalkulyatori va AI yordamchi.\n\n` +
        `👨‍💻 <b>Ishlab chiquvchi:</b> @Mds_12_2\n` +
        `⚙️ <b>Texnologiyalar:</b> Node.js • Gemini AI • Telegram WebApps\n` +
        `📩 <b>Taklif va murojaatlar:</b> @Mds_12_2`;

  const btnText = lang === 'ru' ? '📩 Написать разработчику' : (lang === 'uz_cyrl' ? '📩 Муаллифга ёзиш' : '📩 Muallifga yozish');
  bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[{ text: btnText, url: 'https://t.me/Mds_12_2' }]]
    }
  });
});

bot.onText(/^\/(lang|til)(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendLanguagePicker(msg.chat.id, false);
});

bot.onText(/^\/(settings|sozlamalar)(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendSettingsMenu(msg.chat.id, msg.from?.id);
});

bot.onText(/^\/jadval_yangila(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  handleScheduleUpdateCommand(msg);
});

bot.onText(/^\/myid(?:@\w+)?$/, (msg) => {
  const uid = msg.from?.id;
  const lang = getLang(msg.chat.id);
  bot.sendMessage(
    msg.chat.id,
    lang === 'ru'
      ? `🆔 Ваш Telegram ID: <code>${uid}</code>`
      : `🆔 Sizning Telegram ID raqamingiz: <code>${uid}</code>`,
    { parse_mode: 'HTML' }
  );
});

function formatUptime(ms, lang = 'uz') {
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hrs = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (lang === 'ru') {
    return `${days > 0 ? days + ' дн ' : ''}${hrs} ч ${mins} мин`;
  }
  return `${days > 0 ? days + ' kun ' : ''}${hrs} soat ${mins} daq`;
}

function formatStatsDashboard(lang = 'uz') {
  const { dateStr } = getTashkentTimeInfo();
  const usersArr = Object.values(botStats.users || {});
  const totalUsers = usersArr.length;
  const activeToday = usersArr.filter((u) => u.lastSeen === dateStr).length;
  const todayActions = botStats.daily[dateStr] || 0;

  const langCounts = getLangStats();
  let morningOnCount = 0;
  let beforeOnCount = 0;
  let dayUsersCount = 0;
  let eveUsersCount = 0;
  const groupCounts = {};
  for (const pref of userSchedulePrefs.values()) {
    if (pref.notify !== false) morningOnCount += 1;
    if (pref.beforeLesson === true) beforeOnCount += 1;
    const gName = Number.isInteger(pref.groupIdx) ? GROUP_NAMES[pref.groupIdx] : null;
    if (gName) {
      groupCounts[gName] = (groupCounts[gName] || 0) + 1;
      if (isEveningGroup(gName)) eveUsersCount += 1;
      else dayUsersCount += 1;
    }
  }

  const topCommands = Object.entries(botStats.commands || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7)
    .map(([k, v]) => `  • <code>${escapeHtml(k)}</code>: <b>${v}</b>`)
    .join('\n') || (lang === 'ru' ? '  <i>Пока нет данных</i>' : '  <i>Hozircha ma’lumot yo‘q</i>');

  const topGroups = Object.entries(groupCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([g, c]) => `  • ${escapeHtml(formatGroupDisplayName(g))}: <b>${c}</b>`)
    .join('\n') || (lang === 'ru' ? '  <i>Группы ещё не выбраны</i>' : '  <i>Hali guruh tanlanmagan</i>');

  const uptimeStr = formatUptime(Date.now() - BOT_STARTED_AT, lang);

  if (lang === 'ru') {
    return `📊 <b>Панель статистики и управления</b>\n\n` +
      `👥 <b>Пользователи:</b>\n` +
      `  • Всего в базе: <b>${totalUsers}</b> (☀️ ${dayUsersCount} | 🌙 ${eveUsersCount})\n` +
      `  • Активных сегодня (${dateStr}): <b>${activeToday}</b>\n` +
      `  • Действий сегодня / всего: <b>${todayActions}</b> / <b>${botStats.totalActions}</b>\n\n` +
      `🌐 <b>Языки:</b> 🇺🇿 Латиница: <b>${langCounts.uz}</b> | 🇺🇿 Кирилл: <b>${langCounts.uz_cyrl}</b> | 🇷🇺 Рус: <b>${langCounts.ru}</b>\n` +
      `🔔 <b>Уведомления:</b> Ежедн.: <b>${morningOnCount}</b> | За 10 мин: <b>${beforeOnCount}</b>\n` +
      `⏱ <b>Аптайм:</b> ${uptimeStr} | 🎓 Групп в расп.: <b>${GROUP_NAMES.length}</b>\n\n` +
      `🔥 <b>Топ функций:</b>\n${topCommands}\n\n` +
      `🏫 <b>Топ групп:</b>\n${topGroups}`;
  }

  return `📊 <b>Statistika va boshqaruv paneli</b>\n\n` +
    `👥 <b>Foydalanuvchilar:</b>\n` +
    `  • Jami bazada: <b>${totalUsers} nafar</b> (☀️ ${dayUsersCount} | 🌙 ${eveUsersCount})\n` +
    `  • Bugun faol (${dateStr}): <b>${activeToday} nafar</b>\n` +
    `  • Bugungi / jami amallar: <b>${todayActions}</b> / <b>${botStats.totalActions}</b>\n\n` +
    `🌐 <b>Tillar:</b> 🇺🇿 Lotin: <b>${langCounts.uz}</b> | 🇺🇿 Кирилл: <b>${langCounts.uz_cyrl}</b> | 🇷🇺 Рус: <b>${langCounts.ru}</b>\n` +
    `🔔 <b>Eslatmalar:</b> Kunlik: <b>${morningOnCount}</b> | 10 daq: <b>${beforeOnCount}</b>\n` +
    `⏱ <b>Ish vaqti:</b> ${uptimeStr} | 🎓 Bazadagi guruhlar: <b>${GROUP_NAMES.length}</b>\n\n` +
    `🔥 <b>Eng ko'p ishlatilgan funksiyalar:</b>\n${topCommands}\n\n` +
    `🏫 <b>Faol guruhlar (Top-5):</b>\n${topGroups}`;
}

function buildStatsKeyboard(lang = 'uz') {
  return {
    inline_keyboard: [
      [
        { text: lang === 'ru' ? '🔄 Обновить' : '🔄 Yangilash', callback_data: 'stat:refresh' },
        { text: lang === 'ru' ? '👥 Все студенты' : '👥 Barcha talabalar', callback_data: 'stat:users:0' }
      ],
      [
        { text: lang === 'ru' ? '🏫 По группам' : "🏫 Guruhlar bo'yicha", callback_data: 'stat:groups' },
        { text: `${lang === 'ru' ? '🚫 Заблокированные' : '🚫 Bloklanganlar'} (${blockedUsers.size})`, callback_data: 'stat:banned' }
      ],
      [
        { text: lang === 'ru' ? '📥 Экспорт Excel' : '📥 Excel yuklash', callback_data: 'stat:export' }
      ],
      [
        { text: lang === 'ru' ? '📢 Напомнить без группы' : '📢 Guruh tanlamaganlarga eslatma', callback_data: 'stat:remind_nogroup' }
      ]
    ]
  };
}

function formatGroupStatsText(lang = 'uz') {
  const counts = {};
  for (const pref of userSchedulePrefs.values()) {
    const gName = Number.isInteger(pref.groupIdx) ? GROUP_NAMES[pref.groupIdx] : null;
    if (gName) counts[gName] = (counts[gName] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const lines = sorted.map(([g, c], i) => `${i + 1}. <b>${escapeHtml(formatGroupDisplayName(g))}</b> — ${c}`).join('\n');
  const title = lang === 'ru' ? '🏫 <b>Студенты по группам:</b>' : '🏫 <b>Guruhlar kesimida talabalar:</b>';
  const empty = lang === 'ru' ? 'Пока никто не выбрал группу.' : 'Hali hech kim guruh tanlamagan.';
  return `${title}\n\n${lines || empty}`;
}

function formatTopUsersView(lang = 'uz', page = 0) {
  const PAGE_SIZE = 10;
  const mergedMap = new Map();
  for (const [uid, u] of Object.entries(botStats.users || {})) {
    mergedMap.set(String(uid), u);
  }
  for (const uid of userSchedulePrefs.keys()) {
    const k = String(uid);
    if (!mergedMap.has(k) && Number(k) > 0) {
      mergedMap.set(k, { name: `Talaba ${k.slice(-4)}`, username: '', actions: 0 });
    }
  }
  const allEntries = [...mergedMap.entries()]
    .sort((a, b) => (b[1].actions || 0) - (a[1].actions || 0));
  const totalPages = Math.max(1, Math.ceil(allEntries.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const entries = allEntries.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const lines = entries.map(([uid, u], i) => {
    const num = safePage * PAGE_SIZE + i + 1;
    const uname = u.username ? ` (@${escapeHtml(u.username)})` : '';
    const banTag = blockedUsers.has(String(uid)) ? ' 🚫' : '';
    const pref = userSchedulePrefs.get(String(uid));
    const gRaw = pref && Number.isInteger(pref.groupIdx) ? GROUP_NAMES[pref.groupIdx] : null;
    const gLabel = gRaw
      ? `🎓 ${escapeHtml(formatGroupDisplayName(gRaw))}`
      : (lang === 'ru' ? '<i>группа не выбрана</i>' : '<i>guruh tanlanmagan</i>');
    return `${num}. <b>${escapeHtml(u.name || 'User')}</b>${uname}${banTag} — <b>${u.actions || 0}</b> [<code>${uid}</code>]\n    ${gLabel}`;
  }).join('\n');

  const title = lang === 'ru'
    ? `👥 <b>Все студенты (${allEntries.length})</b> — стр. ${safePage + 1}/${totalPages}:`
    : `👥 <b>Barcha talabalar (${allEntries.length} ta)</b> — ${safePage + 1}/${totalPages}-sahifa:`;
  const empty = lang === 'ru' ? 'Пользователей пока нет.' : 'Foydalanuvchilar hali yo‘q.';
  const hint = lang === 'ru'
    ? '\n\n<i>Нажмите кнопку ниже, чтобы заблокировать/разблокировать, или используйте /ban ID:</i>'
    : '\n\n<i>Chiqarib yuborish uchun pastdagi tugmani bosing yoki /ban ID yozing:</i>';

  const rows = [];
  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '⬅️ Oldingi', callback_data: `stat:users:${safePage - 1}` });
    navRow.push({ text: `${safePage + 1} / ${totalPages}`, callback_data: `stat:users:${safePage}` });
    if (safePage < totalPages - 1) navRow.push({ text: 'Keyingi ➡️', callback_data: `stat:users:${safePage + 1}` });
    rows.push(navRow);
  }
  for (const [uid, u] of entries) {
    if (isAdmin(uid)) continue;
    const isBanned = blockedUsers.has(String(uid));
    const shortName = String(u.name || uid).slice(0, 18);
    rows.push([{
      text: isBanned
        ? `✅ ${shortName} (${lang === 'ru' ? 'Разблокировать' : 'Tiklash'})`
        : `🚫 ${shortName} (${lang === 'ru' ? 'Исключить' : 'Chiqarish'})`,
      callback_data: isBanned ? `stat:unban:${uid}:users` : `stat:ban:${uid}:users`
    }]);
  }
  rows.push([{ text: lang === 'ru' ? '⬅️ Назад к статистике' : '⬅️ Statistikaga qaytish', callback_data: 'stat:refresh' }]);

  return {
    text: `${title}\n\n${lines || empty}${entries.length ? hint : ''}`,
    replyMarkup: { inline_keyboard: rows }
  };
}

function formatBannedUsersView(lang = 'uz') {
  const list = [...blockedUsers];
  const lines = list.map((uid, i) => {
    const u = botStats.users?.[uid];
    const name = u ? `${escapeHtml(u.name || 'User')}${u.username ? ` (@${escapeHtml(u.username)})` : ''}` : 'User';
    return `${i + 1}. <b>${name}</b> — [<code>${uid}</code>]`;
  }).join('\n');
  const title = lang === 'ru' ? `🚫 <b>Заблокированные пользователи (${list.length}):</b>` : `🚫 <b>Chiqarib yuborilganlar (${list.length}):</b>`;
  const empty = lang === 'ru' ? 'Заблокированных пользователей нет.' : 'Chiqarib yuborilgan foydalanuvchilar yo‘q.';

  const rows = list.slice(0, 15).map((uid) => {
    const u = botStats.users?.[uid];
    const shortName = String(u?.name || uid).slice(0, 20);
    return [{
      text: `✅ ${shortName} (${lang === 'ru' ? 'Вернуть' : 'Tiklash'})`,
      callback_data: `stat:unban:${uid}:banned`
    }];
  });
  rows.push([{ text: lang === 'ru' ? '⬅️ Назад к статистике' : '⬅️ Statistikaga qaytish', callback_data: 'stat:refresh' }]);

  return {
    text: `${title}\n\n${lines || empty}`,
    replyMarkup: { inline_keyboard: rows }
  };
}

function buildStatsCsvBuffer() {
  const rows = [['№', 'Telegram ID', 'Ism', 'Username', 'Guruh', 'Til', 'Birinchi kirish', 'Oxirgi faollik', 'Amallar soni']];
  const merged = new Map();
  for (const [uid, u] of Object.entries(botStats.users || {})) merged.set(String(uid), u);
  for (const uid of userSchedulePrefs.keys()) {
    const k = String(uid);
    if (!merged.has(k) && Number(k) > 0) merged.set(k, { name: `Talaba ${k.slice(-4)}`, username: '', actions: 0 });
  }
  const sorted = [...merged.entries()].sort((a, b) => (b[1].actions || 0) - (a[1].actions || 0));
  sorted.forEach(([uid, u], idx) => {
    const pref = userSchedulePrefs.get(String(uid));
    const gRaw = (pref && Number.isInteger(pref.groupIdx) && GROUP_NAMES[pref.groupIdx]) ? GROUP_NAMES[pref.groupIdx] : '';
    const gName = gRaw ? formatGroupDisplayName(gRaw) : 'Tanlanmagan';
    const uLang = getLang(uid);
    rows.push([
      idx + 1,
      uid,
      u.name || '',
      u.username ? `@${u.username}` : '',
      gName,
      uLang,
      u.firstSeen || '',
      u.lastSeen || '',
      u.actions || 0
    ]);
  });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 5 }, { wch: 14 }, { wch: 24 }, { wch: 18 },
    { wch: 28 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 13 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Talabalar');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function handleStatCommand(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const lang = getLang(chatId);

  if (!isAdmin(userId)) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "⛔ Эта команда доступна только администратору."
        : "⛔ Bu buyruq faqat admin uchun.",
      { parse_mode: 'HTML' }
    );
  }

  return bot.sendMessage(chatId, formatStatsDashboard(lang), {
    parse_mode: 'HTML',
    reply_markup: buildStatsKeyboard(lang)
  });
}

bot.onText(/^\/(stat|stats|statistika)(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  handleStatCommand(msg);
});

bot.onText(/^\/(ban|chiqar|kick)(?:@\w+)?(?:\s+(\d+))?$/, async (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  if (!isAdmin(msg.from?.id)) {
    return bot.sendMessage(chatId, lang === 'ru' ? "⛔ Только для администратора." : "⛔ Faqat admin uchun.");
  }

  const targetId = match[2] || (msg.reply_to_message?.from?.id ? String(msg.reply_to_message.from.id) : '');
  if (!targetId) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "ℹ️ Укажите ID пользователя или ответьте (Reply) на его сообщение:\n<code>/ban 123456789</code>"
        : "ℹ️ Foydalanuvchi ID raqamini yozing yoki guruhda xabariga Reply qiling:\n<code>/ban 123456789</code>",
      { parse_mode: 'HTML' }
    );
  }

  if (isAdmin(targetId)) {
    return bot.sendMessage(chatId, lang === 'ru' ? "⚠️ Нельзя заблокировать администратора." : "⚠️ Adminni chiqarib yuborish mumkin emas.");
  }

  banUserById(targetId);
  if (isGroupChat(msg)) {
    await bot.banChatMember(chatId, Number(targetId)).catch(() => {});
  }
  return bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `🚫 Пользователь <code>${targetId}</code> исключён и заблокирован.`
      : `🚫 Foydalanuvchi <code>${targetId}</code> botdan chiqarib yuborildi.`,
    { parse_mode: 'HTML' }
  );
});

bot.onText(/^\/(unban|tiklash)(?:@\w+)?(?:\s+(\d+))?$/, async (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  const chatId = msg.chat.id;
  const lang = getLang(chatId);
  if (!isAdmin(msg.from?.id)) {
    return bot.sendMessage(chatId, lang === 'ru' ? "⛔ Только для администратора." : "⛔ Faqat admin uchun.");
  }

  const targetId = match[2] || (msg.reply_to_message?.from?.id ? String(msg.reply_to_message.from.id) : '');
  if (!targetId) {
    return bot.sendMessage(
      chatId,
      lang === 'ru'
        ? "ℹ️ Укажите ID пользователя:\n<code>/unban 123456789</code>"
        : "ℹ️ Foydalanuvchi ID raqamini yozing:\n<code>/unban 123456789</code>",
      { parse_mode: 'HTML' }
    );
  }

  unbanUserById(targetId);
  if (isGroupChat(msg)) {
    await bot.unbanChatMember(chatId, Number(targetId), { only_if_banned: true }).catch(() => {});
  }
  return bot.sendMessage(
    chatId,
    lang === 'ru'
      ? `✅ Пользователь <code>${targetId}</code> разблокирован.`
      : `✅ Foydalanuvchi <code>${targetId}</code> qayta tiklandi.`,
    { parse_mode: 'HTML' }
  );
});

bot.onText(/^\/clear(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  clearUserHistory(msg);
});

bot.onText(/^\/mode(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendModeSelector(msg.chat.id);
});

bot.onText(/^\/test(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  if ((match[1] || '').trim() && !checkRateLimit(msg.from?.id, msg.chat.id)) return;
  handleTestCommand(msg, match[1]);
});

bot.onText(/^\/eslat(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleReminderCommand(msg, match[1]);
});

bot.onText(/^\/wiki(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  if ((match[1] || '').trim() && !checkRateLimit(msg.from?.id, msg.chat.id)) return;
  handleWikiCommand(msg, match[1]);
});

bot.onText(/^\/qr(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleQrCommand(msg, match[1]);
});

bot.onText(/^\/profile(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleProfileCommand(msg, match[1]);
});

// Eski tugma bosilganda (query is too old) bot qulab tushmasligi uchun xavfsiz wrapper
const _origAnswerCallbackQuery = bot.answerCallbackQuery.bind(bot);
bot.answerCallbackQuery = (...args) => _origAnswerCallbackQuery(...args).catch(() => {});

// Kutilmagan tarmoq/API xatolarida bot to'xtab qolmasligi uchun global himoya
process.on('unhandledRejection', (err) => {
  console.warn('⚠️ UnhandledRejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.warn('⚠️ UncaughtException:', err?.message || err);
});

// Inline tugmalar (Rejim + Tezkor amallar + Ovoz + Fayl eksport)
bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const chatId = query.message.chat.id;
  const userId = query.from?.id;
  const lang = getLang(chatId);

  if (!isAuthorized(userId)) {
    return bot.answerCallbackQuery(query.id, { text: tr(lang, 'no_access'), show_alert: true });
  }

  // Admin jadval yuklashni tasdiqlash (schupd:day|eve|all|cancel)
  if (data.startsWith('schupd:')) {
    if (!isAdmin(userId)) return bot.answerCallbackQuery(query.id);
    const mode = data.split(':')[1];
    const pending = pendingParsedSchedules.get(String(chatId));
    pendingParsedSchedules.delete(String(chatId));

    if (mode === 'cancel' || !pending) {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? 'Отменено' : 'Bekor qilindi' });
      return bot.editMessageText(
        lang === 'ru' ? '❌ Обновление расписания отменено.' : '❌ Jadvalni yangilash bekor qilindi.',
        { chat_id: chatId, message_id: query.message.message_id }
      ).catch(() => {});
    }

    try {
      let merged = {};
      if (mode === 'day') {
        // Avval yangi kunduzgi, keyin eski kechki guruhlar (tartib barqaror qoladi)
        for (const [g, d] of Object.entries(pending.newSchedules)) {
          merged[g] = d;
        }
        for (const [g, d] of Object.entries(SCHEDULES)) {
          if (isEveningGroup(g)) merged[g] = d;
        }
      } else if (mode === 'eve') {
        // Avval eski kunduzgi, keyin yangi kechki guruhlar (tartib barqaror qoladi)
        for (const [g, d] of Object.entries(SCHEDULES)) {
          if (!isEveningGroup(g)) merged[g] = d;
        }
        for (const [g, d] of Object.entries(pending.newSchedules)) {
          merged[makeEveningKey(g)] = d;
        }
      } else {
        merged = pending.newSchedules;
      }

      const stats = reloadSchedulesInMemory(merged);
      const modeLabel = mode === 'day'
        ? (lang === 'ru' ? '☀️ Дневное обучение' : '☀️ Kunduzgi ta’lim')
        : (mode === 'eve' ? (lang === 'ru' ? '🌙 Вечернее обучение' : '🌙 Kechki ta’lim') : (lang === 'ru' ? '📦 Полная замена' : '📦 To‘liq yangilash'));

      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? '✅ Обновлено!' : '✅ Yangilandi!' });
      return bot.editMessageText(
        lang === 'ru'
          ? `✅ <b>Расписание успешно обновлено!</b> (${modeLabel})\n\n` +
            `🎓 Всего групп: <b>${stats.groupsCount}</b>\n` +
            `🚪 Аудиторий: <b>${stats.roomsCount}</b>\n` +
            `👨‍🏫 Преподавателей: <b>${stats.teachersCount}</b>\n\n` +
            `<i>Другое отделение осталось без изменений.</i>`
          : `✅ <b>Dars jadvali muvaffaqiyatli yangilandi!</b> (${modeLabel})\n\n` +
            `🎓 Jami guruhlar: <b>${stats.groupsCount} ta</b>\n` +
            `🚪 Xonalar: <b>${stats.roomsCount} ta</b>\n` +
            `👨‍🏫 O'qituvchilar: <b>${stats.teachersCount} nafar</b>\n\n` +
            `<i>Ikkinchi smena ma’lumotlari saqlab qolindi.</i>`,
        { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML' }
      ).catch(() => {});
    } catch (err) {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        (lang === 'ru' ? '⚠️ Ошибка: ' : '⚠️ Xatolik: ') + escapeHtml(err.message),
        { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML' }
      ).catch(() => {});
    }
  }

  // -1. Til tanlash (lang:uz_ask|back|uz|uz_cyrl|ru[:welcome])
  if (data.startsWith('lang:')) {
    const [, chosenLang, showWelcome] = data.split(':');
    const isWelcome = showWelcome === 'welcome';

    if (chosenLang === 'uz_ask') {
      await bot.answerCallbackQuery(query.id);
      return sendUzbekScriptPicker(chatId, isWelcome, query.message.message_id);
    }

    if (chosenLang === 'back') {
      await bot.answerCallbackQuery(query.id);
      return sendLanguagePicker(chatId, isWelcome, query.message.message_id);
    }

    const saved = setLang(chatId, chosenLang);
    await bot.answerCallbackQuery(query.id, { text: tr(saved, 'lang_saved') });
    await bot.deleteMessage(chatId, query.message.message_id).catch(() => {});

    if (isWelcome) {
      const fakeMsg = { chat: query.message.chat, from: query.from };
      return sendWelcome(fakeMsg);
    }

    const opts = !isGroupChat(query.message)
      ? { parse_mode: 'HTML', reply_markup: MAIN_KEYBOARDS[saved] || MAIN_KEYBOARDS.uz }
      : { parse_mode: 'HTML' };
    return bot.sendMessage(chatId, tr(saved, 'lang_saved'), opts);
  }

  // -0.5. Sozlamalar menyusi (cfg:...)
  if (data.startsWith('cfg:')) {
    const parts = data.split(':');
    const action = parts[1];

    if (action === 'lang') {
      await bot.answerCallbackQuery(query.id);
      return sendLanguagePicker(chatId, false, query.message.message_id);
    }

    if (action === 'type_group') {
      pendingGroupType.add(String(chatId));
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? `✍️ <b>Напишите название вашей группы:</b>\n\n` +
            `📌 <b>Примеры:</b>\n` +
            `• <code>26-04 Axborot xavfsizligi</code>\n` +
            `• <code>26-01 YURISPRUDENSIYA</code>\n` +
            `• <code>26-05 КИБЕРБЕЗОПАСНОСТЬ</code>\n` +
            `• <code>26-03 Suniy intellekt</code>`
          : `✍️ <b>Guruhingiz nomini yozing:</b>\n\n` +
            `📌 <b>Namunalar:</b>\n` +
            `• <code>26-04 Axborot xavfsizligi</code>\n` +
            `• <code>26-01 YURISPRUDENSIYA</code>\n` +
            `• <code>26-03 Sun'iy intellekt</code>\n` +
            `• <code>26-08 TURIZM</code>`,
        { parse_mode: 'HTML' }
      );
    }

    if (action === 'notif') {
      const target = parts[2];
      const existing = userSchedulePrefs.get(String(chatId)) || { notify: true, beforeLesson: false, focusNotify: true };

      if (target === 'morning') {
        existing.notify = existing.notify === false;
      } else if (target === 'before') {
        existing.beforeLesson = existing.beforeLesson !== true;
      } else if (target === 'focus') {
        existing.focusNotify = existing.focusNotify === false;
      } else if (target === 'toggleall') {
        const morningOn = existing.notify !== false;
        const beforeOn = existing.beforeLesson === true;
        const focusOn = existing.focusNotify !== false;
        const shouldEnable = !morningOn && !beforeOn && !focusOn;
        existing.notify = shouldEnable;
        existing.beforeLesson = shouldEnable;
        existing.focusNotify = shouldEnable;
      }

      userSchedulePrefs.set(String(chatId), existing);
      saveSchedulePrefs();
      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "✅ Настройки уведомлений обновлены" : "✅ Bildirishnoma sozlamasi yangilandi"
      });
      return sendSettingsMenu(chatId, userId, query.message.message_id);
    }

    if (action === 'profile_edit') {
      pendingProfileEdit.set(chatId, true);
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "✏️ <b>Редактирование профиля</b>\n\nОтправьте новым сообщением информацию о себе (например: <i>Меня зовут Тимур, студент 2 курса, изучаю экономику</i>):"
          : "✏️ <b>Profilni tahrirlash</b>\n\nO'zingiz haqingizdagi ma'lumotni bitta xabar qilib yozib yuboring (masalan: <i>Ismim Azizbek, 2-kurs talabasiman, IT yo'nalishi</i>):",
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: lang === 'ru' ? '❌ Отмена' : '❌ Bekor qilish', callback_data: 'cfg:profile_cancel' }]]
          }
        }
      );
    }

    if (action === 'profile_cancel') {
      pendingProfileEdit.delete(chatId);
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Отменено" : "Bekor qilindi" });
      await bot.deleteMessage(chatId, query.message.message_id).catch(() => {});
      return sendSettingsMenu(chatId, userId);
    }

    if (action === 'profile_clear') {
      userProfiles.delete(String(userId));
      saveUserProfiles();
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "🗑 Профиль очищен" : "🗑 Profil tozalandi" });
      return sendSettingsMenu(chatId, userId, query.message.message_id);
    }

    if (action === 'sched_cancel') {
      pendingScheduleUpload.delete(chatId);
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Отменено" : "Bekor qilindi" });
      return bot.deleteMessage(chatId, query.message.message_id).catch(() => {});
    }
    return;
  }

  // -0.25. Admin statistika boshqaruvi (stat:...)
  if (data.startsWith('stat:')) {
    if (!isAdmin(userId)) {
      return bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "⛔ Только для администратора" : "⛔ Faqat admin uchun",
        show_alert: true
      });
    }
    const parts = data.split(':');
    const action = parts[1];

    if (action === 'refresh') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "🔄 Обновлено" : "🔄 Yangilandi" });
      return bot.editMessageText(formatStatsDashboard(lang), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildStatsKeyboard(lang)
      }).catch(() => {});
    }

    if (action === 'groups') {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(formatGroupStatsText(lang), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: lang === 'ru' ? '⬅️ Назад к статистике' : '⬅️ Statistikaga qaytish', callback_data: 'stat:refresh' }]]
        }
      }).catch(() => {});
    }

    if (action === 'users') {
      const page = parseInt(parts[2] || '0', 10) || 0;
      await bot.answerCallbackQuery(query.id);
      const view = formatTopUsersView(lang, page);
      return bot.editMessageText(view.text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: view.replyMarkup
      }).catch(() => {});
    }

    if (action === 'banned') {
      await bot.answerCallbackQuery(query.id);
      const view = formatBannedUsersView(lang);
      return bot.editMessageText(view.text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: view.replyMarkup
      }).catch(() => {});
    }

    if (action === 'ban') {
      const parts = data.split(':');
      const targetId = parts[2];
      const returnTo = parts[3] || 'users';
      if (!banUserById(targetId)) {
        return bot.answerCallbackQuery(query.id, {
          text: lang === 'ru' ? "⚠️ Нельзя заблокировать администратора" : "⚠️ Adminni bloklab bo'lmaydi",
          show_alert: true
        });
      }
      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? `🚫 Пользователь ${targetId} исключён` : `🚫 ${targetId} chiqarib yuborildi`
      });
      const view = returnTo === 'banned' ? formatBannedUsersView(lang) : formatTopUsersView(lang);
      return bot.editMessageText(view.text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: view.replyMarkup
      }).catch(() => {});
    }

    if (action === 'unban') {
      const parts = data.split(':');
      const targetId = parts[2];
      const returnTo = parts[3] || 'banned';
      unbanUserById(targetId);
      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? `✅ Пользователь ${targetId} восстановлен` : `✅ ${targetId} qayta tiklandi`
      });
      const view = returnTo === 'users' ? formatTopUsersView(lang) : formatBannedUsersView(lang);
      return bot.editMessageText(view.text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: view.replyMarkup
      }).catch(() => {});
    }

    if (action === 'remind_nogroup') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? '📢 Отправка...' : '📢 Yuborilmoqda...' });
      let sentCount = 0;
      for (const uid of Object.keys(botStats.users || {})) {
        if (Number(uid) < 0 || blockedUsers.has(String(uid))) continue;
        const pref = userSchedulePrefs.get(String(uid));
        if (pref && Number.isInteger(pref.groupIdx)) continue;
        const uLang = getLang(uid);
        const msgTxt = uLang === 'ru'
          ? `🎓 <b>Вы ещё не указали свою учебную группу!</b>\n\nНажмите кнопку ниже, чтобы написать полное название группы (например: <code>26-04 Axborot xavfsizligi</code>) или выбрать её из списка — тогда бот сохранит её как вашу основную.`
          : `🎓 <b>Siz hali o‘qiydigan guruhingizni saqlamagansiz!</b>\n\nQuyidagi tugmani bosib guruhingiz nomini to‘liq yozing (masalan: <code>26-04 Axborot xavfsizligi</code>) yoki ro‘yxatdan tanlang — shunda bot uni sizning asosiy guruhingiz sifatida saqlab qoladi.`;
        const markup = {
          inline_keyboard: [
            [{ text: uLang === 'ru' ? '✍️ Написать свою группу' : '✍️ Guruhimni yozish', callback_data: 'cfg:type_group' }],
            [{ text: uLang === 'ru' ? '📋 Выбрать из списка' : '📋 Ro‘yxatdan tanlash', callback_data: 'sch:shifts' }]
          ]
        };
        await bot.sendMessage(uid, msgTxt, { parse_mode: 'HTML', reply_markup: markup })
          .then(() => { sentCount += 1; })
          .catch(() => {});
      }
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? `✅ Напоминание отправлено <b>${sentCount}</b> студентам без группы.`
          : `✅ Guruh tanlamagan <b>${sentCount} nafar</b> talabaga eslatma yuborildi.`,
        { parse_mode: 'HTML' }
      );
    }

    if (action === 'export') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "📥 Готовлю Excel..." : "📥 Excel tayyorlanmoqda..." });
      const buf = buildStatsCsvBuffer();
      return bot.sendDocument(
        chatId,
        buf,
        { caption: lang === 'ru' ? "📊 Статистика пользователей (Excel)" : "📊 Foydalanuvchilar statistikasi (Excel)" },
        { filename: `bot-stat-${getTashkentTimeInfo().dateStr}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
      ).catch(() => {});
    }

    if (action === 'reset_ask') {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        lang === 'ru'
          ? "⚠️ <b>Вы уверены, что хотите сбросить счётчики статистики?</b>\n\n<i>Язык, профили и выбранные группы студентов сохранятся.</i>"
          : "⚠️ <b>Statistika hisoblagichlarini tozalashni tasdiqlaysizmi?</b>\n\n<i>Talabalarning tili, profili va tanlagan guruhlari o'chmaydi.</i>",
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[
              { text: lang === 'ru' ? '✅ Да, сбросить' : '✅ Ha, tozalash', callback_data: 'stat:reset_confirm' },
              { text: lang === 'ru' ? '❌ Отмена' : '❌ Bekor qilish', callback_data: 'stat:refresh' }
            ]]
          }
        }
      ).catch(() => {});
    }

    if (action === 'reset_confirm') {
      botStats = { totalActions: 0, users: {}, commands: {}, daily: {} };
      saveBotStatsImmediate();
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "🧹 Статистика сброшена" : "🧹 Statistika tozalandi" });
      return bot.editMessageText(formatStatsDashboard(lang), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildStatsKeyboard(lang)
      }).catch(() => {});
    }
    return;
  }

  // 0. Dars jadvali tugmalari (sch:...)
  if (data.startsWith('sch:')) {
    const parts = data.split(':');
    const action = parts[1];

    if (action === 'shifts') {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        lang === 'ru'
          ? "📅 <b>Выберите форму обучения:</b>\n\n<i>💡 Открыв свою группу, нажмите <b>«📌 Сделать моей группой»</b> — тогда бот будет присылать вам ежедневное расписание и напоминания.</i>"
          : "📅 <b>Ta'lim shaklini tanlang:</b>\n\n<i>💡 O‘z guruhingizni ochgach, kunlik jadval va eslatmalar kelishi uchun pastdagi <b>«📌 Mening guruhim sifatida saqlash»</b> tugmasini bosing.</i>",
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: buildShiftKeyboard(lang)
        }
      );
    }

    if (action === 'shift') {
      const shift = parts[2] === 'eve' ? 'eve' : 'day';
      const shiftTitle = shift === 'eve'
        ? (lang === 'ru' ? "🌙 <b>Вечернее обучение</b>\nВыберите направление или группу:" : "🌙 <b>Kechki ta'lim</b>\nYo'nalish yoki guruhni tanlang:")
        : (lang === 'ru' ? "☀️ <b>Дневное обучение</b>\nВыберите направление:" : "☀️ <b>Kunduzgi ta'lim</b>\nYo'nalishingizni tanlang:");
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(shiftTitle, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildCategoryKeyboard(lang, shift)
      });
    }

    if (action === 'cats') {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        lang === 'ru' ? "📅 <b>Выберите направление:</b>" : "📅 <b>Yo'nalishingizni tanlang:</b>",
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: buildCategoryKeyboard(lang, 'day')
        }
      );
    }

    if (action === 'c') {
      const catIdx = parseInt(parts[2], 10);
      const shift = parts[3] === 'eve' ? 'eve' : 'day';
      const cat = SCHEDULE_CATEGORIES[catIdx];
      const catLabel = cat ? (lang === 'ru' ? cat.labelRu : cat.label) : (lang === 'ru' ? 'Группы' : 'Guruhlar');
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        `🎓 <b>${catLabel}</b>\n${lang === 'ru' ? 'Выберите вашу группу:' : 'Guruhingizni tanlang:'}`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: buildGroupsInCategoryKeyboard(catIdx, lang, shift)
        }
      );
    }

    if (action === 'g') {
      const groupIdx = parseInt(parts[2], 10);
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Группа не найдена." : "Guruh topilmadi." });

      const existing = userSchedulePrefs.get(String(chatId)) || {};
      const showHint = existing.groupIdx !== groupIdx;
      await bot.answerCallbackQuery(query.id, { text: formatGroupDisplayName(groupName) });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageText(formatDayScheduleText(groupName, weekday, false, lang, showHint), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildScheduleKeyboard(chatId, groupIdx, weekday)
      });
    }

    if (action === 'setmy') {
      const groupIdx = parseInt(parts[2], 10);
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Группа не найдена." : "Guruh topilmadi." });

      const existing = userSchedulePrefs.get(String(chatId)) || {};
      userSchedulePrefs.set(String(chatId), { ...existing, groupIdx, notify: existing.notify !== false });
      saveSchedulePrefs();

      const displayGroup = formatGroupDisplayName(groupName);
      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? `✅ Основная группа сохранена: ${displayGroup}` : `✅ Asosiy guruh saqlandi: ${displayGroup}`,
        show_alert: false
      });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageReplyMarkup(buildScheduleKeyboard(chatId, groupIdx, weekday), {
        chat_id: chatId,
        message_id: query.message.message_id
      }).catch(() => {});
    }

    if (action === 'd') {
      const groupIdx = parseInt(parts[2], 10);
      const dayName = parts[3] || 'Monday';
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Группа не найдена." : "Guruh topilmadi." });

      const existing = userSchedulePrefs.get(String(chatId)) || {};
      const showHint = existing.groupIdx !== groupIdx;
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(formatDayScheduleText(groupName, dayName, false, lang, showHint), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildScheduleKeyboard(chatId, groupIdx, dayName)
      }).catch(() => {});
    }

    if (action === 'n') {
      const groupIdx = parseInt(parts[2], 10);
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id);

      const existing = userSchedulePrefs.get(String(chatId)) || { groupIdx, notify: true };
      const targetGroupIdx = existing.groupIdx !== undefined ? existing.groupIdx : groupIdx;
      const nextNotify = existing.notify === false;
      userSchedulePrefs.set(String(chatId), { ...existing, groupIdx: targetGroupIdx, notify: nextNotify });
      saveSchedulePrefs();

      const timeLbl = isEveningGroup(GROUP_NAMES[targetGroupIdx]) ? '15:00' : '07:30';
      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru'
          ? (nextNotify ? `🔔 Ежедневное расписание (${timeLbl}) включено!` : `🔕 Ежедневное расписание (${timeLbl}) выключено.`)
          : (nextNotify ? `🔔 ${timeLbl} eslatma yoqildi!` : `🔕 ${timeLbl} eslatma o'chirildi.`)
      });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageReplyMarkup(buildScheduleKeyboard(chatId, groupIdx, weekday), {
        chat_id: chatId,
        message_id: query.message.message_id
      }).catch(() => {});
    }

    if (action === 'b') {
      const groupIdx = parseInt(parts[2], 10);
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id);

      const existing = userSchedulePrefs.get(String(chatId)) || { groupIdx, notify: true, beforeLesson: false };
      const targetGroupIdx = existing.groupIdx !== undefined ? existing.groupIdx : groupIdx;
      const nextBefore = existing.beforeLesson !== true;
      userSchedulePrefs.set(String(chatId), { ...existing, groupIdx: targetGroupIdx, beforeLesson: nextBefore });
      saveSchedulePrefs();

      await bot.answerCallbackQuery(query.id, {
        text: lang === 'ru'
          ? (nextBefore ? "⏰ Напоминание за 10 мин до пары включено!" : "⏱ Напоминание за 10 мин выключено.")
          : (nextBefore ? "⏰ Darsdan 10 daqiqa oldin eslatma yoqildi!" : "⏱ 10 daqiqa oldingi eslatma o'chirildi.")
      });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageReplyMarkup(buildScheduleKeyboard(chatId, groupIdx, weekday), {
        chat_id: chatId,
        message_id: query.message.message_id
      }).catch(() => {});
    }
    return;
  }

  // 0.05. O'qituvchi jadvali tugmalari (ustoz:pick:idx | ustoz:d:idx:day)
  if (data.startsWith('ustoz:')) {
    const parts = data.split(':');
    const action = parts[1];
    const teacherIdx = parseInt(parts[2], 10);
    if (!TEACHERS_LIST[teacherIdx]) {
      return bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Преподаватель не найден." : "O'qituvchi topilmadi." });
    }

    if (action === 'pick') {
      const { weekday } = getTashkentTimeInfo();
      const initialDay = WEEKDAYS.includes(weekday) ? weekday : 'ALL';
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(formatTeacherScheduleText(teacherIdx, initialDay, lang), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildTeacherKeyboard(teacherIdx, initialDay, lang)
      }).catch(() => {});
    }

    if (action === 'd') {
      const dayName = parts[3] || 'ALL';
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(formatTeacherScheduleText(teacherIdx, dayName, lang), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildTeacherKeyboard(teacherIdx, dayName, lang)
      }).catch(() => {});
    }
    return;
  }

  // 0.1. Bo'sh / band xonalar tugmalari (rm:day:slotIdx:floor:viewMode:shift)
  if (data.startsWith('rm:')) {
    const [, dayName, slotIdxStr, floorStr, viewMode = 'free', shift = 'day'] = data.split(':');
    const slotIdx = parseInt(slotIdxStr, 10) || 0;
    const floorFilter = parseInt(floorStr, 10) || null;
    await bot.answerCallbackQuery(query.id);
    return bot.editMessageText(formatRoomsText(dayName, slotIdx, floorFilter, viewMode, lang, shift), {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: 'HTML',
      reply_markup: buildRoomKeyboard(dayName, slotIdx, floorFilter, viewMode, lang, shift)
    }).catch(() => {});
  }

  // 0.2. Xona bloklari tugmalari (rmblk:special|admin|service|med)
  if (data.startsWith('rmblk:')) {
    const blockKey = data.split(':')[1];
    const { weekday, hhmm } = getTashkentTimeInfo();
    const activeDay = WEEKDAYS.includes(weekday) ? weekday : 'Monday';
    const shift = hhmm >= '17:00' ? 'eve' : 'day';
    const slots = getSlotsForShift(shift);
    const { slot } = getActiveOrNextSlot(hhmm, shift);
    const slotIdx = Math.max(0, slots.indexOf(slot));
    await bot.answerCallbackQuery(query.id);
    return bot.editMessageText(formatRoomBlockText(blockKey, lang), {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{
          text: lang === 'ru' ? '⬅️ Назад к аудиториям' : '⬅️ Xonalarga qaytish',
          callback_data: `rm:${activeDay}:${slotIdx}:0:free:${shift}`
        }]]
      }
    }).catch(() => {});
  }

  // 1. Rejimni o'zgartirish
  if (data.startsWith('set_mode:')) {
    const newMode = data.split(':')[1];
    const modes = getModes(chatId);
    if (modes[newMode]) {
      chatModes.set(chatId, newMode);
      await bot.answerCallbackQuery(query.id, { text: `${lang === 'ru' ? 'Режим' : 'Rejim'}: ${modes[newMode].label}` });

      const keyboard = Object.entries(modes).map(([key, info]) => ([{
        text: (key === newMode ? "✅ " : "") + info.label,
        callback_data: `set_mode:${key}`
      }]));

      await bot.editMessageText(`${tr(lang, 'mode_updated')} ${modes[newMode].label}`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard }
      });
    }
    return;
  }

  // 2. Ovozda eshitish (TTS)
  if (data === 'quick:tts') {
    const rawContent = sentRawMessages.get(query.message.message_id) || query.message.text || '';
    if (!rawContent) {
      return bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "Текст для озвучивания не найден." : "O'qish uchun matn topilmadi.",
        show_alert: true
      });
    }

    await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Готовлю аудио..." : "Ovoz tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'record_voice');

    try {
      const { buffer, modelName } = await synthesizeSpeech(rawContent);
      console.log(`[${chatId}] Ovozli javob yaratildi (${modelName})`);
      await bot.sendAudio(
        chatId,
        buffer,
        { caption: lang === 'ru' ? "🔊 Голосовой ответ" : "🔊 Ovozli javob", title: "Gemini Voice" },
        { filename: 'gemini-ovoz.wav', contentType: 'audio/wav' }
      );
    } catch (err) {
      console.error("TTS xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка озвучивания: " : "⚠️ Ovoz yaratishda xatolik: ") + err.message);
    }
    return;
  }

  // 3. Fayl qilib yuklash (Word .doc yoki Matn .txt)
  if (data === 'quick:export_doc' || data === 'quick:export_txt') {
    const rawContent = sentRawMessages.get(query.message.message_id) || query.message.text || '';

    if (!rawContent) {
      return bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "Текст для экспорта не найден." : "Eksport qilish uchun matn topilmadi.",
        show_alert: true
      });
    }

    await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Создаю файл..." : "Fayl tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'upload_document');

    try {
      if (data === 'quick:export_doc') {
        const docHtml = buildWordHtmlDocument(rawContent);
        const buf = Buffer.from(docHtml, 'utf8');
        await bot.sendDocument(
          chatId,
          buf,
          { caption: lang === 'ru' ? "📥 Готовый документ Word (.doc)" : "📥 Tayyor Word (.doc) hujjat" },
          { filename: 'gemini-javob.doc', contentType: 'application/msword' }
        );
      } else {
        const plain = cleanLatexToUnicode(rawContent).replace(/\*\*/g, '');
        const buf = Buffer.from(plain, 'utf8');
        await bot.sendDocument(
          chatId,
          buf,
          { caption: lang === 'ru' ? "📄 Готовый текстовый файл (.txt)" : "📄 Tayyor matn (.txt) fayl" },
          { filename: 'gemini-javob.txt', contentType: 'text/plain' }
        );
      }
    } catch (err) {
      console.error("Eksport xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка создания файла: " : "⚠️ Fayl yaratishda xatolik: ") + err.message);
    }
    return;
  }

  // 4. Fayl/Rasm ostidagi o'quv tezkor amallari (Konspekt / Flashcard / Test)
  if (data.startsWith('study:')) {
    const parts = data.split(':');
    const action = parts[1];
    const sourceText = sentRawMessages.get(query.message.message_id) || query.message.text || '';
    const history = getHistory(chatId);
    const contextSnippet = sourceText.slice(0, 8000);

    if (!contextSnippet && history.length === 0) {
      return bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "Текст анализа не найден. Отправьте файл заново." : "Tahlil matni topilmadi. Faylni qayta yuboring.",
        show_alert: true
      });
    }

    if (action === 'summary') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "📌 Готовлю краткий конспект..." : "📌 Qisqa konspekt tayyorlanmoqda..." });
      bot.sendChatAction(chatId, 'typing');
      const prompt = lang === 'ru'
        ? `На основе материала выше составь краткий, структурированный КОНСПЕКТ для подготовки к экзамену (ключевые понятия, формулы и выводы) на русском языке.\n\nМатериал:\n${contextSnippet}`
        : `Yuqoridagi material asosida imtihon va tez takrorlash uchun eng muhim nuqtalardan iborat qisqa, tartibli KONSPEKT yozib ber (asosiy tushunchalar, formulalar va xulosalar bilan).\n\nMaterial:\n${contextSnippet}`;
      try {
        const contents = [...history, { role: 'user', parts: [{ text: prompt }] }];
        const { reply } = await askGemini(contents, getSystemPrompt(chatId, userId));
        pushHistory(chatId, 'user', lang === 'ru' ? 'Сделай краткий конспект по этому материалу.' : 'Ushbu materialdan qisqa konspekt tuzib ber.');
        pushHistory(chatId, 'model', reply);
        await sendFormattedMessage(chatId, reply);
      } catch (err) {
        console.error("Konspekt xatosi:", err.message);
        bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка создания конспекта: " : "⚠️ Konspekt tayyorlashda xatolik: ") + err.message);
      }
      return;
    }

    if (action === 'cards') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "🃏 Создаю карточки..." : "🃏 Flashcardlar tuzilmoqda..." });
      const prompt = lang === 'ru'
        ? `На основе следующего материала составь 5 самых важных карточек (вопрос-ответ) для подготовки к экзамену на русском языке. ` +
          `Верни ТОЛЬКО чистый JSON-массив: [{"q": "Вопрос", "a": "Короткий точный ответ"}]. Не используй LaTeX.\n\nМатериал:\n${contextSnippet}`
        : `Quyidagi material asosida imtihonga tayyorlanish uchun 5 ta eng muhim savol-javob (flashcard) tuzib ber. ` +
          `Faqat toza JSON massiv qaytar: [{"q": "Savol", "a": "Qisqa aniq javob"}]. LaTeX ishlatma (oddiy Unicode ishlat).\n\nMaterial:\n${contextSnippet}`;
      await sendFlashcards(chatId, lang === 'ru' ? 'Отправленный материал' : 'Yuborilgan material', prompt);
      return;
    }

    if (action === 'quiz') {
      await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "📝 Создаю тест..." : "📝 Test savollari tuzilmoqda..." });
      const prompt = lang === 'ru'
        ? `На основе следующего материала составь 3 качественных тестовых вопроса на русском языке. ` +
          `Верни ТОЛЬКО чистый JSON-массив (без лишнего текста). ` +
          `Формат: [{"question": "...", "options": ["...", "...", "...", "..."], "correct_option_id": 0, "explanation": "..."}]. ` +
          `Правила: question до 200 символов, ровно 4 варианта в options (каждый до 85 символов), correct_option_id от 0 до 3, explanation до 160 символов (без LaTeX).\n\nМатериал:\n${contextSnippet}`
        : `Quyidagi material asosida 3 ta sifatli test savoli tuzib ber. ` +
          `Faqat va faqat toza JSON massiv qaytar (boshqa matn yozma). ` +
          `Format: [{"question": "...", "options": ["...", "...", "...", "..."], "correct_option_id": 0, "explanation": "..."}]. ` +
          `Qoidalar: question 200 belgidan oshmasin, options ro'yxatida aniq 4 ta variant bo'lsin (har biri 85 belgidan oshmasin), ` +
          `correct_option_id 0 dan 3 gacha butun son bo'lsin, explanation 160 belgidan oshmasin (LaTeX ishlatma).\n\nMaterial:\n${contextSnippet}`;
      await sendQuizPolls(chatId, lang === 'ru' ? 'Отправленный материал' : 'Yuborilgan material', prompt, query.message.chat.type === 'private');
      return;
    }
    return;
  }

  // 5. Javob ostidagi AI tezkor amallar (Qisqartir / Batafsil / Tarjima)
  if (data.startsWith('quick:')) {
    const parts = data.split(':');
    const action = parts[1];
    const quickMap = QUICK_PROMPTS_BY_LANG[lang] || QUICK_PROMPTS_BY_LANG.uz;
    const promptText = quickMap[action];
    if (!promptText) return bot.answerCallbackQuery(query.id);

    const history = getHistory(chatId);
    if (history.length === 0) {
      return bot.answerCallbackQuery(query.id, {
        text: lang === 'ru' ? "Сначала задайте вопрос или история диалога была очищена." : "Avval savol bering yoki suhbat tarixi tozalangan.",
        show_alert: true
      });
    }

    await bot.answerCallbackQuery(query.id, { text: lang === 'ru' ? "Готовлю ответ..." : "Tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'typing');

    const overrideMode = (action === 'en' || action === 'ru' || action === 'uz') ? 'translator' : null;
    const systemPrompt = getSystemPrompt(chatId, userId, overrideMode);

    try {
      const contents = [...history, { role: 'user', parts: [{ text: promptText }] }];
      const { reply, modelName } = await askGemini(contents, systemPrompt);
      console.log(`[${chatId}] Tezkor amal (${action}, ${modelName})`);

      pushHistory(chatId, 'user', promptText);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply);
    } catch (err) {
      console.error("Tezkor amal xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Произошла ошибка: " : "⚠️ Xatolik yuz berdi: ") + err.message);
    }
  }
});

// Guruhda botga murojaat qilinganini tekshirish
function shouldRespondInGroup(msg) {
  if (!isGroupChat(msg)) return true;

  const isReplyToBot = Boolean(botInfo.id && msg.reply_to_message?.from?.id === botInfo.id);
  const textToCheck = msg.text || msg.caption || '';
  const mentionRegex = botInfo.username ? new RegExp(`@${botInfo.username}\\b`, 'i') : null;
  const isMentioned = Boolean(mentionRegex && mentionRegex.test(textToCheck));

  return isReplyToBot || isMentioned;
}

function stripBotMention(text) {
  if (!text || !botInfo.username) return text;
  return text.replace(new RegExp(`@${botInfo.username}\\b`, 'gi'), '').trim();
}

// Asosiy xabarlar (Matn, Rasm, Ovoz, Audio, Hujjat)
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;

  // Komandalarni statistikaga yozib, keyin onText ga o'tkazamiz
  if (msg.text && msg.text.startsWith('/')) {
    const cmdName = msg.text.trim().split(/[\s@]/)[0].toLowerCase();
    trackStat(msg, cmdName);
    return;
  }

  // Shaxsiy chatdagi pastki tugmalar (O'zbek Lotin, O'zbek Kirill, Ruscha)
  if (!isGroupChat(msg) && msg.text) {
    if (msg.text === '📅 Dars jadvali' || msg.text === '📅 Дарс жадвали' || msg.text === '📅 Расписание') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/jadval');
      return handleScheduleCommand(msg, '');
    }
    if (msg.text === '⚡ Hozirgi dars' || msg.text === '⚡ Ҳозирги дарс' || msg.text === '⚡ Текущая пара') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/hozir');
      if (IS_SESSION_MODE) {
        return handleScheduleCommand(msg, '');
      }
      const pref = userSchedulePrefs.get(String(chatId));
      const groupName = pref && pref.groupIdx !== undefined ? GROUP_NAMES[pref.groupIdx] : null;
      const lang = getLang(chatId);
      if (!groupName || !SCHEDULES[groupName]) {
        return handleScheduleCommand(msg, '');
      }
      const displayGroup = formatGroupDisplayName(groupName);
      const { weekday, hhmm } = getTashkentTimeInfo();
      const dayLessons = (SCHEDULES[groupName][weekday] || []).slice().sort((a, b) => (a.time || '').localeCompare(b.time || ''));
      if (!WEEKDAYS.includes(weekday) || dayLessons.length === 0) {
        const emptyTxt = lang === 'ru'
          ? `🎓 <b>${escapeHtml(displayGroup)}</b>\n\n🎉 Сегодня занятий нет!`
          : `🎓 <b>${escapeHtml(displayGroup)}</b>\n\n🎉 Bugun darslar yo‘q!`;
        return bot.sendMessage(chatId, emptyTxt, { parse_mode: 'HTML' });
      }
      let current = null;
      let next = null;
      for (const l of dayLessons) {
        const parts = (l.time || '').split('-');
        if (parts.length === 2) {
          if (hhmm >= parts[0] && hhmm <= parts[1]) current = l;
          else if (!next && hhmm < parts[0]) next = l;
        }
      }
      let out = `🎓 <b>${escapeHtml(displayGroup)}</b> • 🗓 <b>${DAY_LABELS[lang]?.[weekday] || weekday}</b> (🕒 ${hhmm})\n\n`;
      if (current) {
        out += lang === 'ru'
          ? `🟢 <b>Сейчас идёт:</b>\n⏰ ${current.time} — <b>${escapeHtml(current.subject)}</b>\n🚪 Аудитория: <b>${escapeHtml(current.room || '-')}</b>\n\n`
          : `🟢 <b>Hozirgi dars:</b>\n⏰ ${current.time} — <b>${escapeHtml(current.subject)}</b>\n🚪 Xona: <b>${escapeHtml(current.room || '-')}</b>\n\n`;
      } else {
        out += lang === 'ru' ? `⏸ <b>Сейчас пары нет.</b>\n\n` : `⏸ <b>Hozir dars yo‘q.</b>\n\n`;
      }
      if (next) {
        out += lang === 'ru'
          ? `⏭ <b>Следующая пара:</b>\n⏰ ${next.time} — <b>${escapeHtml(next.subject)}</b>\n🚪 Аудитория: <b>${escapeHtml(next.room || '-')}</b>`
          : `⏭ <b>Keyingi dars:</b>\n⏰ ${next.time} — <b>${escapeHtml(next.subject)}</b>\n🚪 Xona: <b>${escapeHtml(next.room || '-')}</b>`;
      } else if (!current) {
        out += lang === 'ru' ? `✅ На сегодня все пары закончились.` : `✅ Bugungi barcha darslar tugagan.`;
      }
      return bot.sendMessage(chatId, out.trim(), { parse_mode: 'HTML' });
    }
    if (msg.text === '🚪 Xonalar' || msg.text === '🚪 Хоналар' || msg.text === '🚪 Кабинеты' || msg.text === "🚪 Bo'sh xona" || msg.text === '🚪 Бўш хона' || msg.text === '🚪 Свободные ауд.') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/xona');
      return handleRoomCommand(msg, '');
    }
    if (msg.text === '👨‍🏫 Ustoz' || msg.text === '👨‍🏫 Устоз' || msg.text === '👨‍🏫 Преподаватель') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/ustoz');
      return handleTeacherCommand(msg, '');
    }
    if (msg.text === '🍅 Fokus' || msg.text === '🍅 Фокус') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/fokus');
      return handleFocusCommand(msg, '');
    }
    if (msg.text === '📊 GPA') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/gpa');
      return handleGpaCommand(msg, '');
    }
    if (msg.text === '🎭 Rejim tanlash' || msg.text === '🎭 Режим танлаш' || msg.text === '🎭 Режим ИИ') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/mode');
      return sendModeSelector(chatId);
    }
    if (msg.text === '🧹 Yangi suhbat' || msg.text === '🧹 Янги суҳбат' || msg.text === '🧹 Новый чат') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/clear');
      return clearUserHistory(msg);
    }
    if (msg.text === '📝 Test (Viktorina)' || msg.text === '📝 Тест (Викторина)') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/test');
      return handleTestCommand(msg, '');
    }
    if (msg.text === '⚙️ Sozlamalar' || msg.text === '⚙️ Созламалар' || msg.text === '⚙️ Настройки') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/settings');
      return sendSettingsMenu(chatId, userId);
    }
    if (msg.text === '👤 Profil' || msg.text === '👤 Профиль') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/profile');
      return handleProfileCommand(msg, '');
    }
    if (msg.text === '🌐 Til / Язык') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/lang');
      return sendLanguagePicker(chatId, false);
    }
    if (msg.text === 'ℹ️ Yordam' || msg.text === 'ℹ️ Ёрдам' || msg.text === 'ℹ️ Помощь') {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      trackStat(msg, '/help');
      return sendWelcome(msg);
    }

    // Guruh raqamini qo'lda yozish orqali saqlash (kichik xatolarni ham tushunadi)
    if (pendingGroupType.has(String(chatId))) {
      pendingGroupType.delete(String(chatId));
      if (!checkAuthOrReject(msg)) return;
      const curLang = getLang(chatId);
      const matches = findClosestGroups(msg.text, 6);
      if (matches.length === 0) {
        pendingGroupType.add(String(chatId));
        return bot.sendMessage(
          chatId,
          curLang === 'ru'
            ? `⚠️ Группа «${escapeHtml(msg.text.trim())}» не найдена. Попробуйте ещё раз (напр.: <code>26-04 Axborot xavfsizligi</code>):`
            : `⚠️ «${escapeHtml(msg.text.trim())}» bo‘yicha guruh topilmadi. Qayta urinib ko‘ring (masalan: <code>26-04 Axborot xavfsizligi</code>):`,
          { parse_mode: 'HTML' }
        );
      }
      const rows = matches.map((m) => ([{
        text: `📌 ${m.isEve ? '🌙' : '☀️'} ${m.disp}`,
        callback_data: `sch:setmy:${m.idx}`
      }]));
      return bot.sendMessage(
        chatId,
        curLang === 'ru'
          ? '👇 Нажмите на вашу группу, чтобы сохранить её как основную:'
          : '👇 Asosiy guruh sifatida saqlash uchun o‘z guruhingizni bosing:',
        { reply_markup: { inline_keyboard: rows } }
      );
    }

    // Sozlamalar orqali profilni interaktiv tahrirlash
    if (pendingProfileEdit.get(chatId)) {
      pendingProfileEdit.delete(chatId);
      if (!checkAuthOrReject(msg)) return;
      userProfiles.set(String(userId), msg.text.trim());
      saveUserProfiles();
      const curLang = getLang(chatId);
      await bot.sendMessage(
        chatId,
        curLang === 'ru' ? "✅ Личный профиль обновлён!" : "✅ Shaxsiy profilingiz yangilandi!"
      );
      return sendSettingsMenu(chatId, userId);
    }
  }

  // Guruhda faqat @bot yoki Reply bo'lganda javob beradi
  if (!shouldRespondInGroup(msg)) return;
  if (!checkAuthOrReject(msg)) return;
  if (!checkRateLimit(userId, chatId)) return;

  const lang = getLang(chatId);
  const replyToId = isGroupChat(msg) ? msg.message_id : null;
  const systemPrompt = getSystemPrompt(chatId, userId);

  // 1. RASM (Photo)
  if (msg.photo && msg.photo.length > 0) {
    trackStat(msg, 'ai:photo');
    bot.sendChatAction(chatId, 'typing');
    const bestPhoto = msg.photo[msg.photo.length - 1];
    const cleanCaption = stripBotMention(msg.caption || '');
    const caption = cleanCaption || (lang === 'ru'
      ? "Внимательно проанализируй это изображение и подробно объясни, что на нём (если есть задача или текст — реши/прочитай)."
      : "Ushbu rasmni diqqat bilan tahlil qilib, nima borligini batafsil tushuntirib ber (agar masala yoki matn bo'lsa, yechib/o'qib ber).");

    try {
      const buffer = await downloadTelegramFile(bestPhoto.file_id);
      const history = getHistory(chatId);
      const contents = [
        ...history,
        {
          role: 'user',
          parts: [
            { text: caption },
            { inlineData: { mimeType: 'image/jpeg', data: buffer.toString('base64') } }
          ]
        }
      ];

      const { reply, modelName } = await askGemini(contents, systemPrompt);
      console.log(`[${chatId}] Rasm tahlil qilindi (${modelName})`);

      pushHistory(chatId, 'user', `[Image] ${caption}`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId, getStudyActionMarkup(lang));
    } catch (err) {
      console.error("Rasm xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка анализа фото: " : "⚠️ Rasmni tahlil qilishda xatolik: ") + err.message);
    }
    return;
  }

  // 2. OVOZLI XABAR YOKI AUDIO
  if (msg.voice || msg.audio) {
    trackStat(msg, 'ai:voice');
    bot.sendChatAction(chatId, 'typing');
    const media = msg.voice || msg.audio;
    if (media.file_size && media.file_size > MAX_FILE_BYTES) {
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "⚠️ Аудиофайл слишком большой (не более 15 МБ)."
          : "⚠️ Audio fayl juda katta (15 MB dan oshmasligi kerak)."
      );
    }

    const mimeType = media.mime_type || (msg.voice ? 'audio/ogg' : 'audio/mpeg');
    const cleanCaption = stripBotMention(msg.caption || '');
    const promptText = cleanCaption || (lang === 'ru'
      ? "Внимательно прослушай это голосовое сообщение и дай полный ответ на вопрос или задание."
      : "Ushbu ovozli xabarni diqqat bilan tingla, unda aytilgan savol yoki topshiriqqa to'liq javob ber.");

    try {
      const buffer = await downloadTelegramFile(media.file_id);
      const history = getHistory(chatId);
      const contents = [
        ...history,
        {
          role: 'user',
          parts: [
            { text: promptText },
            { inlineData: { mimeType, data: buffer.toString('base64') } }
          ]
        }
      ];

      const { reply, modelName } = await askGemini(contents, systemPrompt);
      console.log(`[${chatId}] Ovozli xabar eshitildi (${modelName})`);

      pushHistory(chatId, 'user', `[Voice message]`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId);
    } catch (err) {
      console.error("Audio xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка распознавания аудио: " : "⚠️ Ovozli xabarni tushunishda xatolik: ") + err.message);
    }
    return;
  }

  // 3. HUJJATLAR (Admin jadval yangilashi + PDF, TXT, kod fayllari)
  if (msg.document) {
    trackStat(msg, 'ai:document');
    bot.sendChatAction(chatId, 'typing');
    const doc = msg.document;
    const fileName = doc.file_name || 'fayl';
    const lowerName = fileName.toLowerCase();
    const mimeType = doc.mime_type || '';

    // Admin tomonidan jadval fayli (.xlsx / .xls / schedules.json) yuborilganda
    const isScheduleCaption = /\b(jadval|schedule|raspisanie|расписание|yangila)\b/i.test(msg.caption || '');
    const isScheduleFile = lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls') || lowerName === 'schedules.json';
    if ((pendingScheduleUpload.get(chatId) || (isScheduleCaption && isScheduleFile)) && isAdmin(userId)) {
      pendingScheduleUpload.delete(chatId);
      if (!isScheduleFile && !lowerName.endsWith('.json')) {
        return bot.sendMessage(
          chatId,
          lang === 'ru'
            ? "⚠️ Отправьте файл формата <b>.xlsx</b> или <b>.json</b>."
            : "⚠️ Faqat <b>.xlsx</b> yoki <b>.json</b> formatidagi jadval faylini yuboring.",
          { parse_mode: 'HTML' }
        );
      }
      try {
        const buffer = await downloadTelegramFile(doc.file_id);
        const newSchedules = lowerName.endsWith('.json')
          ? JSON.parse(buffer.toString('utf8'))
          : parseMatrixExcelBufferToSchedules(buffer);
        const lessonCount = validateSchedulesObject(newSchedules);
        const groupCount = Object.keys(newSchedules).length;
        const detected = detectShiftOfSchedules(newSchedules);
        const detectedLabel = detected === 'eve'
          ? (lang === 'ru' ? '🌙 Вечернее (18:00+)' : '🌙 Kechki (18:00+)')
          : (detected === 'day'
              ? (lang === 'ru' ? '☀️ Дневное (10:00–16:20)' : '☀️ Kunduzgi (10:00–16:20)')
              : (lang === 'ru' ? '📦 Смешанное (оба)' : '📦 Aralash (ikkalasi)'));
        pendingParsedSchedules.set(String(chatId), { newSchedules, fileName });
        return bot.sendMessage(
          chatId,
          lang === 'ru'
            ? `📄 <b>Файл проверен:</b> <code>${escapeHtml(fileName)}</code>\n` +
              `🎓 Найдено групп: <b>${groupCount}</b> (пар: <b>${lessonCount}</b>)\n` +
              `🔍 Автоопределение: <b>${detectedLabel}</b>\n\n` +
              `❓ <b>Для какого отделения этот файл?</b>\n` +
              `<i>Чтобы не затереть другое расписание, выберите нужный вариант:</i>`
            : `📄 <b>Fayl tekshirildi:</b> <code>${escapeHtml(fileName)}</code>\n` +
              `🎓 Topilgan guruhlar: <b>${groupCount} ta</b> (darslar: <b>${lessonCount} ta</b>)\n` +
              `🔍 Avto-aniqlash: <b>${detectedLabel}</b>\n\n` +
              `❓ <b>Bu jadval qaysi ta’lim shakli uchun?</b>\n` +
              `<i>Boshqa smena ma’lumotlari o‘chib ketmasligi uchun tanlang:</i>`,
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: lang === 'ru' ? '☀️ Только Дневное' : '☀️ Faqat Kunduzgi', callback_data: 'schupd:day' },
                  { text: lang === 'ru' ? '🌙 Только Вечернее' : '🌙 Faqat Kechki', callback_data: 'schupd:eve' }
                ],
                [
                  { text: lang === 'ru' ? '📦 Полная замена (Оба)' : '📦 To‘liq almashtirish (Ikkalasi)', callback_data: 'schupd:all' }
                ],
                [
                  { text: lang === 'ru' ? '❌ Отмена' : '❌ Bekor qilish', callback_data: 'schupd:cancel' }
                ]
              ]
            }
          }
        );
      } catch (err) {
        console.error("Jadval yangilash xatosi:", err.message);
        return bot.sendMessage(
          chatId,
          (lang === 'ru' ? "⚠️ Ошибка при обновлении расписания: " : "⚠️ Jadvalni yangilashda xatolik: ") + escapeHtml(err.message),
          { parse_mode: 'HTML' }
        );
      }
    }

    if (doc.file_size && doc.file_size > MAX_FILE_BYTES) {
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "⚠️ Размер документа не должен превышать 15 МБ."
          : "⚠️ Hujjat hajmi 15 MB dan kichik bo'lishi kerak."
      );
    }

    const isPdf = mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
    const isTextLike =
      mimeType.startsWith('text/') ||
      /\.(txt|md|csv|json|js|ts|py|html|css|xml|log|sql|java|cpp|c|php)$/i.test(fileName);

    if (!isPdf && !isTextLike) {
      return bot.sendMessage(
        chatId,
        lang === 'ru'
          ? "⚠️ Пока я умею читать только <b>PDF</b> и текстовые/кодовые файлы (<code>.txt</code>, <code>.csv</code>, <code>.json</code>, <code>.py</code>, <code>.js</code> и др.).\nЕсли у вас Word (.docx), сохраните его как PDF и отправьте."
          : "⚠️ Hozircha faqat <b>PDF</b> va matn/kod fayllarini (<code>.txt</code>, <code>.csv</code>, <code>.json</code>, <code>.py</code>, <code>.js</code> va h.k.) o'qiy olaman.\n" +
            "Agar faylingiz Word (.docx) bo'lsa, uni PDF qilib saqlab yuboring.",
        { parse_mode: 'HTML' }
      );
    }

    const cleanCaption = stripBotMention(msg.caption || '');
    const promptText = cleanCaption || (lang === 'ru'
      ? `Прочитай этот файл "${fileName}" и сделай краткий, понятный разбор его содержания.`
      : `Ushbu "${fileName}" faylini o'qib, mazmunini qisqacha va tushunarli tahlil qilib ber.`);

    try {
      const buffer = await downloadTelegramFile(doc.file_id);
      const history = getHistory(chatId);
      const userParts = isPdf
        ? [
            { text: promptText },
            { inlineData: { mimeType: 'application/pdf', data: buffer.toString('base64') } }
          ]
        : [
            { text: `${promptText}\n\n--- File (${fileName}) content ---\n${buffer.toString('utf8').slice(0, 60000)}` }
          ];

      const contents = [...history, { role: 'user', parts: userParts }];
      const { reply, modelName } = await askGemini(contents, systemPrompt);
      console.log(`[${chatId}] Hujjat tahlil qilindi: ${fileName} (${modelName})`);

      pushHistory(chatId, 'user', `[Document "${fileName}"] ${promptText}`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId, getStudyActionMarkup(lang));
    } catch (err) {
      console.error("Hujjat xatosi:", err.message);
      bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Ошибка чтения документа: " : "⚠️ Hujjatni o'qishda xatolik: ") + err.message);
    }
    return;
  }

  // 4. ODDIY MATNLI XABAR
  if (!msg.text) return;

  const userText = stripBotMention(msg.text);
  if (!userText) return;

  trackStat(msg, 'ai:chat');
  bot.sendChatAction(chatId, 'typing');
  const history = [...getHistory(chatId), { role: 'user', parts: [{ text: userText }] }];

  try {
    const { reply, modelName } = await askGemini(history, systemPrompt);
    console.log(`[${chatId}] Javob berildi (${modelName}, rejim: ${getMode(chatId)}, til: ${lang})`);

    pushHistory(chatId, 'user', userText);
    pushHistory(chatId, 'model', reply);
    await sendFormattedMessage(chatId, reply, replyToId);
  } catch (error) {
    console.error("Xatolik:", error.message);
    bot.sendMessage(chatId, (lang === 'ru' ? "⚠️ Произошла ошибка: " : "⚠️ Xatolik yuz berdi: ") + error.message);
  }
});
