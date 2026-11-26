require('dotenv').config();
const http = require('http');
const TelegramBot = require('node-telegram-bot-api');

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

const bot = new TelegramBot(token, { polling: true });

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
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('🤖 Gemini Telegram Bot 24/7 faol ishlamoqda!');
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

const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB limit

const BASE_RULES =
  "\n\nQat'iy qoidalar:\n" +
  "1. Faqat foydalanuvchi yozgan tilda (asosan o'zbek tilida, imlo xatolarsiz) javob bering.\n" +
  "2. Hech qachon javob oxirida yoki o'rtasida boshqa tilga yoki aloqasiz mavzularga o'tib ketmang.\n" +
  "3. Telegram LaTeX formatini qo'llab-quvvatlamaydi! Shu sababli HECH QACHON '$', '$$', '\\frac', '\\text', '\\cdot', '\\sqrt' kabi LaTeX kodlarini ishlatmang. " +
  "Buning o'rniga oddiy Unicode belgilaridan foydalaning (masalan: P₁ · V₁ = P₂ · V₂, V₁ / T₁ = V₂ / T₂, T = t°C + 273, x², √x, ±, ≈).\n" +
  "4. Javob tugashi bilan darhol to'xtang.";

const MODES = {
  assistant: {
    label: "🤖 Oddiy yordamchi",
    prompt: "Siz Telegramdagi aqlli, samimiy va universal AI yordamchisiz. Aniq, lo'nda va foydali javob bering." + BASE_RULES
  },
  teacher: {
    label: "👨‍🏫 O'qituvchi / Repetitor",
    prompt: "Siz tajribali va sabrli o'qituvchi-repetitorsiz. Mavzularni sodda tilda, qadamma-qadam, hayotiy misollar va formulalar bilan tushuntiring." + BASE_RULES
  },
  developer: {
    label: "💻 Dasturchi",
    prompt: "Siz katta tajribaga ega Senior dasturchisiz. Toza kod yozing, xatolarni aniq ko'rsating va eng yaxshi amaliyotlarni tushuntiring." + BASE_RULES
  },
  translator: {
    label: "🌐 Tarjimon",
    prompt: "Siz professional tarjimonsiz. Foydalanuvchi yuborgan matnni ma'nosini buzmasdan, tabiiy va adabiy tarzda tarjima qiling (o'zbekcha matnni inglizchaga, inglizcha/ruscha matnni o'zbekchaga, yoki so'ralgan tilga)." + BASE_RULES
  }
};

// O'zbekiston shaharlari koordinatalari (Open-Meteo uchun aniq baza)
const UZ_CITIES = {
  toshkent: { name: "Toshkent", lat: 41.2995, lon: 69.2401 },
  samarqand: { name: "Samarqand", lat: 39.6542, lon: 66.9597 },
  buxoro: { name: "Buxoro", lat: 39.7747, lon: 64.4286 },
  andijon: { name: "Andijon", lat: 40.7821, lon: 72.3442 },
  fargona: { name: "Farg'ona", lat: 40.3842, lon: 71.7843 },
  namangan: { name: "Namangan", lat: 40.9983, lon: 71.6726 },
  urganch: { name: "Urganch", lat: 41.5500, lon: 60.6333 },
  xorazm: { name: "Xorazm (Urganch)", lat: 41.5500, lon: 60.6333 },
  qarshi: { name: "Qarshi", lat: 38.8606, lon: 65.7891 },
  termiz: { name: "Termiz", lat: 37.2242, lon: 67.2783 },
  navoiy: { name: "Navoiy", lat: 40.0844, lon: 65.3792 },
  jizzax: { name: "Jizzax", lat: 40.1158, lon: 67.8422 },
  guliston: { name: "Guliston", lat: 40.4897, lon: 68.7842 },
  nukus: { name: "Nukus", lat: 42.4531, lon: 59.6103 },
  qoqon: { name: "Qo'qon", lat: 40.5286, lon: 70.9425 }
};

