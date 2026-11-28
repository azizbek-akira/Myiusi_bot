require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const TelegramBot = require('node-telegram-bot-api');

const SCHEDULES = require('./schedules.json');
const GROUP_NAMES = Object.keys(SCHEDULES);
const USER_SCHEDULES_FILE = path.join(__dirname, 'user_schedules.json');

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

const TTS_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts'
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

// Xotira saqlagichlar
const chatHistories = new Map();
const chatModes = new Map();
const userProfiles = new Map();
const sentRawMessages = new Map();
const activeReminders = new Map();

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
  { command: 'jadval', description: '📅 Dars jadvali (guruh tanlash va ko‘rish)' },
  { command: 'xona', description: '🚪 Bo‘sh xonalarni topish (/xona 210)' },
  { command: 'gpa', description: '📊 GPA ball kalkulyatori (/gpa 4:88, 6:76)' },
  { command: 'fokus', description: '🍅 Pomodoro dars taymeri (/fokus 25)' },
  { command: 'karta', description: '🃏 Imtihon uchun Flashcard (/karta Fizika)' },
  { command: 'mode', description: "🎭 Rejimni tanlash (O'qituvchi, Dasturchi...)" },
  { command: 'test', description: '📝 Interaktiv test / viktorina (/test Fizika)' },
  { command: 'eslat', description: '⏰ Eslatma qo‘yish (/eslat 15m Dars)' },
  { command: 'wiki', description: '📖 Wikipedia qidiruv (/wiki Amir Temur)' },
  { command: 'qr', description: '📱 QR-kod yaratish (/qr https://t.me)' },
  { command: 'profile', description: '👤 Shaxsiy profilni sozlash' },
  { command: 'clear', description: '🧹 Suhbat tarixini tozalash' },
  { command: 'help', description: "ℹ️ Yordam va qo'llanma" }
]).catch((err) => console.warn("Menu sozlashda ogohlantirish:", err.message));

// Shaxsiy chatdagi pastki doimiy tezkor tugmalar
const MAIN_KEYBOARD = {
  keyboard: [
    ['📅 Dars jadvali', "🚪 Bo'sh xona"],
    ['🎭 Rejim tanlash', '📝 Test (Viktorina)'],
    ['🍅 Fokus', '📊 GPA', '👤 Profil'],
    ['🧹 Yangi suhbat', 'ℹ️ Yordam']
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
      { text: '🔊 Ovozda eshitish', callback_data: 'quick:tts' },
      { text: '📥 Word (.doc)', callback_data: 'quick:export_doc' },
      { text: '📄 .txt', callback_data: 'quick:export_txt' }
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

async function askGemini(contents, systemPrompt, extraGenConfig = {}) {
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
            maxOutputTokens: 2048,
            ...extraGenConfig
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
`<b>Salom, ${escapeHtml(firstName)}! 👋</b>

Men Google Gemini AI asosidagi ko'p funksiyali yordamchingizman.

<b>Imkoniyatlarim:</b>
• 💬 Istalgan savolga javob beraman
• 🖼 <b>Rasm tahlili:</b> rasm yuboring — o'qib, masalani yechib beraman
• 🎙 <b>Ovozli xabar:</b> ovozli xabar yuboring — eshitib javob qaytaraman
• 📄 <b>Fayllar:</b> PDF, TXT, kod fayllarni tahlil qilaman
• 📅 <b>/jadval</b> — Barcha yo'nalishlar dars jadvali (har kuni 07:30 da eslatma!)
• 🚪 <b>/xona [raqam/qavat]</b> — Ayni damda bo'sh xonalarni topish
• 📊 <b>/gpa</b> — Kredit-modul GPA kalkulyatori
• 🍅 <b>/fokus [daqiqa]</b> — 25/5 Pomodoro dars taymeri
• 🃏 <b>/karta [mavzu]</b> — Imtihon uchun yashirin javobli Flashcard
• 🔊 <b>Ovozli javob & Eksport:</b> javoblarni ovozda eshitish, <b>Word (.doc)</b> yoki <b>.txt</b> yuklash
• 📝 <b>/test [mavzu]</b> — Interaktiv Telegram viktorina (Quiz)
• ⏰ <b>/eslat [vaqt] [matn]</b> — Aqlli eslatmalar (masalan: <code>/eslat 15m Dars</code>)
• 📖 <b>/wiki [mavzu]</b> — Wikipedia’dan tezkor ma’lumot
• 📱 <b>/qr [matn]</b> — QR-kod yasash
• 🎭 <b>/mode</b> — O'qituvchi, Dasturchi, Tarjimon rollari
• 👤 <b>/profile</b> — Shaxsiy profil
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

// Interaktiv Test / Viktorina (/test [mavzu])
async function handleTestCommand(msg, topicArg) {
  const chatId = msg.chat.id;
  const topic = (topicArg || '').trim();

  if (!topic) {
    return bot.sendMessage(
      chatId,
      "📝 <b>Interaktiv Test (Viktorina)</b>\n\nMavzuni yozing, sizga 3 ta savoldan iborat test tuzib beraman.\n<b>Misollar:</b>\n<code>/test Fizika</code>\n<code>/test Ingliz tili A2</code>\n<code>/test O'zbekiston tarixi</code>",
      { parse_mode: 'HTML' }
    );
  }

  bot.sendChatAction(chatId, 'typing');
  const prompt =
    `"${topic}" mavzusi bo'yicha 3 ta sifatli test savoli tuzib ber. ` +
    `Faqat va faqat toza JSON massiv qaytar (boshqa matn yozma). ` +
    `Format: [{"question": "...", "options": ["...", "...", "...", "..."], "correct_option_id": 0, "explanation": "..."}]. ` +
    `Qoidalar: question 200 belgidan oshmasin, options ro'yxatida aniq 4 ta variant bo'lsin (har biri 85 belgidan oshmasin), ` +
    `correct_option_id 0 dan 3 gacha butun son bo'lsin, explanation 160 belgidan oshmasin (LaTeX ishlatma).`;

  try {
    const { reply } = await askGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      "Siz o'zbek tilida aniq test tuzuvchi mutaxassissiz. Faqat toza JSON array qaytaring.",
      { responseMimeType: 'application/json', temperature: 0.5 }
    );

    const jsonMatch = reply.match(/\[[\s\S]*\]/);
    const questions = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new Error("Test savollari shakllanmadi.");
    }

    await bot.sendMessage(chatId, `📝 <b>${escapeHtml(topic)}</b> mavzusida test boshlandi:`, { parse_mode: 'HTML' });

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
      if (msg.chat.type === 'private') pollOpts.is_anonymous = false;

      await bot.sendPoll(chatId, questionText, options, pollOpts);
    }
  } catch (err) {
    console.error("Test tuzish xatosi:", err.message);
    bot.sendMessage(chatId, "⚠️ Test tuzishda xatolik yuz berdi. Boshqa mavzu bilan qayta urinib ko'ring.");
  }
}

