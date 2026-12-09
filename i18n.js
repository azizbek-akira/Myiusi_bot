const fs = require('fs');
const path = require('path');

const USER_LANGS_FILE = path.join(__dirname, 'user_languages.json');

function loadUserLangs() {
  try {
    if (fs.existsSync(USER_LANGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(USER_LANGS_FILE, 'utf8'));
      return new Map(Object.entries(raw));
    }
  } catch (err) {
    console.warn("user_languages.json o'qishda xato:", err.message);
  }
  return new Map();
}

const userLangs = loadUserLangs();
let langPersistHandler = null;

function setLangPersistHandler(fn) {
  langPersistHandler = typeof fn === 'function' ? fn : null;
}

function replaceAllLangs(obj) {
  if (!obj || typeof obj !== 'object') return;
  userLangs.clear();
  for (const [k, v] of Object.entries(obj)) userLangs.set(k, v);
  try {
    fs.writeFileSync(USER_LANGS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch {}
}

function saveUserLangs() {
  try {
    const obj = Object.fromEntries(userLangs.entries());
    fs.writeFileSync(USER_LANGS_FILE, JSON.stringify(obj, null, 2), 'utf8');
    if (langPersistHandler) langPersistHandler(obj);
  } catch (err) {
    console.warn("user_languages.json saqlashda xato:", err.message);
  }
}

function getLang(chatId) {
  const val = userLangs.get(String(chatId));
  if (val === 'ru' || val === 'uz_cyrl' || val === 'uz') return val;
  return 'uz';
}

function isRussian(lang) {
  return lang === 'ru';
}

function hasSelectedLang(chatId) {
  return userLangs.has(String(chatId));
}

function setLang(chatId, lang) {
  const normalized = (lang === 'ru' || lang === 'uz_cyrl') ? lang : 'uz';
  userLangs.set(String(chatId), normalized);
  saveUserLangs();
  return normalized;
}

function getLangStats() {
  const counts = { uz: 0, uz_cyrl: 0, ru: 0 };
  for (const val of userLangs.values()) {
    if (val === 'ru') counts.ru += 1;
    else if (val === 'uz_cyrl') counts.uz_cyrl += 1;
    else counts.uz += 1;
  }
  return counts;
}

// ==================== O'ZBEK LOTIN -> KIRILL TRANSLITERATSIYA ====================
const UZ_DIGRAPHS = [
  [/O['‘ʻʼ’`]/g, 'Ў'],
  [/o['‘ʻʼ’`]/g, 'ў'],
  [/G['‘ʻʼ’`]/g, 'Ғ'],
  [/g['‘ʻʼ’`]/g, 'ғ'],
  [/SH/g, 'Ш'],
  [/Sh/g, 'Ш'],
  [/sh/g, 'ш'],
  [/CH/g, 'Ч'],
  [/Ch/g, 'Ч'],
  [/ch/g, 'ч'],
  [/YO/g, 'Ё'],
  [/Yo/g, 'Ё'],
  [/yo/g, 'ё'],
  [/YU/g, 'Ю'],
  [/Yu/g, 'Ю'],
  [/yu/g, 'ю'],
  [/YA/g, 'Я'],
  [/Ya/g, 'Я'],
  [/ya/g, 'я'],
  [/TS/g, 'Ц'],
  [/Ts/g, 'Ц'],
  [/ts/g, 'ц']
];

const UZ_CHAR_MAP = {
  A: 'А', B: 'Б', D: 'Д', E: 'Е', F: 'Ф', G: 'Г', H: 'Ҳ', I: 'И',
  J: 'Ж', K: 'К', L: 'Л', M: 'М', N: 'Н', O: 'О', P: 'П', Q: 'Қ',
  R: 'Р', S: 'С', T: 'Т', U: 'У', V: 'В', X: 'Х', Y: 'Й', Z: 'З',
  a: 'а', b: 'б', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'ҳ', i: 'и',
  j: 'ж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'қ',
  r: 'р', s: 'с', t: 'т', u: 'у', v: 'в', x: 'х', y: 'й', z: 'з'
};

function latinWordToCyrillic(word) {
  let s = word;
  // Tutuq belgisi (o' va g' dan tashqari)
  for (const [re, rep] of UZ_DIGRAPHS) {
    s = s.replace(re, rep);
  }
  // So'z boshida E -> Э
  s = s.replace(/^E/, 'Э').replace(/^e/, 'э');
  // Unlilar orasida yoki undoshdan keyin tutuq belgisi -> ъ
  s = s.replace(/([A-Za-zА-Яа-яЎўҚқҒғҲҳ])['‘ʻʼ’`]([A-Za-zА-Яа-яЎўҚқҒғҲҳ])/g, '$1ъ$2');
  s = s.replace(/['‘ʻʼ’`]/g, '');

  let out = '';
  for (const ch of s) {
    out += UZ_CHAR_MAP[ch] || ch;
  }
  return out;
}

function toUzbekCyrillicHtml(input) {
  if (!input) return input;
  // HTML teglari (<...>), URL (https://...), /buyruqlar va @username larni o'zgartirmaymiz
  const tokenRegex = /(<[^>]+>|https?:\/\/\S+|\/[a-zA-Z0-9_]+|@[a-zA-Z0-9_]+|[A-Za-z]+(?:['‘ʻʼ’`][A-Za-z]+)*)/g;
  return String(input).replace(tokenRegex, (tok) => {
    if (
      tok.startsWith('<') ||
      tok.startsWith('http://') ||
      tok.startsWith('https://') ||
      tok.startsWith('/') ||
      tok.startsWith('@')
    ) {
      return tok;
    }
    // Katta harfli qisqartmalar va brend nomlarini (PDF, TXT, GPA, AI, IUSI, Node, WebApps...) saqlaymiz
    if (/^(PDF|TXT|GPA|AI|QR|HTML|EN|AR|ZH|RU|IT|IUSI|My|Node|js|WebApps|Word|Telegram|Gemini|Google|Wikipedia|Pomodoro|Flashcard|Quiz|Library|clear|stop)$/i.test(tok)) {
      return tok;
    }
    return latinWordToCyrillic(tok);
  });
}

function localizeText(lang, text) {
  if (lang === 'uz_cyrl') return toUzbekCyrillicHtml(text);
  return text;
}

function localizeMarkup(lang, markup) {
  if (!markup || lang !== 'uz_cyrl') return markup;
  if (markup.inline_keyboard) {
    return {
      ...markup,
      inline_keyboard: markup.inline_keyboard.map((row) =>
        row.map((btn) => ({ ...btn, text: toUzbekCyrillicHtml(btn.text) }))
      )
    };
  }
  if (markup.keyboard) {
    return {
      ...markup,
      keyboard: markup.keyboard.map((row) =>
        row.map((txt) => toUzbekCyrillicHtml(txt))
      )
    };
  }
  return markup;
}

const BASE_RULES = {
  uz:
    "\n\nQat'iy qoidalar:\n" +
    "1. Faqat foydalanuvchi yozgan tilda (asosan o'zbek tilida, imlo xatolarsiz) javob bering.\n" +
    "2. Hech qachon javob oxirida yoki o'rtasida boshqa tilga yoki aloqasiz mavzularga o'tib ketmang.\n" +
    "3. Telegram LaTeX formatini qo'llab-quvvatlamaydi! Shu sababli HECH QACHON '$', '$$', '\\frac', '\\text', '\\cdot', '\\sqrt' kabi LaTeX kodlarini ishlatmang. " +
    "Buning o'rniga oddiy Unicode belgilaridan foydalaning (masalan: P₁ · V₁ = P₂ · V₂, V₁ / T₁ = V₂ / T₂, T = t°C + 273, x², √x, ±, ≈).\n" +
    "4. Javob tugashi bilan darhol to'xtang.",
  uz_cyrl:
    "\n\nҚатъий қоидалар:\n" +
    "1. Фақат ўзбек тилида КИРИЛЛ алифбосида (Ўзбек кирилл ёзувида, имло хатоларсиз) жавоб беринг.\n" +
    "2. Ҳеч қачон жавоб охирида ёки ўртасида бошқа тилга ёки алоқасиз мавзуларга ўтиб кетманг.\n" +
    "3. Telegram LaTeX форматини қўллаб-қувватламайди! Шу сабабли ҲЕЧ ҚАЧОН '$', '$$', '\\frac', '\\text', '\\cdot', '\\sqrt' каби LaTeX кодларини ишлатманг. " +
    "Бунинг ўрнига оддий Unicode белгиларидан фойдаланинг (масалан: P₁ · V₁ = P₂ · V₂, V₁ / T₁ = V₂ / T₂, T = t°C + 273, x², √x, ±, ≈).\n" +
    "4. Жавоб тугаши билан дарҳол тўхтанг.",
  ru:
    "\n\nСтрогие правила:\n" +
    "1. Отвечайте на русском языке (грамотно и понятно), если пользователь явно не просит другой язык.\n" +
    "2. Никогда не переключайтесь в середине или в конце ответа на другой язык или посторонние темы.\n" +
    "3. Telegram не поддерживает LaTeX! Поэтому НИКОГДА не используйте '$', '$$', '\\frac', '\\text', '\\cdot', '\\sqrt'. " +
    "Используйте обычные символы Unicode (например: P₁ · V₁ = P₂ · V₂, V₁ / T₁ = V₂ / T₂, T = t°C + 273, x², √x, ±, ≈).\n" +
    "4. Как только ответ завершён — сразу остановитесь."
};

const MODES_BY_LANG = {
  uz: {
    assistant: {
      label: "🤖 Oddiy yordamchi",
      prompt: "Siz Telegramdagi aqlli, samimiy va universal AI yordamchisiz. Aniq, lo'nda va foydali javob bering." + BASE_RULES.uz
    },
    teacher: {
      label: "👨‍🏫 O'qituvchi / Repetitor",
      prompt: "Siz tajribali va sabrli o'qituvchi-repetitorsiz. Mavzularni sodda tilda, qadamma-qadam, hayotiy misollar va formulalar bilan tushuntiring." + BASE_RULES.uz
    },
    developer: {
      label: "💻 Dasturchi",
      prompt: "Siz katta tajribaga ega Senior dasturchisiz. Toza kod yozing, xatolarni aniq ko'rsating va eng yaxshi amaliyotlarni tushuntiring." + BASE_RULES.uz
    },
    translator: {
      label: "🌐 Tarjimon",
      prompt: "Siz professional tarjimonsiz. Foydalanuvchi yuborgan matnni ma'nosini buzmasdan, tabiiy va adabiy tarzda tarjima qiling." + BASE_RULES.uz
    }
  },
  uz_cyrl: {
    assistant: {
      label: "🤖 Оддий ёрдамчи",
      prompt: "Сиз Telegramдаги ақлли, самимий ва универсал AI ёрдамчисиз. Аниқ, лўнда ва фойдали жавоб беринг." + BASE_RULES.uz_cyrl
    },
    teacher: {
      label: "👨‍🏫 Ўқитувчи / Репетитор",
      prompt: "Сиз тажрибали ва сабрли ўқитувчи-репетиторсиз. Мавзуларни содда тилда, қадамма-қадам, ҳаётий мисоллар ва формулалар билан тушунтиринг." + BASE_RULES.uz_cyrl
    },
    developer: {
      label: "💻 Дастурчи",
      prompt: "Сиз катта тажрибага эга Senior дастурчисиз. Тоза код ёзинг, хатоларни аниқ кўрсатинг ва энг яхши амалиётларни тушунтиринг." + BASE_RULES.uz_cyrl
    },
    translator: {
      label: "🌐 Таржимон",
      prompt: "Сиз профессионал таржимонсиз. Фойдаланувчи юборган матнни маъносини бузмасдан, табиий ва адабий тарзда таржима қилинг." + BASE_RULES.uz_cyrl
    }
  },
  ru: {
    assistant: {
      label: "🤖 Обычный помощник",
      prompt: "Вы — умный, дружелюбный и универсальный ИИ-помощник в Telegram для студентов. Отвечайте чётко, кратко и по делу." + BASE_RULES.ru
    },
    teacher: {
      label: "👨‍🏫 Преподаватель / Репетитор",
      prompt: "Вы — опытный и терпеливый преподаватель-репетитор. Объясняйте темы простым языком, шаг за шагом, с жизненными примерами и формулами." + BASE_RULES.ru
    },
    developer: {
      label: "💻 Программист",
      prompt: "Вы — опытный Senior-разработчик. Пишите чистый код, точно указывайте на ошибки и объясняйте лучшие практики." + BASE_RULES.ru
    },
    translator: {
      label: "🌐 Переводчик",
      prompt: "Вы — профессиональный переводчик. Переводите текст точно и естественно, сохраняя смысл и стиль." + BASE_RULES.ru
    }
  }
};

const MAIN_KEYBOARDS = {
  uz: {
    keyboard: [
      ['📅 Dars jadvali', '⚡ Hozirgi dars'],
      ['🚪 Xonalar', '👨‍🏫 Ustoz'],
      ['🎭 Rejim tanlash', '📝 Test (Viktorina)'],
      ['🍅 Fokus', '📊 GPA', '⚙️ Sozlamalar'],
      ['🧹 Yangi suhbat', '🌐 Til / Язык', 'ℹ️ Yordam']
    ],
    resize_keyboard: true
  },
  uz_cyrl: {
    keyboard: [
      ['📅 Дарс жадвали', '⚡ Ҳозирги дарс'],
      ['🚪 Хоналар', '👨‍🏫 Устоз'],
      ['🎭 Режим танлаш', '📝 Тест (Викторина)'],
      ['🍅 Фокус', '📊 GPA', '⚙️ Созламалар'],
      ['🧹 Янги суҳбат', '🌐 Til / Язык', 'ℹ️ Ёрдам']
    ],
    resize_keyboard: true
  },
  ru: {
    keyboard: [
      ['📅 Расписание', '⚡ Текущая пара'],
      ['🚪 Кабинеты', '👨‍🏫 Преподаватель'],
      ['🎭 Режим ИИ', '📝 Тест (Викторина)'],
      ['🍅 Фокус', '📊 GPA', '⚙️ Настройки'],
      ['🧹 Новый чат', '🌐 Til / Язык', 'ℹ️ Помощь']
    ],
    resize_keyboard: true
  }
};

function getQuickActionMarkup(lang = 'uz') {
  if (lang === 'ru') {
    return {
      inline_keyboard: [
        [
          { text: '📝 Короче', callback_data: 'quick:shorten' },
          { text: '🔍 Подробнее', callback_data: 'quick:detail' }
        ],
        [
          { text: '🇬🇧 На английский', callback_data: 'quick:en' },
          { text: '🇺🇿 На узбекский', callback_data: 'quick:uz' }
        ],
        [
          { text: '🔊 Озвучить', callback_data: 'quick:tts' },
          { text: '📥 Word (.doc)', callback_data: 'quick:export_doc' },
          { text: '📄 .txt', callback_data: 'quick:export_txt' }
        ]
      ]
    };
  }
  const base = {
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
  return localizeMarkup(lang, base);
}

function getStudyActionMarkup(lang = 'uz') {
  if (lang === 'ru') {
    return {
      inline_keyboard: [
        [
          { text: '📌 Краткий конспект', callback_data: 'study:summary' },
          { text: '🃏 Карточки', callback_data: 'study:cards' },
          { text: '📝 Создать тест', callback_data: 'study:quiz' }
        ],
        [
          { text: '🔍 Подробнее', callback_data: 'quick:detail' },
          { text: '🔊 Озвучить', callback_data: 'quick:tts' }
        ],
        [
          { text: '📥 Word (.doc)', callback_data: 'quick:export_doc' },
          { text: '📄 .txt', callback_data: 'quick:export_txt' }
        ]
      ]
    };
  }
  const base = {
    inline_keyboard: [
      [
        { text: '📌 Qisqa konspekt', callback_data: 'study:summary' },
        { text: '🃏 Flashcard', callback_data: 'study:cards' },
        { text: '📝 Test tuzish', callback_data: 'study:quiz' }
      ],
      [
        { text: '🔍 Batafsilroq', callback_data: 'quick:detail' },
        { text: '🔊 Ovozda eshitish', callback_data: 'quick:tts' }
      ],
      [
        { text: '📥 Word (.doc)', callback_data: 'quick:export_doc' },
        { text: '📄 .txt', callback_data: 'quick:export_txt' }
      ]
    ]
  };
  return localizeMarkup(lang, base);
}

const QUICK_PROMPTS_BY_LANG = {
  uz: {
    shorten: "Oxirgi javobingni eng muhim nuqtalarini qoldirib, qisqa va lo'nda qilib qayta yoz.",
    detail: "Oxirgi javobingni yanada batafsilroq, misollar va tushuntirishlar bilan yozib ber.",
    en: "Oxirgi javobingni tabiiy va adabiy ingliz tiliga tarjima qilib ber.",
    ru: "Oxirgi javobingni tabiiy va adabiy rus tiliga tarjima qilib ber."
  },
  uz_cyrl: {
    shorten: "Охирги жавобингни энг муҳим нуқталарини қолдириб, қисқа ва лўнда қилиб қайта ёз (кириллда).",
    detail: "Охирги жавобингни янада батафсилроқ, мисоллар ва тушунтиришлар билан ёзиб бер (кириллда).",
    en: "Охирги жавобингни табиий ва адабий инглиз тилига таржима қилиб бер.",
    ru: "Охирги жавобингни табиий ва адабий рус тилига таржима қилиб бер."
  },
  ru: {
    shorten: "Перепиши свой последний ответ кратко и по сути, оставив только самые важные моменты.",
    detail: "Распиши свой последний ответ подробнее, с примерами и детальными пояснениями.",
    en: "Переведи свой последний ответ на естественный и грамотный английский язык.",
    uz: "Переведи свой последний ответ на естественный и грамотный узбекский язык."
  }
};

const DAY_LABELS = {
  uz: {
    Monday: 'Dushanba',
    Tuesday: 'Seshanba',
    Wednesday: 'Chorshanba',
    Thursday: 'Payshanba',
    Friday: 'Juma',
    Saturday: 'Shanba',
    Sunday: 'Yakshanba'
  },
  uz_cyrl: {
    Monday: 'Душанба',
    Tuesday: 'Сешанба',
    Wednesday: 'Чоршанба',
    Thursday: 'Пайшанба',
    Friday: 'Жума',
    Saturday: 'Шанба',
    Sunday: 'Якшанба'
  },
  ru: {
    Monday: 'Понедельник',
    Tuesday: 'Вторник',
    Wednesday: 'Среда',
    Thursday: 'Четверг',
    Friday: 'Пятница',
    Saturday: 'Суббота',
    Sunday: 'Воскресенье'
  }
};

const DAY_SHORT = {
  uz: { Monday: 'Du', Tuesday: 'Se', Wednesday: 'Cho', Thursday: 'Pa', Friday: 'Ju' },
  uz_cyrl: { Monday: 'Ду', Tuesday: 'Се', Wednesday: 'Чо', Thursday: 'Па', Friday: 'Жу' },
  ru: { Monday: 'Пн', Tuesday: 'Вт', Wednesday: 'Ср', Thursday: 'Чт', Friday: 'Пт' }
};

const FLOOR_INFO = {
  uz: {
    1: 'Dars xonalari va Rektorat',
    2: 'Dars xonalari va Atrium',
    3: 'Faqat dars xonalari',
    4: 'Faqat dars xonalari',
    5: 'Faqat dars xonalari'
  },
  uz_cyrl: {
    1: 'Дарс хоналари ва Ректорат',
    2: 'Дарс хоналари ва Атриум',
    3: 'Фақат дарс хоналари',
    4: 'Фақат дарс хоналари',
    5: 'Фақат дарс хоналари'
  },
  ru: {
    1: 'Учебные аудитории и Ректорат',
    2: 'Учебные аудитории и Атриум',
    3: 'Только учебные аудитории',
    4: 'Только учебные аудитории',
    5: 'Только учебные аудитории'
  }
};

const STRINGS = {
  uz: {
    no_access: "⛔ Kechirasiz, bu shaxsiy bot. Sizda ruxsat yo'q.",
    lang_saved: "✅ Til tanlandi: 🇺🇿 O'zbek tili (Lotin)",
    cleared: "🧹 Suhbat tarixi tozalandi. Yangi mavzudan boshlaymiz!",
    mode_select: "🎭 <b>Rejimni tanlang:</b>\nHozirgi rejim:",
    mode_updated: "🎭 <b>Faol rejim yangilandi:</b>"
  },
  uz_cyrl: {
    no_access: "⛔ Кечирасиз, бу шахсий бот. Сизда рухсат йўқ.",
    lang_saved: "✅ Тил танланди: 🇺🇿 Ўзбек тили (Кирилл)",
    cleared: "🧹 Суҳбат тарихи тозаланди. Янги мавзудан бошлаймиз!",
    mode_select: "🎭 <b>Режимни танланг:</b>\nҲозирги режим:",
    mode_updated: "🎭 <b>Фаол режим янгиланди:</b>"
  },
  ru: {
    no_access: "⛔ Извините, это приватный бот. У вас нет доступа.",
    lang_saved: "✅ Язык выбран: 🇷🇺 Русский язык",
    cleared: "🧹 История диалога очищена. Начнём с новой темы!",
    mode_select: "🎭 <b>Выберите режим:</b>\nТекущий режим:",
    mode_updated: "🎭 <b>Активный режим обновлён:</b>"
  }
};

function tr(lang, key, vars = {}) {
  const dict = STRINGS[lang] || STRINGS.uz;
  let str = dict[key] || STRINGS.uz[key] || key;
  for (const [k, v] of Object.entries(vars)) {
    str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
  }
  return str;
}

module.exports = {
  getLang,
  isRussian,
  hasSelectedLang,
  setLang,
  setLangPersistHandler,
  replaceAllLangs,
  getLangStats,
  toUzbekCyrillicHtml,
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
};