// Xotira saqlagichlar
const chatHistories = new Map();
const chatModes = new Map();
const userProfiles = new Map();
const sentRawMessages = new Map(); // messageId -> asl Markdown matn (fayl eksporti uchun)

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
  const modeKey = overrideMode || getMode(chatId);
  let prompt = MODES[modeKey].prompt;
  const profile = userProfiles.get(userId);
  if (profile) {
    prompt += `\n\nFoydalanuvchi haqida shaxsiy ma'lumot (javoblarni shunga moslashtir): ${profile}`;
  }
  return prompt;
}

function isAuthorized(userId) {
  if (ALLOWED_IDS.size === 0) return true;
  return ALLOWED_IDS.has(String(userId));
}

function isGroupChat(msg) {
  return msg.chat && (msg.chat.type === 'group' || msg.chat.type === 'supergroup');
}

console.log("======================================");
console.log("🤖 Gemini Telegram Super-Bot ishga tushdi!");
console.log("Asosiy model:", MODELS[0]);
console.log("Shaxsiy himoya (Whitelist):", ALLOWED_IDS.size > 0 ? `YOQILGAN (${ALLOWED_IDS.size} ta ID)` : "O'CHIRILGAN (barcha uchun ochiq)");
console.log("======================================");

// Telegram chap tomondagi Menu tugmasini sozlash
bot.setMyCommands([
  { command: 'mode', description: "🎭 Rejimni tanlash (O'qituvchi, Dasturchi...)" },
  { command: 'kurs', description: '💱 Markaziy bank valyuta kurslari' },
  { command: 'obhavo', description: '🌤 Ob-havo maʼlumoti (/obhavo Samarqand)' },
  { command: 'profile', description: '👤 Shaxsiy profilni sozlash' },
  { command: 'clear', description: '🧹 Suhbat tarixini tozalash' },
  { command: 'myid', description: '🆔 Mening Telegram ID raqamim' },
  { command: 'help', description: "ℹ️ Yordam va qo'llanma" }
]).catch((err) => console.warn("Menu sozlashda ogohlantirish:", err.message));

// Shaxsiy chatdagi pastki doimiy tezkor tugmalar
const MAIN_KEYBOARD = {
  keyboard: [
    ['🎭 Rejim tanlash', '🧹 Yangi suhbat'],
    ['💱 Valyuta kursi', '🌤 Ob-havo'],
    ['👤 Profil', 'ℹ️ Yordam']
  ],
  resize_keyboard: true
};

// Har bir javob ostida chiqadigan tezkor amallar tugmalari
const QUICK_ACTION_MARKUP = {
  inline_keyboard: [
    [
      { text: '📝 Qisqartir', callback_data: 'quick:shorten' },
      { text: '🔍 Batafsilroq', callback_data: 'quick:detail' }
    ],
    [
      { text: '🇬🇧 Inglizchaga', callback_data: 'quick:en' },
      { text: '🇷🇺 Ruschaga', callback_data: 'quick:ru' }
    ],
    [
      { text: '📥 Word (.doc)', callback_data: 'quick:export_doc' },
      { text: '📄 Matn (.txt)', callback_data: 'quick:export_txt' }
    ]
  ]
};

const QUICK_PROMPTS = {
  shorten: "Oxirgi javobingni eng muhim nuqtalarini qoldirib, qisqa va lo'nda qilib qayta yoz.",
  detail: "Oxirgi javobingni yanada batafsilroq, misollar va chuqurroq tushuntirishlar bilan yozib ber.",
  en: "Oxirgi javobingni to'liq, tabiiy va professional INGLIZ tiliga tarjima qilib ber (o'zbekcha izoh qo'shma, faqat inglizcha tarjimasini ber).",
  ru: "Oxirgi javobingni to'liq, tabiiy va adabiy RUS tiliga tarjima qilib ber (o'zbekcha izoh qo'shma, faqat ruscha tarjimasini ber)."
};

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
    if (isLast && withActions) extraOptions.reply_markup = QUICK_ACTION_MARKUP;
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