// Aqlli eslatma (/eslat <vaqt> <matn>)
function handleReminderCommand(msg, argText) {
  const chatId = msg.chat.id;
  const input = (argText || '').trim();

  if (!input) {
    const list = activeReminders.get(chatId) || [];
    const activeText = list.length > 0
      ? `\n\n<b>Faol eslatmalaringiz (${list.length} ta):</b>\n` + list.map((r, i) => `${i + 1}. ${escapeHtml(r.text)} (${r.fireAt})`).join('\n')
      : '';

    return bot.sendMessage(
      chatId,
      `⏰ <b>Aqlli eslatma</b>\n\n<b>Ishlatish tartibi:</b>\n<code>/eslat 10s Choyni o'chirish</code> (soniya)\n<code>/eslat 30m Kitob o'qish</code> (daqiqa)\n<code>/eslat 2h Ingliz tili darsi</code> (soat)${activeText}`,
      { parse_mode: 'HTML' }
    );
  }

  const m = input.match(/^(\d+)\s*(s|sek|soniya|m|min|minut|d|daq|daqiqa|h|soat)\s+([\s\S]+)$/i);
  if (!m) {
    return bot.sendMessage(
      chatId,
      "⚠️ Vaqt formati noto'g'ri.\nMisol: <code>/eslat 15m Dars qilish</code> (<code>s</code>=soniya, <code>m</code>=daqiqa, <code>h</code>=soat)",
      { parse_mode: 'HTML' }
    );
  }

  const amount = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const reminderText = m[3].trim();

  let multiplierMs = 60 * 1000;
  let unitLabel = 'daqiqa';
  if (unit.startsWith('s') && !unit.startsWith('soat')) {
    multiplierMs = 1000;
    unitLabel = 'soniya';
  } else if (unit === 'h' || unit === 'soat') {
    multiplierMs = 3600 * 1000;
    unitLabel = 'soat';
  }

  const delayMs = amount * multiplierMs;
  if (amount <= 0 || delayMs > 24 * 3600 * 1000) {
    return bot.sendMessage(chatId, "⚠️ Vaqt 1 soniyadan 24 soatgacha bo'lishi kerak.");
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

    bot.sendMessage(chatId, `⏰ <b>ESLATMA!</b>\n\n🔔 ${escapeHtml(reminderText)}`, { parse_mode: 'HTML' }).catch(() => {});
  }, delayMs);

  bot.sendMessage(
    chatId,
    `✅ Eslatma belgilandi!\n⏳ <b>${amount} ${unitLabel}</b> dan keyin (~${fireAt}) xabar beraman:\n<i>"${escapeHtml(reminderText)}"</i>`,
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
  const query = (queryArg || '').trim();
  const replyToId = isGroupChat(msg) ? msg.message_id : null;

  if (!query) {
    return bot.sendMessage(
      chatId,
      "📖 <b>Wikipedia qidiruvi</b>\n\nMavzu nomini yozing.\nMisol: <code>/wiki Amir Temur</code> yoki <code>/wiki Kvant fizikasi</code>",
      { parse_mode: 'HTML' }
    );
  }

  bot.sendChatAction(chatId, 'typing');
  try {
    let wiki = await fetchWikiSummary('uz', query);
    if (!wiki) wiki = await fetchWikiSummary('en', query);

    if (!wiki) {
      return bot.sendMessage(chatId, `⚠️ "${escapeHtml(query)}" bo'yicha Wikipedia’da maqola topilmadi.`, { parse_mode: 'HTML' });
    }

    let summaryText = wiki.extract;
    try {
      const { reply } = await askGemini(
        [{ role: 'user', parts: [{ text: `Quyidagi Wikipedia maqolasi parchasini o'zbek tilida qisqa, tushunarli va chiroyli xulosa qilib ber:\n\nSarlavha: ${wiki.title}\nMatn: ${wiki.extract}` }] }],
        getSystemPrompt(chatId, msg.from?.id)
      );
      summaryText = reply;
    } catch {
      // Gemini band bo'lsa Wikipedia matnining o'zini chiqaramiz
    }

    const fullReply = `📖 **${wiki.title}**\n\n${summaryText}\n\n🔗 Manba: ${wiki.url}`;
    await sendFormattedMessage(chatId, fullReply, replyToId);
  } catch (err) {
    bot.sendMessage(chatId, "⚠️ Wikipedia qidiruvida xatolik: " + err.message);
  }
}

