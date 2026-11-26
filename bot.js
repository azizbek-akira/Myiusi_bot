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

const bot = new TelegramBot(token, { polling: true });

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

// Har bir foydalanuvchi uchun suhbat tarixi va faol rejim
const chatHistories = new Map();
const chatModes = new Map();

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

console.log("======================================");
console.log("🤖 Gemini Telegram Super-Bot ishga tushdi!");
console.log("Asosiy model:", MODELS[0]);
console.log("Qo'llab-quvvatlanadi: Matn, Rasm, Ovoz, PDF/TXT, /mode");
console.log("======================================");

// Telegram chap tomondagi Menu tugmasini sozlash
bot.setMyCommands([
  { command: 'mode', description: "🎭 Rejimni tanlash (O'qituvchi, Dasturchi...)" },
  { command: 'clear', description: '🧹 Suhbat tarixini tozalash' },
  { command: 'help', description: "ℹ️ Yordam va qo'llanma" },
  { command: 'start', description: '🚀 Botni qayta ishga tushirish' }
]).catch((err) => console.warn("Menu sozlashda ogohlantirish:", err.message));

// Pastki doimiy tezkor tugmalar
const MAIN_KEYBOARD = {
  keyboard: [
    ['🎭 Rejim tanlash', '🧹 Yangi suhbat'],
    ['ℹ️ Yordam']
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

async function sendFormattedMessage(chatId, text, withActions = true) {
  const chunks = [];
  for (let i = 0; i < text.length; i += 3800) {
    chunks.push(text.substring(i, i + 3800));
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isLast = i === chunks.length - 1;
    const htmlChunk = markdownToTelegramHtml(chunk);
    const extraOptions = isLast && withActions ? { reply_markup: QUICK_ACTION_MARKUP } : {};

    try {
      await bot.sendMessage(chatId, htmlChunk, { parse_mode: 'HTML', ...extraOptions });
    } catch {
      const cleanPlain = chunk.replace(/\*\*/g, '');
      await bot.sendMessage(chatId, cleanPlain, extraOptions);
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

function sendWelcome(chatId, firstName) {
  const currentMode = MODES[getMode(chatId)].label;

  const welcomeText =
`<b>Salom, ${firstName}! 👋</b>

Men Google Gemini AI asosidagi ko'p funksiyali yordamchingizman.

<b>Nimalar qila olaman:</b>
• 💬 Istalgan savolga javob beraman
• 🖼 <b>Rasm tahlili:</b> rasm yuboring (masala, matn, skrinshot) — o'qib tushuntiraman
• 🎙 <b>Ovozli xabar:</b> ovozli xabar yuboring — eshitib javob qaytaraman
• 📄 <b>Fayllar:</b> PDF, TXT, kod fayllarni yuboring — o'qib tahlil qilaman
• 🎭 <b>Rejimlar (/mode):</b> O'qituvchi, Dasturchi, Tarjimon rollari
• ⚡ <b>Tezkor tugmalar:</b> har bir javob ostida Qisqartir / Batafsil / Tarjima tugmalari bor

<b>Hozirgi rejim:</b> ${currentMode}`;

  bot.sendMessage(chatId, welcomeText, { parse_mode: 'HTML', reply_markup: MAIN_KEYBOARD });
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

function clearUserHistory(chatId) {
  chatHistories.delete(chatId);
  bot.sendMessage(chatId, "🧹 Suhbat tarixi tozalandi. Yangi mavzudan boshlaymiz!", { reply_markup: MAIN_KEYBOARD });
}

// /start va /help
bot.onText(/\/(start|help)/, (msg) => {
  sendWelcome(msg.chat.id, msg.from.first_name || "Do'stim");
});

// /clear
bot.onText(/\/clear/, (msg) => {
  clearUserHistory(msg.chat.id);
});

// /mode (Inline tugmalar)
bot.onText(/\/mode/, (msg) => {
  sendModeSelector(msg.chat.id);
});

bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const chatId = query.message.chat.id;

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

  // 2. Javob ostidagi tezkor amallar (Qisqartir / Batafsil / Tarjima)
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

    const modeKey = getMode(chatId);
    const systemPrompt = (action === 'en' || action === 'ru') ? MODES.translator.prompt : MODES[modeKey].prompt;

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

// Asosiy xabarlar (Matn, Rasm, Ovoz, Audio, Hujjat)
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;

  // Komandalarni o'tkazib yuboramiz
  if (msg.text && msg.text.startsWith('/')) return;

  const modeKey = getMode(chatId);
  const systemPrompt = MODES[modeKey].prompt;

  // 1. RASM (Photo)
  if (msg.photo && msg.photo.length > 0) {
    bot.sendChatAction(chatId, 'typing');
    const bestPhoto = msg.photo[msg.photo.length - 1];
    const caption = (msg.caption || '').trim() || "Ushbu rasmni diqqat bilan tahlil qilib, nima borligini batafsil tushuntirib ber (agar masala yoki matn bo'lsa, yechib/o'qib ber).";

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
      await sendFormattedMessage(chatId, reply);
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
    const promptText = (msg.caption || '').trim() || "Ushbu ovozli xabarni diqqat bilan tingla, unda aytilgan savol yoki topshiriqqa to'liq javob ber.";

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
      await sendFormattedMessage(chatId, reply);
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

    const promptText = (msg.caption || '').trim() || `Ushbu "${fileName}" faylini o'qib, mazmunini qisqacha va tushunarli tahlil qilib ber.`;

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
      await sendFormattedMessage(chatId, reply);
    } catch (err) {
      console.error("Hujjat xatosi:", err.message);
      bot.sendMessage(chatId, "⚠️ Hujjatni o'qishda xatolik: " + err.message);
    }
    return;
  }

  // 4. ODDIY MATNLI XABAR VA PASTKI TUGMALAR
  if (!msg.text) return;

  if (msg.text === '🎭 Rejim tanlash') return sendModeSelector(chatId);
  if (msg.text === '🧹 Yangi suhbat') return clearUserHistory(chatId);
  if (msg.text === 'ℹ️ Yordam') return sendWelcome(chatId, msg.from.first_name || "Do'stim");

  bot.sendChatAction(chatId, 'typing');
  const userText = msg.text;
  const history = [...getHistory(chatId), { role: 'user', parts: [{ text: userText }] }];

  try {
    const { reply, modelName } = await askGemini(history, systemPrompt);
    console.log(`[${chatId}] Javob berildi (${modelName}, rejim: ${modeKey})`);

    pushHistory(chatId, 'user', userText);
    pushHistory(chatId, 'model', reply);
    await sendFormattedMessage(chatId, reply);
  } catch (error) {
    console.error("Xatolik:", error.message);
    bot.sendMessage(chatId, "⚠️ Xatolik yuz berdi: " + error.message);
  }
});