async function askGemini(contents, systemPrompt) {
  let lastError = null;

  for (const modelName of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    try {
      const apiRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          systemInstruction: { parts: [{ text: systemPrompt }] },
          generationConfig: {
            temperature: 0.6,
            maxOutputTokens: 2048
          }
        })
      });

      const data = await apiRes.json();

      if (apiRes.ok && data.candidates && data.candidates[0]?.content?.parts) {
        const reply = data.candidates[0].content.parts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
          .trim();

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
    bot.sendMessage(
      msg.chat.id,
      `⛔ Kechirasiz, bu shaxsiy bot.\nRuxsat olish uchun adminstratorga o'z ID raqamingizni yuboring:\n<code>${userId}</code>`,
      { parse_mode: 'HTML' }
    );
  }
  return false;
}

function sendWelcome(msg) {
  const chatId = msg.chat.id;
  const firstName = msg.from?.first_name || "Do'stim";
  const currentMode = MODES[getMode(chatId)].label;
  const groupTag = botInfo.username ? `@${botInfo.username}` : 'botni';

  const welcomeText =
`<b>Salom, ${firstName}! 👋</b>

Men Google Gemini AI asosidagi ko'p funksiyali yordamchingizman.

<b>Imkoniyatlarim:</b>
• 💬 Istalgan savolga javob beraman
• 🖼 <b>Rasm tahlili:</b> rasm yuboring — o'qib, masalani yechib beraman
• 🎙 <b>Ovozli xabar:</b> ovozli xabar yuboring — eshitib javob qaytaraman
• 📄 <b>Fayllar:</b> PDF, TXT, kod fayllarni tahlil qilaman
• 📥 <b>Eksport:</b> javoblarni <b>Word (.doc)</b> yoki <b>.txt</b> fayl qilib yuklab olasiz
• 🎭 <b>Rejimlar (/mode):</b> O'qituvchi, Dasturchi, Tarjimon rollari
• 👤 <b>Profil (/profile):</b> o'zingiz haqingizda yozib qo'ysangiz, moslashib javob beraman
• 💱 <b>/kurs</b> — Markaziy bank valyuta kurslari
• 🌤 <b>/obhavo [shahar]</b> — Jonli ob-havo ma'lumoti
• 👥 <b>Guruhlarda:</b> ${groupTag} deb belgilang yoki xabarimga Reply qiling

<b>Hozirgi rejim:</b> ${currentMode}`;

  const opts = { parse_mode: 'HTML' };
  if (!isGroupChat(msg)) opts.reply_markup = MAIN_KEYBOARD;
  bot.sendMessage(chatId, welcomeText, opts);
}

function sendModeSelector(chatId) {
  const current = getMode(chatId);
  const keyboard = Object.entries(MODES).map(([key, info]) => ([{
    text: (key === current ? "✅ " : "") + info.label,
    callback_data: `set_mode:${key}`
  }]));

  bot.sendMessage(chatId, `🎭 <b>Rejimni tanlang:</b>\nHozirgi rejim: ${MODES[current].label}`, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard }
  });
}

function clearUserHistory(msg) {
  chatHistories.delete(msg.chat.id);
  const opts = !isGroupChat(msg) ? { reply_markup: MAIN_KEYBOARD } : {};
  bot.sendMessage(msg.chat.id, "🧹 Suhbat tarixi tozalandi. Yangi mavzudan boshlaymiz!", opts);
}

// Markaziy bank valyuta kursi
async function handleCurrencyCommand(chatId, replyToId = null) {
  bot.sendChatAction(chatId, 'typing');
  try {
    const res = await fetch('https://cbu.uz/uz/arkhiv-kursov-valyut/json/');
    const data = await res.json();
    const wanted = ['USD', 'EUR', 'RUB', 'GBP', 'KZT', 'TRY', 'CNY'];
    const items = wanted.map((code) => data.find((x) => x.Ccy === code)).filter(Boolean);

    const dateStr = items[0]?.Date || 'Bugun';
    const lines = items.map((item) => {
      const diffNum = parseFloat(item.Diff);
      const arrow = diffNum > 0 ? `📈 +${item.Diff}` : (diffNum < 0 ? `📉 ${item.Diff}` : '➖ 0');
      return `• <b>1 ${item.Ccy}</b> (${item.CcyNm_UZ}): <b>${item.Rate} so'm</b>  <i>(${arrow})</i>`;
    });

    const text = `💱 <b>O'zbekiston Markaziy banki rasmiy kurslari</b>\n📅 Sana: ${dateStr}\n\n${lines.join('\n')}`;
    const opts = { parse_mode: 'HTML' };
    if (replyToId) opts.reply_to_message_id = replyToId;
    await bot.sendMessage(chatId, text, opts);
  } catch (err) {
    bot.sendMessage(chatId, "⚠️ Valyuta kurslarini olishda xatolik: " + err.message);
  }
}