// QR-kod yaratish (/qr <matn>)
async function handleQrCommand(msg, textArg) {
  const chatId = msg.chat.id;
  const text = (textArg || '').trim();

  if (!text) {
    return bot.sendMessage(
      chatId,
      "📱 <b>QR-kod yaratish</b>\n\nHavola yoki matn yozing.\nMisol: <code>/qr https://t.me</code>",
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
      { caption: `📱 QR-kod tayyor:\n${text.slice(0, 200)}` },
      { filename: 'qr-code.png', contentType: 'image/png' }
    );
  } catch (err) {
    bot.sendMessage(chatId, "⚠️ QR-kod yaratishda xatolik: " + err.message);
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

// ==================== DARS JADVALI MODULI ====================
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const DAY_LABELS_UZ = {
  Monday: 'Dushanba',
  Tuesday: 'Seshanba',
  Wednesday: 'Chorshanba',
  Thursday: 'Payshanba',
  Friday: 'Juma',
  Saturday: 'Shanba',
  Sunday: 'Yakshanba'
};
const DAY_SHORT_UZ = {
  Monday: 'Du',
  Tuesday: 'Se',
  Wednesday: 'Cho',
  Thursday: 'Pa',
  Friday: 'Ju'
};

const SCHEDULE_CATEGORIES = [
  { key: 'yuris', label: '⚖️ Yurisprudensiya', match: /yuris|юрисп/i },
  { key: 'iqt', label: '📊 Iqtisodiyot & Turizm', match: /iqtisod|эконом|turizm|туризм/i },
  { key: 'it', label: '💻 IT & Kiberxavfsizlik', match: /axborot|sun'iy|кибер|искусств/i },
  { key: 'arx', label: '🏛 Arxitektura', match: /arxitekt|архитект/i },
  { key: 'lang', label: '🌐 Tillar (EN/AR/ZH/RU)', match: /english|arab|xitoy|русск/i },
  { key: 'other', label: '📰 Jurnalistika & Pedagogika', match: /jurnalist|boshlang/i }
];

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

function formatDayScheduleText(groupName, dayName, isMorningNotice = false) {
  const groupData = SCHEDULES[groupName];
  if (!groupData) return "⚠️ Guruh topilmadi.";

  const dayUz = DAY_LABELS_UZ[dayName] || dayName;
  const lessons = groupData[dayName] || [];
  const headerPrefix = isMorningNotice
    ? `🌅 <b>Xayrli tong! Bugungi dars jadvalingiz</b>`
    : `📅 <b>Dars jadvali</b>`;

  let text = `${headerPrefix}\n🎓 Guruh: <b>${escapeHtml(groupName)}</b>\n📆 Kun: <b>${dayUz}</b>\n\n`;

  if (lessons.length === 0) {
    text += `🎉 <b>${dayUz}</b> kuni darslar yo'q (dam olish / mustaqil kun).`;
    return text;
  }

  lessons.forEach((item, i) => {
    const typeTag = item.type ? ` <i>(${escapeHtml(item.type)})</i>` : '';
    const roomLine = item.room ? `\n   🚪 Xona: <b>${escapeHtml(item.room)}</b>` : '';
    const teacherLine = item.teacher ? `\n   👨‍🏫 Ustoz: ${escapeHtml(item.teacher)}` : '';
    text += `${i + 1}. ⏰ <b>${escapeHtml(item.time)}</b>\n   📚 <b>${escapeHtml(item.subject)}</b>${typeTag}${teacherLine}${roomLine}\n\n`;
  });

  return text.trim();
}

function buildScheduleKeyboard(chatId, groupIdx, activeDay) {
  const pref = userSchedulePrefs.get(String(chatId)) || {};
  const notifyOn = pref.notify !== false;
  const { weekday } = getTashkentTimeInfo();
  const tomorrow = getTomorrowDay(weekday);

  const dayButtons = WEEKDAYS.map((day) => ({
    text: (day === activeDay ? '• ' : '') + DAY_SHORT_UZ[day],
    callback_data: `sch:d:${groupIdx}:${day}`
  }));

  return {
    inline_keyboard: [
      [
        { text: '📅 Bugun', callback_data: `sch:d:${groupIdx}:${weekday}` },
        { text: '⏭ Ertaga', callback_data: `sch:d:${groupIdx}:${tomorrow}` }
      ],
      dayButtons,
      [
        { text: notifyOn ? '🔔 07:30 Eslatma: Yoqilgan' : "🔕 07:30 Eslatma: O'chirilgan", callback_data: `sch:n:${groupIdx}` }
      ],
      [
        { text: "🔄 Guruhni o'zgartirish", callback_data: 'sch:cats' }
      ]
    ]
  };
}

function buildCategoryKeyboard() {
  const rows = [];
  for (let i = 0; i < SCHEDULE_CATEGORIES.length; i += 2) {
    const row = [{
      text: SCHEDULE_CATEGORIES[i].label,
      callback_data: `sch:c:${i}`
    }];
    if (SCHEDULE_CATEGORIES[i + 1]) {
      row.push({
        text: SCHEDULE_CATEGORIES[i + 1].label,
        callback_data: `sch:c:${i + 1}`
      });
    }
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

function buildGroupsInCategoryKeyboard(catIdx) {
  const cat = SCHEDULE_CATEGORIES[catIdx];
  const matched = [];
  GROUP_NAMES.forEach((name, idx) => {
    if (cat && cat.match.test(name)) {
      matched.push({ name, idx });
    }
  });

  const rows = [];
  for (let i = 0; i < matched.length; i += 2) {
    const row = [{
      text: matched[i].name,
      callback_data: `sch:g:${matched[i].idx}`
    }];
    if (matched[i + 1]) {
      row.push({
        text: matched[i + 1].name,
        callback_data: `sch:g:${matched[i + 1].idx}`
      });
    }
    rows.push(row);
  }
  rows.push([{ text: '⬅️ Yo‘nalishlarga qaytish', callback_data: 'sch:cats' }]);
  return { inline_keyboard: rows };
}

function handleScheduleCommand(msg, queryArg = '') {
  const chatId = msg.chat.id;
  const search = (queryArg || '').trim().toLowerCase();

  if (search) {
    const matches = [];
    GROUP_NAMES.forEach((name, idx) => {
      if (name.toLowerCase().includes(search)) matches.push({ name, idx });
    });

    if (matches.length === 1) {
      const idx = matches[0].idx;
      const existing = userSchedulePrefs.get(String(chatId)) || {};
      userSchedulePrefs.set(String(chatId), { groupIdx: idx, notify: existing.notify !== false });
      saveSchedulePrefs();

      const { weekday } = getTashkentTimeInfo();
      return bot.sendMessage(chatId, formatDayScheduleText(GROUP_NAMES[idx], weekday), {
        parse_mode: 'HTML',
        reply_markup: buildScheduleKeyboard(chatId, idx, weekday)
      });
    }

    if (matches.length > 1) {
      const rows = matches.slice(0, 12).map((m) => ([{
        text: m.name,
        callback_data: `sch:g:${m.idx}`
      }]));
      return bot.sendMessage(chatId, "🔍 Bir nechta guruh topildi, o'zingiznikini tanlang:", {
        reply_markup: { inline_keyboard: rows }
      });
    }

    return bot.sendMessage(chatId, `⚠️ "${escapeHtml(queryArg)}" bo'yicha guruh topilmadi. Ro'yxatdan tanlang:`, {
      parse_mode: 'HTML',
      reply_markup: buildCategoryKeyboard()
    });
  }

  const pref = userSchedulePrefs.get(String(chatId));
  if (pref && Number.isInteger(pref.groupIdx) && GROUP_NAMES[pref.groupIdx]) {
    const { weekday } = getTashkentTimeInfo();
    return bot.sendMessage(chatId, formatDayScheduleText(GROUP_NAMES[pref.groupIdx], weekday), {
      parse_mode: 'HTML',
      reply_markup: buildScheduleKeyboard(chatId, pref.groupIdx, weekday)
    });
  }

  return bot.sendMessage(
    chatId,
    "📅 <b>Dars jadvali</b>\n\nO'z yo'nalishingiz va guruhingizni tanlang (yoki <code>/jadval 26-01</code> deb qidiring):",
    { parse_mode: 'HTML', reply_markup: buildCategoryKeyboard() }
  );
}

// Har kuni ertalab soat 07:30 da (Toshkent vaqti) dars jadvalini yuborish
let lastMorningSentDate = '';
setInterval(async () => {
  try {
    const { weekday, dateStr, hour, minute } = getTashkentTimeInfo();
    if (hour === '07' && minute === '30' && WEEKDAYS.includes(weekday) && lastMorningSentDate !== dateStr) {
      lastMorningSentDate = dateStr;
      console.log(`🌅 07:30 tonggi dars jadvali tarqatilmoqda (${dateStr}, ${weekday})...`);

      for (const [chatId, pref] of userSchedulePrefs.entries()) {
        if (pref.notify === false) continue;
        const groupName = GROUP_NAMES[pref.groupIdx];
        if (!groupName) continue;

        const text = formatDayScheduleText(groupName, weekday, true);
        await bot.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          reply_markup: buildScheduleKeyboard(chatId, pref.groupIdx, weekday)
        }).catch((err) => {
          console.warn(`07:30 eslatma xatosi (${chatId}):`, err.message);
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
      bot.sendMessage(chatId, "⏳ Iltimos, biroz sekinroq — xabarlar orasida 2–3 soniya kuting.").catch(() => {});
    }
    return false;
  }
  userCooldowns.set(key, { ts: now, warned: false });
  return true;
}

// ==================== BO'SH XONALAR MODULI (/xona) ====================
const TIME_SLOTS = ['10:00-11:20', '11:30-12:50', '13:30-14:50', '15:00-16:20'];
const ALL_ROOMS = (() => {
  const set = new Set();
  for (const g of Object.values(SCHEDULES)) {
    for (const lessons of Object.values(g)) {
      for (const l of lessons) {
        if (l.room && /^\d+$/.test(l.room.trim())) {
          set.add(l.room.trim());
        }
      }
    }
  }
  return [...set].sort((a, b) => Number(a) - Number(b));
})();

function getActiveOrNextSlot(hhmm) {
  for (const slot of TIME_SLOTS) {
    const [start, end] = slot.split('-');
    if (hhmm >= start && hhmm <= end) return { slot, status: 'now' };
  }
  for (const slot of TIME_SLOTS) {
    const [start] = slot.split('-');
    if (hhmm < start) return { slot, status: 'next' };
  }
  return { slot: TIME_SLOTS[0], status: 'after' };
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

function getFreeUntilLabel(room, dayName, currentSlot) {
  const idx = TIME_SLOTS.indexOf(currentSlot);
  if (idx === -1) return '';
  for (let i = idx + 1; i < TIME_SLOTS.length; i++) {
    const nextSlot = TIME_SLOTS[i];
    const nextBusy = getBusyRoomsMap(dayName, nextSlot);
    if (nextBusy.has(room)) {
      return ` (${nextSlot.split('-')[0]} gacha)`;
    }
  }
  return ' (oxirigacha)';
}

const FLOOR_INFO = {
  1: 'Dars xonalari va Rektorat',
  2: 'Dars xonalari va Atrium',
  3: 'Faqat dars xonalari',
  4: 'Faqat dars xonalari',
  5: 'Faqat dars xonalari'
};

function formatRoomsText(dayName, slotIdx, floorFilter = null, viewMode = 'free') {
  const safeSlotIdx = (Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < TIME_SLOTS.length) ? slotIdx : 0;
  const slot = TIME_SLOTS[safeSlotIdx];
  const paraIndex = safeSlotIdx + 1;
  const { weekday: todayWeekday, hhmm } = getTashkentTimeInfo();
  const dayUz = DAY_LABELS_UZ[dayName] || dayName;

  if (!WEEKDAYS.includes(dayName)) {
    return `🚪 <b>Xonalar holati</b>\n\nBugun (${dayUz}) darslar yo'q (dam olish kuni).\n\n<i>⚠️ Eslatma: Bu ro'yxat dars jadvali asosida tuzilgan, borishdan oldin xonani ko'zdan kechiring.</i>`;
  }

  const { slot: currentSlot, status } = getActiveOrNextSlot(hhmm);
  const isViewingNow = (dayName === todayWeekday && slot === currentSlot && status === 'now');
  const nowBadge = isViewingNow ? ' 🟢 <i>(hozir dars ketmoqda)</i>' : '';

  const busy = getBusyRoomsMap(dayName, slot);
  const floorTitle = floorFilter ? `${floorFilter}-qavat (${FLOOR_INFO[floorFilter] || 'Dars xonalari'})` : 'Barcha qavatlar (1–5)';

  if (viewMode === 'busy') {
    const busyRooms = ALL_ROOMS.filter((r) => {
      if (!busy.has(r)) return false;
      if (floorFilter) return Math.floor(Number(r) / 100) === floorFilter;
      return true;
    });

    let text = `🔴 <b>Band xonalar — ${floorTitle}</b>\n📆 <b>${dayUz}</b> | ⏰ <b>${paraIndex}-para (${slot})</b>${nowBadge}\n\n`;
    if (busyRooms.length === 0) {
      text += `✅ Bu vaqtda <b>${floorTitle}</b> bo'yicha band xona yo'q.\n`;
    } else {
      for (const r of busyRooms) {
        const info = busy.get(r);
        text += `• <code>${r}</code> — <b>${escapeHtml(info.group)}</b> <i>(${escapeHtml(info.subject)})</i>\n`;
      }
    }
    text += `\n<i>💡 Aniq xonani tekshirish: <code>/xona 210</code></i>`;
    return text;
  }

  const freeRooms = ALL_ROOMS.filter((r) => {
    if (busy.has(r)) return false;
    if (floorFilter) return Math.floor(Number(r) / 100) === floorFilter;
    return true;
  });

  let text = `🟢 <b>Bo'sh xonalar — ${floorTitle}</b>\n📆 <b>${dayUz}</b> | ⏰ <b>${paraIndex}-para (${slot})</b>${nowBadge}\n\n`;

  if (freeRooms.length === 0) {
    text += `😔 Bu vaqtda <b>${floorTitle}</b> bo'yicha bo'sh xona topilmadi.\n`;
  } else {
    const byFloor = {};
    for (const r of freeRooms) {
      const fl = Math.floor(Number(r) / 100);
      if (!byFloor[fl]) byFloor[fl] = [];
      const until = floorFilter ? getFreeUntilLabel(r, dayName, slot) : '';
      byFloor[fl].push(`<code>${r}</code>${until}`);
    }
    for (const fl of Object.keys(byFloor).sort()) {
      const flNum = Number(fl);
      const desc = FLOOR_INFO[flNum] ? ` <i>(${FLOOR_INFO[flNum]})</i>` : '';
      text += `🏢 <b>${fl}-qavat</b>${desc}:\n   ${byFloor[fl].join(', ')}\n`;
    }
  }

  text += `\n🍽 <b>-1-qavat:</b> Oshxona\n💡 <i>Xona jadvalini ko'rish:</i> <code>/xona 210</code>\n⚠️ <i>Eslatma: Bu ro'yxat dars jadvali asosida tuzilgan, borishdan oldin xonani ko'zdan kechiring.</i>`;
  return text;
}

function buildRoomKeyboard(dayName, slotIdx, floorFilter = null, viewMode = 'free') {
  const flVal = floorFilter || 0;
  const safeSlotIdx = (Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < TIME_SLOTS.length) ? slotIdx : 0;

  const dayBtns = WEEKDAYS.map((d) => ({
    text: (d === dayName ? '• ' : '') + DAY_SHORT_UZ[d],
    callback_data: `rm:${d}:${safeSlotIdx}:${flVal}:${viewMode}`
  }));

  const slotBtns = TIME_SLOTS.map((s, idx) => ({
    text: (idx === safeSlotIdx ? '• ' : '') + `${idx + 1}) ${s.split('-')[0]}`,
    callback_data: `rm:${dayName}:${idx}:${flVal}:${viewMode}`
  }));

  const floorBtns = [1, 2, 3, 4, 5].map((fl) => ({
    text: (floorFilter === fl ? '• ' : '') + `${fl}-qv`,
    callback_data: `rm:${dayName}:${safeSlotIdx}:${fl}:${viewMode}`
  }));

  const nextMode = viewMode === 'free' ? 'busy' : 'free';
  const modeBtnText = viewMode === 'free' ? '🔴 Band xonalarni ko‘rish' : '🟢 Bo‘sh xonalarni ko‘rish';

  return {
    inline_keyboard: [
      dayBtns,
      slotBtns,
      floorBtns,
      [
        { text: (flVal === 0 ? '• ' : '') + '🌐 Barcha qavatlar', callback_data: `rm:${dayName}:${safeSlotIdx}:0:${viewMode}` },
        { text: modeBtnText, callback_data: `rm:${dayName}:${safeSlotIdx}:${flVal}:${nextMode}` }
      ]
    ]
  };
}

function formatSingleRoomInfo(roomNum, dayName) {
  const { hhmm } = getTashkentTimeInfo();
  const dayUz = DAY_LABELS_UZ[dayName] || dayName;
  const { slot: curSlot, status } = getActiveOrNextSlot(hhmm);

  const daySchedule = [];
  for (const s of TIME_SLOTS) {
    const busy = getBusyRoomsMap(dayName, s);
    daySchedule.push({ time: s, info: busy.get(roomNum) || null });
  }

  let text = `🚪 <b>${escapeHtml(roomNum)}-xona holati (${dayUz})</b>\n\n`;

  if (!WEEKDAYS.includes(dayName)) {
    text += `✅ Bugun dam olish kuni — xona jadval bo'yicha bo'sh.\n`;
  } else {
    const nowEntry = daySchedule.find((x) => x.time === curSlot);
    if (status === 'now') {
      text += nowEntry?.info
        ? `🔴 <b>Hozir (${curSlot}) BAND:</b> ${escapeHtml(nowEntry.info.group)} — ${escapeHtml(nowEntry.info.subject)}\n\n`
        : `🟢 <b>Hozir (${curSlot}) BO'SH!</b>\n\n`;
    }
    text += `<b>Kunlik jadvali:</b>\n`;
    for (const item of daySchedule) {
      if (item.info) {
        const t = item.info.teacher ? ` — ${escapeHtml(item.info.teacher)}` : '';
        text += `🔴 ${item.time}: <b>${escapeHtml(item.info.group)}</b> (${escapeHtml(item.info.subject)}${t})\n`;
      } else {
        text += `🟢 ${item.time}: <i>Bo'sh</i>\n`;
      }
    }
  }

  text += `\n<i>⚠️ Eslatma: Bu xona dars jadvali bo'yicha ko'rsatilmoqda, borishdan oldin yana bir bor tekshirib ko'ring.</i>`;
  return text;
}

function handleRoomCommand(msg, argText = '') {
  const chatId = msg.chat.id;
  const arg = (argText || '').trim();
  const { weekday, hhmm } = getTashkentTimeInfo();
  const activeDay = WEEKDAYS.includes(weekday) ? weekday : 'Monday';
  const { slot } = getActiveOrNextSlot(hhmm);
  const slotIdx = Math.max(0, TIME_SLOTS.indexOf(slot));

  if (arg) {
    const floorMatch = arg.match(/^([1-5])(?:-?\s*qavat)?$/i);
    if (floorMatch) {
      const fl = parseInt(floorMatch[1], 10);
      return bot.sendMessage(chatId, formatRoomsText(activeDay, slotIdx, fl, 'free'), {
        parse_mode: 'HTML',
        reply_markup: buildRoomKeyboard(activeDay, slotIdx, fl, 'free')
      });
    }

    if (/^\d{2,4}$/.test(arg) || /^library$/i.test(arg)) {
      const normalizedRoom = /^library$/i.test(arg) ? 'Library' : arg;
      return bot.sendMessage(chatId, formatSingleRoomInfo(normalizedRoom, activeDay), {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '🚪 Barcha bo‘sh xonalar', callback_data: `rm:${activeDay}:${slotIdx}:0:free` }]]
        }
      });
    }
  }

  return bot.sendMessage(chatId, formatRoomsText(activeDay, slotIdx, null, 'free'), {
    parse_mode: 'HTML',
    reply_markup: buildRoomKeyboard(activeDay, slotIdx, null, 'free')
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
  const input = (argText || '').trim();

  if (!input) {
    return bot.sendMessage(
      chatId,
      `📊 <b>GPA Kalkulyatori</b>\n\n` +
      `Har bir fan uchun <code>kredit:ball</code> ko'rinishida yozing:\n\n` +
      `<b>Misol (100 ballik tizim):</b>\n<code>/gpa 4:88, 6:76, 4:92, 2:85</code>\n\n` +
      `<b>Misol (5 ballik baho):</b>\n<code>/gpa 4:5, 6:4, 4:5</code>`,
      { parse_mode: 'HTML' }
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
      "⚠️ Format noto'g'ri. Misol: <code>/gpa 4:88, 6:76, 4:92</code>",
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

  let text = `📊 <b>GPA Hisoblash Natijasi</b>\n\n`;
  text += `• Fanlar soni: <b>${items.length} ta</b>\n`;
  text += `• Jami kredit: <b>${totalCredits}</b>\n`;
  if (avg100) text += `• O'rtacha foiz (100 ballik): <b>${avg100}%</b>\n`;
  text += `• <b>GPA (5.0 tizimda): ${avg5}</b>\n`;
  text += `• <b>GPA (4.0 tizimda): ${avg4}</b>`;

  bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
}

// ==================== POMODORO FOKUS TAYMERI (/fokus) ====================
const activeFocusTimers = new Map();

function handleFocusCommand(msg, argText = '') {
  const chatId = msg.chat.id;
  const arg = (argText || '').trim().toLowerCase();

  if (arg === 'stop' || arg === 'toxtat' || arg === "to'xta") {
    const existing = activeFocusTimers.get(chatId);
    if (!existing) {
      return bot.sendMessage(chatId, "ℹ️ Hozir faol fokus taymeri yo'q.");
    }
    clearTimeout(existing.timerId);
    activeFocusTimers.delete(chatId);
    return bot.sendMessage(chatId, "🛑 Fokus taymeri to'xtatildi.");
  }

  if (activeFocusTimers.has(chatId)) {
    return bot.sendMessage(
      chatId,
      "🍅 Sizda allaqachon fokus taymeri ishlamoqda! To'xtatish uchun: <code>/fokus stop</code>",
      { parse_mode: 'HTML' }
    );
  }

  let minutes = 25;
  if (arg) {
    const parsed = parseInt(arg, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > 90) {
      return bot.sendMessage(chatId, "⚠️ Daqiqani 1 dan 90 gacha kiriting. Misol: <code>/fokus 25</code>", { parse_mode: 'HTML' });
    }
    minutes = parsed;
  }

  const breakMins = minutes >= 20 ? 5 : 2;
  const timerId = setTimeout(() => {
    activeFocusTimers.delete(chatId);
    bot.sendMessage(
      chatId,
      `🔔 <b>Fokus vaqti tugadi (${minutes} daqiqa)!</b>\n\nAjoyib ish! Endi <b>${breakMins} daqiqa</b> tanaffus qiling (ko'zlarga dam bering, suv iching).`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    const breakId = setTimeout(() => {
      activeFocusTimers.delete(chatId);
      bot.sendMessage(
        chatId,
        "⚡ <b>Tanaffus tugadi!</b>\nYangi raundni boshlash uchun <code>/fokus</code> bosing.",
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }, breakMins * 60 * 1000);

    activeFocusTimers.set(chatId, { timerId: breakId });
  }, minutes * 60 * 1000);

  activeFocusTimers.set(chatId, { timerId });
  bot.sendMessage(
    chatId,
    `🍅 <b>Fokus taymeri boshlandi: ${minutes} daqiqa!</b>\n\nDiqqatni jamlang, vaqt tugaganda o'zim xabar beraman.\n<i>To'xtatish:</i> <code>/fokus stop</code>`,
    { parse_mode: 'HTML' }
  );
}

// ==================== FLASHCARD YODLASH KARTALARI (/karta) ====================
async function handleFlashcardCommand(msg, topicArg = '') {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const topic = (topicArg || '').trim();

  if (!topic) {
    return bot.sendMessage(
      chatId,
      `🃏 <b>Imtihon uchun Flashcard kartalari</b>\n\nMavzu nomini yozing, sizga yashirin javobli savol-javob kartalarini tuzib beraman:\n\n<b>Misollar:</b>\n<code>/karta Kvant fizikasi</code>\n<code>/karta Ingliz tili irregular verbs</code>\n<code>/karta Konstitutsiya asoslari</code>`,
      { parse_mode: 'HTML' }
    );
  }

  if (!checkRateLimit(userId, chatId)) return;
  bot.sendChatAction(chatId, 'typing');

  const prompt =
    `"${topic}" mavzusi bo'yicha imtihonga tayyorlanish uchun 5 ta eng muhim savol-javob (flashcard) tuzib ber. ` +
    `Faqat toza JSON massiv qaytar: [{"q": "Savol", "a": "Qisqa aniq javob"}]. ` +
    `LaTeX ishlatma (oddiy Unicode ishlat).`;

  try {
    const { reply } = await askGemini(
      [{ role: 'user', parts: [{ text: prompt }] }],
      "Siz o'zbek tilida imtihon kartochkalari tuzuvchi ustozsiz. Faqat toza JSON massiv qaytaring.",
      { responseMimeType: 'application/json', temperature: 0.5 }
    );

    const jsonMatch = reply.match(/\[[\s\S]*\]/);
    const cards = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
    if (!Array.isArray(cards) || cards.length === 0) throw new Error("Kartalar shakllanmadi.");

    let text = `🃏 <b>Flashcard: ${escapeHtml(topic)}</b>\n<i>Javobni ko'rish uchun qora chiziq ustiga bosing:</i>\n\n`;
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
    bot.sendMessage(chatId, "⚠️ Flashcard yaratishda xatolik yuz berdi. Qayta urinib ko'ring.");
  }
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
bot.onText(/^\/(start|help)(?:@\w+)?$/, (msg) => {
  if (!checkAuthOrReject(msg)) return;
  sendWelcome(msg);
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

// Inline tugmalar (Rejim + Tezkor amallar + Ovoz + Fayl eksport)
bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const chatId = query.message.chat.id;
  const userId = query.from?.id;

  if (!isAuthorized(userId)) {
    return bot.answerCallbackQuery(query.id, { text: "⛔ Bu shaxsiy bot!", show_alert: true });
  }

  // 0. Dars jadvali tugmalari (sch:...)
  if (data.startsWith('sch:')) {
    const parts = data.split(':');
    const action = parts[1];

    if (action === 'cats') {
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        "📅 <b>Yo'nalishingizni tanlang:</b>",
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: buildCategoryKeyboard()
        }
      );
    }

    if (action === 'c') {
      const catIdx = parseInt(parts[2], 10);
      const cat = SCHEDULE_CATEGORIES[catIdx];
      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(
        `🎓 <b>${cat ? cat.label : 'Guruhlar'}</b>\nGuruhingizni tanlang:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: buildGroupsInCategoryKeyboard(catIdx)
        }
      );
    }

    if (action === 'g') {
      const groupIdx = parseInt(parts[2], 10);
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id, { text: "Guruh topilmadi." });

      const existing = userSchedulePrefs.get(String(chatId)) || {};
      userSchedulePrefs.set(String(chatId), { groupIdx, notify: existing.notify !== false });
      saveSchedulePrefs();

      await bot.answerCallbackQuery(query.id, { text: `Tanlandi: ${groupName}` });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageText(formatDayScheduleText(groupName, weekday), {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildScheduleKeyboard(chatId, groupIdx, weekday)
      });
    }

    if (action === 'd') {
      const groupIdx = parseInt(parts[2], 10);
      const dayName = parts[3] || 'Monday';
      const groupName = GROUP_NAMES[groupIdx];
      if (!groupName) return bot.answerCallbackQuery(query.id, { text: "Guruh topilmadi." });

      await bot.answerCallbackQuery(query.id);
      return bot.editMessageText(formatDayScheduleText(groupName, dayName), {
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
      const nextNotify = existing.notify === false;
      userSchedulePrefs.set(String(chatId), { groupIdx, notify: nextNotify });
      saveSchedulePrefs();

      await bot.answerCallbackQuery(query.id, {
        text: nextNotify ? "🔔 07:30 eslatma yoqildi!" : "🔕 07:30 eslatma o'chirildi."
      });
      const { weekday } = getTashkentTimeInfo();
      return bot.editMessageReplyMarkup(buildScheduleKeyboard(chatId, groupIdx, weekday), {
        chat_id: chatId,
        message_id: query.message.message_id
      }).catch(() => {});
    }
    return;
  }

  // 0.1. Bo'sh / band xonalar tugmalari (rm:day:slotIdx:floor:viewMode)
  if (data.startsWith('rm:')) {
    const [, dayName, slotIdxStr, floorStr, viewMode = 'free'] = data.split(':');
    const slotIdx = parseInt(slotIdxStr, 10) || 0;
    const floorFilter = parseInt(floorStr, 10) || null;
    await bot.answerCallbackQuery(query.id);
    return bot.editMessageText(formatRoomsText(dayName, slotIdx, floorFilter, viewMode), {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: 'HTML',
      reply_markup: buildRoomKeyboard(dayName, slotIdx, floorFilter, viewMode)
    }).catch(() => {});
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

  // 2. Ovozda eshitish (TTS)
  if (data === 'quick:tts') {
    const rawContent = sentRawMessages.get(query.message.message_id) || query.message.text || '';
    if (!rawContent) {
      return bot.answerCallbackQuery(query.id, { text: "O'qish uchun matn topilmadi.", show_alert: true });
    }

    await bot.answerCallbackQuery(query.id, { text: "Ovoz tayyorlanmoqda..." });
    bot.sendChatAction(chatId, 'record_voice');

    try {
      const { buffer, modelName } = await synthesizeSpeech(rawContent);
      console.log(`[${chatId}] Ovozli javob yaratildi (${modelName})`);
      await bot.sendAudio(
        chatId,
        buffer,
        { caption: "🔊 Ovozli javob", title: "Gemini Ovoz" },
        { filename: 'gemini-ovoz.wav', contentType: 'audio/wav' }
      );
    } catch (err) {
      console.error("TTS xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Ovoz yaratishda xatolik: " + err.message);
    }
    return;
  }

  // 3. Fayl qilib yuklash (Word .doc yoki Matn .txt)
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

  // 4. Javob ostidagi AI tezkor amallar (Qisqartir / Batafsil / Tarjima)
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
    if (msg.text === '📅 Dars jadvali') {
      if (!checkAuthOrReject(msg)) return;
      return handleScheduleCommand(msg, '');
    }
    if (msg.text === "🚪 Bo'sh xona") {
      if (!checkAuthOrReject(msg)) return;
      return handleRoomCommand(msg, '');
    }
    if (msg.text === '🍅 Fokus') {
      if (!checkAuthOrReject(msg)) return;
      return handleFocusCommand(msg, '');
    }
    if (msg.text === '📊 GPA') {
      if (!checkAuthOrReject(msg)) return;
      return handleGpaCommand(msg, '');
    }
    if (msg.text === '🎭 Rejim tanlash') {
      if (!checkAuthOrReject(msg)) return;
      return sendModeSelector(chatId);
    }
    if (msg.text === '🧹 Yangi suhbat') {
      if (!checkAuthOrReject(msg)) return;
      return clearUserHistory(msg);
    }
    if (msg.text === '📝 Test (Viktorina)') {
      if (!checkAuthOrReject(msg)) return;
      return handleTestCommand(msg, '');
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
  if (!checkRateLimit(userId, chatId)) return;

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