// Ob-havo ma'lumoti (Open-Meteo)
function getWeatherDescription(code) {
  const map = {
    0: "☀️ Ochiq osmon",
    1: "🌤 Asosan ochiq",
    2: "⛅️ Qisman bulutli",
    3: "☁️ Bulutli",
    45: "🌫 Tuman",
    48: "🌫 Qirovli tuman",
    51: "🌦 Yengil mayda yomg'ir",
    53: "🌦 Mayda yomg'ir",
    55: "🌧 Kuchli mayda yomg'ir",
    61: "🌦 Yengil yomg'ir",
    63: "🌧 Yomg'ir",
    65: "⛈ Kuchli yomg'ir",
    71: "🌨 Yengil qor",
    73: "❄️ Qor",
    75: "❄️ Kuchli qor",
    80: "🌦 Qisqa muddatli yomg'ir",
    81: "🌧 Jala yomg'ir",
    82: "⛈ Kuchli jala",
    95: "⛈ Momaqaldiroq"
  };
  return map[code] || "🌡 O'zgaruvchan ob-havo";
}

async function handleWeatherCommand(chatId, rawCity, replyToId = null) {
  bot.sendChatAction(chatId, 'typing');
  const queryCity = (rawCity || 'Toshkent').trim();
  const normalized = queryCity.toLowerCase().replace(/['‘’`]/g, '');

  try {
    let location = UZ_CITIES[normalized];

    if (!location) {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(queryCity)}&count=1`;
      const geoRes = await fetch(geoUrl);
      const geoData = await geoRes.json();
      const hit = geoData.results?.[0];
      if (!hit) {
        return bot.sendMessage(chatId, `⚠️ "${queryCity}" shahri topilmadi. Masalan: <code>/obhavo Samarqand</code>`, { parse_mode: 'HTML' });
      }
      location = {
        name: `${hit.name}${hit.country ? ', ' + hit.country : ''}`,
        lat: hit.latitude,
        lon: hit.longitude
      };
    }

    const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${location.lat}&longitude=${location.lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto`;
    const wRes = await fetch(wUrl);
    const wData = await wRes.json();
    const cur = wData.current;
    const minT = wData.daily?.temperature_2m_min?.[0];
    const maxT = wData.daily?.temperature_2m_max?.[0];

    const text =
`🌤 <b>${location.name} ob-havosi</b>

• Holat: ${getWeatherDescription(cur.weather_code)}
• Hozirgi harorat: <b>${cur.temperature_2m}°C</b>
• Bugungi diapazon: ${minT}°C ... ${maxT}°C
• Namlik: ${cur.relative_humidity_2m}%
• Shamol tezligi: ${cur.wind_speed_10m} km/soat

<i>Boshqa shahar uchun:</i> <code>/obhavo Buxoro</code>`;

    const opts = { parse_mode: 'HTML' };
    if (replyToId) opts.reply_to_message_id = replyToId;
    await bot.sendMessage(chatId, text, opts);
  } catch (err) {
    bot.sendMessage(chatId, "⚠️ Ob-havo ma'lumotini olishda xatolik: " + err.message);
  }
}

// Shaxsiy profil ko'rish va sozlash
function handleProfileCommand(msg, argText) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (argText || '').trim();

  if (!text) {
    const existing = userProfiles.get(userId);
    const statusLine = existing
      ? `<b>Hozirgi profilingiz:</b>\n<i>${escapeHtml(existing)}</i>`
      : "Hozircha profil kiritilmagan.";
    return bot.sendMessage(
      chatId,
      `👤 <b>Shaxsiy profil</b>\n\n${statusLine}\n\n<b>Sozlash uchun yozing:</b>\n<code>/profile Ismim Azizbek, 11-sinf o'quvchisiman, fizika va dasturlashga qiziqaman</code>\n\nO'chirish uchun: <code>/profile clear</code>`,
      { parse_mode: 'HTML' }
    );
  }

  if (text.toLowerCase() === 'clear') {
    userProfiles.delete(userId);
    return bot.sendMessage(chatId, "🧹 Shaxsiy profilingiz o'chirildi.");
  }

  userProfiles.set(userId, text);
  bot.sendMessage(chatId, `✅ Profilingiz saqlandi!\nEndi barcha javoblarni shunga moslashtirib beraman.`, { parse_mode: 'HTML' });
}

// /myid — Har doim ishlaydi (foydalanuvchi o'z ID sini ko'rishi uchun)
bot.onText(/^\/myid(?:@\w+)?$/, (msg) => {
  const userId = msg.from?.id;
  const status = ALLOWED_IDS.size > 0
    ? (isAuthorized(userId) ? "✅ Sizga ruxsat berilgan" : "⛔ Ruxsat berilmagan")
    : "🔓 Himoya yoqilmagan (istagan odam ishlata oladi)";

  bot.sendMessage(
    msg.chat.id,
    `🆔 <b>Sizning Telegram ID:</b> <code>${userId}</code>\n🔐 <b>Himoya holati:</b> ${status}\n\n` +
    `<i>Botni faqat o'zingizga yopish uchun Render (yoki .env) da <code>ALLOWED_USER_IDS=${userId}</code> qilib saqlang.</i>`,
    { parse_mode: 'HTML' }
  );
});

// /start va /help
bot.onText(/^\/(start|help)(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendWelcome(msg);
});

// /clear
bot.onText(/^\/clear(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  clearUserHistory(msg);
});

// /mode
bot.onText(/^\/mode(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendModeSelector(msg.chat.id);
});

// /kurs
bot.onText(/^\/kurs(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  handleCurrencyCommand(msg.chat.id, isGroupChat(msg) ? msg.message_id : null);
});

// /obhavo [shahar]
bot.onText(/^\/obhavo(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleWeatherCommand(msg.chat.id, match[1], isGroupChat(msg) ? msg.message_id : null);
});

// /profile [matn]
bot.onText(/^\/profile(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!checkAuthOrReject(msg)) return;
  handleProfileCommand(msg, match[1]);
});

// Inline tugmalar (Rejim + Tezkor amallar + Fayl eksport)
bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const chatId = query.message.chat.id;
  const userId = query.from?.id;

  if (!isAuthorized(userId)) {
    return bot.answerCallbackQuery(query.id, { text: "⛔ Bu shaxsiy bot!", show_alert: true });
  }

  // 1. Rejimni o'zgartirish
  if (data.startsWith('set_mode:')) {
    const newMode = data.split(':')[1];
    if (MODES[newMode]) {
      chatModes.set(chatId, newMode);
      await bot.answerCallbackQuery(query.id, { text: `Rejim: ${MODES[newMode].label}` });

      const keyboard = Object.entries(MODES).map(([key, info]) => ([{
        text: (key === newMode ? "✅ " : "") + info.label,
        callback_data: `set_mode:${key}`
      }]));

      await bot.editMessageText(`🎭 <b>Faol rejim yangilandi:</b> ${MODES[newMode].label}`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard }
      });
    }
    return;
  }

  // 2. Fayl qilib yuklash (Word .doc yoki Matn .txt)
  if (data === 'quick:export_doc' || data === 'quick:export_txt') {
    const rawContent = sentRawMessages.get(query.message.message_id) || query.message.text || '';

    if (!rawContent) {
      return bot.answerCallbackQuery(query.id, { text: "Eksport qilish uchun matn topilmadi.", show_alert: true });
    }

    await bot.answerCallbackQuery(query.id, { text: "Fayl tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'upload_document');

    try {
      if (data === 'quick:export_doc') {
        const docHtml = buildWordHtmlDocument(rawContent);
        const buf = Buffer.from(docHtml, 'utf8');
        await bot.sendDocument(
          chatId,
          buf,
          { caption: "📥 Tayyor Word (.doc) hujjat" },
          { filename: 'gemini-javob.doc', contentType: 'application/msword' }
        );
      } else {
        const plain = cleanLatexToUnicode(rawContent).replace(/\*\*/g, '');
        const buf = Buffer.from(plain, 'utf8');
        await bot.sendDocument(
          chatId,
          buf,
          { caption: "📄 Tayyor matn (.txt) fayl" },
          { filename: 'gemini-javob.txt', contentType: 'text/plain' }
        );
      }
    } catch (err) {
      console.error("Eksport xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Fayl yaratishda xatolik: " + err.message);
    }
    return;
  }

  // 3. Javob ostidagi AI tezkor amallar (Qisqartir / Batafsil / Tarjima)
  if (data.startsWith('quick:')) {
    const action = data.split(':')[1];
    const promptText = QUICK_PROMPTS[action];
    if (!promptText) return bot.answerCallbackQuery(query.id);

    const history = getHistory(chatId);
    if (history.length === 0) {
      return bot.answerCallbackQuery(query.id, { text: "Avval savol bering yoki suhbat tarixi tozalangan.", show_alert: true });
    }

    await bot.answerCallbackQuery(query.id, { text: "Tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'typing');

    const overrideMode = (action === 'en' || action === 'ru') ? 'translator' : null;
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
      bot.sendMessage(chatId, "⚠️ Xatolik yuz berdi: " + err.message);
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

  // Komandalarni o'tkazib yuboramiz
  if (msg.text && msg.text.startsWith('/')) return;

  // Shaxsiy chatdagi pastki tugmalar
  if (!isGroupChat(msg) && msg.text) {
    if (msg.text === '🎭 Rejim tanlash') {
      if (!checkAuthOrReject(msg)) return;
      return sendModeSelector(chatId);
    }
    if (msg.text === '🧹 Yangi suhbat') {
      if (!checkAuthOrReject(msg)) return;
      return clearUserHistory(msg);
    }
    if (msg.text === '💱 Valyuta kursi') {
      if (!checkAuthOrReject(msg)) return;
      return handleCurrencyCommand(chatId);
    }
    if (msg.text === '🌤 Ob-havo') {
      if (!checkAuthOrReject(msg)) return;
      return handleWeatherCommand(chatId, 'Toshkent');
    }
    if (msg.text === '👤 Profil') {
      if (!checkAuthOrReject(msg)) return;
      return handleProfileCommand(msg, '');
    }
    if (msg.text === 'ℹ️ Yordam') {
      if (!checkAuthOrReject(msg)) return;
      return sendWelcome(msg);
    }
  }

  // Guruhda faqat @bot yoki Reply bo'lganda javob beradi
  if (!shouldRespondInGroup(msg)) return;
  if (!checkAuthOrReject(msg)) return;

  const replyToId = isGroupChat(msg) ? msg.message_id : null;
  const systemPrompt = getSystemPrompt(chatId, userId);

  // 1. RASM (Photo)
  if (msg.photo && msg.photo.length > 0) {
    bot.sendChatAction(chatId, 'typing');
    const bestPhoto = msg.photo[msg.photo.length - 1];
    const cleanCaption = stripBotMention(msg.caption || '');
    const caption = cleanCaption || "Ushbu rasmni diqqat bilan tahlil qilib, nima borligini batafsil tushuntirib ber (agar masala yoki matn bo'lsa, yechib/o'qib ber).";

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

      pushHistory(chatId, 'user', `[Foydalanuvchi rasm yubordi] ${caption}`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId);
    } catch (err) {
      console.error("Rasm xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Rasmni tahlil qilishda xatolik: " + err.message);
    }
    return;
  }

  // 2. OVOZLI XABAR YOKI AUDIO
  if (msg.voice || msg.audio) {
    bot.sendChatAction(chatId, 'typing');
    const media = msg.voice || msg.audio;
    if (media.file_size && media.file_size > MAX_FILE_BYTES) {
      return bot.sendMessage(chatId, "⚠️ Audio fayl juda katta (15 MB dan oshmasligi kerak).");
    }

    const mimeType = media.mime_type || (msg.voice ? 'audio/ogg' : 'audio/mpeg');
    const cleanCaption = stripBotMention(msg.caption || '');
    const promptText = cleanCaption || "Ushbu ovozli xabarni diqqat bilan tingla, unda aytilgan savol yoki topshiriqqa to'liq javob ber.";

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

      pushHistory(chatId, 'user', `[Foydalanuvchi ovozli xabar yubordi]`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId);
    } catch (err) {
      console.error("Audio xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Ovozli xabarni tushunishda xatolik: " + err.message);
    }
    return;
  }

  // 3. HUJJATLAR (PDF, TXT, kod fayllari)
  if (msg.document) {
    bot.sendChatAction(chatId, 'typing');
    const doc = msg.document;
    const fileName = doc.file_name || 'fayl';
    const mimeType = doc.mime_type || '';

    if (doc.file_size && doc.file_size > MAX_FILE_BYTES) {
      return bot.sendMessage(chatId, "⚠️ Hujjat hajmi 15 MB dan kichik bo'lishi kerak.");
    }

    const isPdf = mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
    const isTextLike =
      mimeType.startsWith('text/') ||
      /\.(txt|md|csv|json|js|ts|py|html|css|xml|log|sql|java|cpp|c|php)$/i.test(fileName);

    if (!isPdf && !isTextLike) {
      return bot.sendMessage(
        chatId,
        "⚠️ Hozircha faqat <b>PDF</b> va matn/kod fayllarini (<code>.txt</code>, <code>.csv</code>, <code>.json</code>, <code>.py</code>, <code>.js</code> va h.k.) o'qiy olaman.\n" +
        "Agar faylingiz Word (.docx) bo'lsa, uni PDF qilib saqlab yuboring.",
        { parse_mode: 'HTML' }
      );
    }

    const cleanCaption = stripBotMention(msg.caption || '');
    const promptText = cleanCaption || `Ushbu "${fileName}" faylini o'qib, mazmunini qisqacha va tushunarli tahlil qilib ber.`;

    try {
      const buffer = await downloadTelegramFile(doc.file_id);
      const history = getHistory(chatId);
      const userParts = isPdf
        ? [
            { text: promptText },
            { inlineData: { mimeType: 'application/pdf', data: buffer.toString('base64') } }
          ]
        : [
            { text: `${promptText}\n\n--- Fayl (${fileName}) tarkibi ---\n${buffer.toString('utf8').slice(0, 60000)}` }
          ];

      const contents = [...history, { role: 'user', parts: userParts }];
      const { reply, modelName } = await askGemini(contents, systemPrompt);
      console.log(`[${chatId}] Hujjat tahlil qilindi: ${fileName} (${modelName})`);

      pushHistory(chatId, 'user', `[Foydalanuvchi "${fileName}" faylini yubordi] ${promptText}`);
      pushHistory(chatId, 'model', reply);
      await sendFormattedMessage(chatId, reply, replyToId);
    } catch (err) {
      console.error("Hujjat xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Hujjatni o'qishda xatolik: " + err.message);
    }
    return;
  }

  // 4. ODDIY MATNLI XABAR
  if (!msg.text) return;

  const userText = stripBotMention(msg.text);
  if (!userText) return;

  bot.sendChatAction(chatId, 'typing');
  const history = [...getHistory(chatId), { role: 'user', parts: [{ text: userText }] }];

  try {
    const { reply, modelName } = await askGemini(history, systemPrompt);
    console.log(`[${chatId}] Javob berildi (${modelName}, rejim: ${getMode(chatId)})`);

    pushHistory(chatId, 'user', userText);
    pushHistory(chatId, 'model', reply);
    await sendFormattedMessage(chatId, reply, replyToId);
  } catch (error) {
    console.error("Xatolik:", error.message);
    bot.sendMessage(chatId, "⚠️ Xatolik yuz berdi: " + error.message);
  }
});
