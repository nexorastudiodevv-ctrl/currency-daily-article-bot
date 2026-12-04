const sharp = require('sharp');

const CONFIG = {
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
  TIMEZONE: 'Africa/Cairo',
  DAILY_PUBLISH_HOUR: 9,
  DAILY_PUBLISH_MINUTE: 0,
  REQUEST_TIMEOUT_MS: 15000,
  POLL_TIMEOUT_SEC: 25,
  PREFERRED_MODELS: [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3-32b',
    'meta-llama/llama-4-scout-17b-16e-instruct'
  ],
  CURRENCIES: [
    { code: 'USD', nameAr: 'دولار أمريكي', group: 'main' },
    { code: 'EUR', nameAr: 'يورو', group: 'main' },
    { code: 'GBP', nameAr: 'جنيه إسترليني', group: 'main' },
    { code: 'SAR', nameAr: 'ريال سعودي', group: 'arab' },
    { code: 'AED', nameAr: 'درهم إماراتي', group: 'arab' },
    { code: 'KWD', nameAr: 'دينار كويتي', group: 'arab' },
    { code: 'QAR', nameAr: 'ريال قطري', group: 'arab' },
    { code: 'JOD', nameAr: 'دينار أردني', group: 'arab' },
    { code: 'BHD', nameAr: 'دينار بحريني', group: 'arab' },
    { code: 'OMR', nameAr: 'ريال عماني', group: 'arab' },
    { code: 'JPY', nameAr: 'ين ياباني', group: 'main' },
    { code: 'CNY', nameAr: 'يوان صيني', group: 'main' },
    { code: 'TRY', nameAr: 'ليرة تركية', group: 'main' },
    { code: 'INR', nameAr: 'روبية هندية', group: 'main' }
  ]
};

const CARD_FONT = 'Amiri, Noto Sans Arabic, DejaVu Sans, sans-serif';
const RIGHT = 1160;
const LEFT = 120;
const START_BUTTON_TEXT = 'ابدا';

let isPublishing = false;
let lastScheduledPublishDateKey = '';

function telegramApiUrl(method) {
  const token = String(CONFIG.TELEGRAM_BOT_TOKEN || '').trim();
  return 'https://api.telegram.org/bot' + token + '/' + method;
}

function validateEnvironment() {
  const missing = ['GROQ_API_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'].filter(
    (key) => !CONFIG[key] || !CONFIG[key].trim()
  );
  if (missing.length > 0) {
    throw new Error(`متغيرات البيئة التالية مفقودة: ${missing.join(', ')}`);
  }
}

async function fetchWithRetry(url, options = {}, retries = 2, timeoutMs = CONFIG.REQUEST_TIMEOUT_MS) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return response;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        return response;
      }
      if (attempt === retries) return response;
    } catch (err) {
      if (attempt === retries) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
}

function formatDateLabel(rawDate) {
  const d = new Date(rawDate || Date.now());
  if (Number.isNaN(d.getTime())) return 'FX DAILY';
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: CONFIG.TIMEZONE
  }).toUpperCase();
}

function getCairoDateAndTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CONFIG.TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }

  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour),
    minute: Number(map.minute)
  };
}

function formatEgpValue(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return '--';
  if (n < 1) return `${n.toFixed(3)} ج.م`;
  return `${n.toFixed(2)} ج.م`;
}

async function fetchCurrenciesToEgp() {
  let ratesMap = null;
  let sourceName = 'Open Exchange Rates';
  let sourceUrl = 'https://open.er-api.com/v6/latest/EGP';
  let dateStr = new Date().toISOString();

  try {
    const res = await fetchWithRetry('https://open.er-api.com/v6/latest/EGP', {
      headers: { 'Accept': 'application/json' }
    });
    if (res?.ok) {
      const data = await res.json();
      if (data?.rates && typeof data.rates === 'object') {
        ratesMap = data.rates;
        dateStr = data.time_last_update_utc || dateStr;
      }
    }
  } catch (err) {
    console.warn(`تعذر الاتصال بالمصدر الأول للعملات (${err.message})`);
  }

  if (!ratesMap) {
    try {
      const altRes = await fetchWithRetry('https://api.exchangerate-api.com/v4/latest/EGP', {
        headers: { 'Accept': 'application/json' }
      });
      if (altRes?.ok) {
        const altData = await altRes.json();
        if (altData?.rates && typeof altData.rates === 'object') {
          ratesMap = altData.rates;
          sourceName = 'ExchangeRate-API';
          sourceUrl = 'https://api.exchangerate-api.com/v4/latest/EGP';
        }
      }
    } catch (err) {
      console.warn(`تعذر الاتصال بالمصدر الثاني للعملات (${err.message})`);
    }
  }

  if (!ratesMap) {
    return {
      available: false,
      source: null,
      sourceUrl: null,
      date: dateStr,
      dateLabel: formatDateLabel(dateStr),
      items: CONFIG.CURRENCIES.map((c) => ({
        ...c,
        egp: null,
        egpText: '--'
      }))
    };
  }

  const items = CONFIG.CURRENCIES.map((c) => {
    const perEgp = Number(ratesMap[c.code]);
    const egpValue = perEgp > 0 ? 1 / perEgp : null;
    return {
      ...c,
      egp: egpValue,
      egpText: formatEgpValue(egpValue)
    };
  });

  return {
    available: true,
    source: sourceName,
    sourceUrl,
    date: dateStr,
    dateLabel: formatDateLabel(dateStr),
    items
  };
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapText(text, maxChars, maxLines) {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let current = '';
  for (const w of words) {
    const next = current ? `${current} ${w}` : w;
    if (next.length > maxChars && current) {
      lines.push(current);
      current = w;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const cut = lines.slice(0, maxLines);
    cut[maxLines - 1] = cut[maxLines - 1].replace(/[\s.,،:؛]*$/, '') + '…';
    return cut;
  }
  return lines;
}

function arText(x, y, size, fill, content, opts = {}) {
  const anchor = opts.anchor || 'end';
  const weight = opts.weight || 'bold';
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${CARD_FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(content)}</text>`;
}

function svgShell(fx, inner, subtitle = 'سهم الذهب للعملات | الجنيه المصري') {
  return [
    `<svg width="1280" height="720" viewBox="0 0 1280 720" xmlns="http://www.w3.org/2000/svg">`,
    `<defs>`,
    `<linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#090D16"/><stop offset="55%" stop-color="#111827"/><stop offset="100%" stop-color="#1E293B"/></linearGradient>`,
    `<linearGradient id="gold" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#FEF08A"/><stop offset="50%" stop-color="#F59E0B"/><stop offset="100%" stop-color="#D97706"/></linearGradient>`,
    `<radialGradient id="glow" cx="15%" cy="85%" r="60%"><stop offset="0%" stop-color="#F59E0B" stop-opacity="0.18"/><stop offset="100%" stop-color="#F59E0B" stop-opacity="0"/></radialGradient>`,
    `</defs>`,
    `<rect width="1280" height="720" fill="url(#bg)"/>`,
    `<rect width="1280" height="720" fill="url(#glow)"/>`,
    `<rect x="40" y="40" width="1200" height="640" rx="28" fill="#0F172A" fill-opacity="0.85" stroke="#F59E0B" stroke-opacity="0.4" stroke-width="2"/>`,
    `<rect x="1174" y="84" width="10" height="40" rx="5" fill="url(#gold)"/>`,
    arText(1156, 113, 26, '#F8FAFC', subtitle),
    arText(LEFT, 113, 22, '#94A3B8', fx.dateLabel, { anchor: 'start' }),
    `<line x1="84" y1="146" x2="1196" y2="146" stroke="#F59E0B" stroke-opacity="0.25" stroke-width="1.5"/>`,
    inner,
    arText(640, 652, 20, '#FDE047', '@sahm_elzahab', { anchor: 'middle' }),
    `</svg>`
  ].join('\n');
}

function buildCoverSvg(fx, insights) {
  const usd = fx.items.find((i) => i.code === 'USD');
  const sar = fx.items.find((i) => i.code === 'SAR');
  const eur = fx.items.find((i) => i.code === 'EUR');

  const lines = wrapText(insights.headline, 34, 3);
  let inner = arText(RIGHT, 202, 24, '#F59E0B', 'تقرير أسعار العملات مقابل الجنيه المصري');
  lines.forEach((line, i) => {
    inner += arText(RIGHT, 272 + i * 70, 56, '#F8FAFC', line);
  });

  const summary = [
    { label: 'دولار (USD)', val: usd?.egpText || '--' },
    { label: 'ريال سعودي (SAR)', val: sar?.egpText || '--' },
    { label: 'يورو (EUR)', val: eur?.egpText || '--' }
  ];

  summary.forEach((box, idx) => {
    const x = 840 - idx * 380;
    inner += `<rect x="${x}" y="475" width="356" height="135" rx="18" fill="#1E293B" stroke="#F59E0B" stroke-opacity="0.35" stroke-width="1.5"/>`;
    inner += arText(x + 330, 520, 22, '#94A3B8', box.label);
    inner += arText(x + 330, 578, 40, '#FDE047', box.val);
  });

  return svgShell(fx, inner);
}

function renderCurrencyGrid(fx, list, title) {
  let inner = arText(RIGHT, 196, 36, '#F59E0B', title);
  const cols = 2;
  const cardW = 505;
  const cardH = 68;
  const gapY = 14;
  const startTop = 220;

  list.slice(0, 8).forEach((item, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = col === 0 ? RIGHT - cardW : LEFT;
    const y = startTop + row * (cardH + gapY);

    inner += `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="14" fill="#1E293B" stroke="#F59E0B" stroke-opacity="0.25" stroke-width="1.5"/>`;
    inner += arText(x + cardW - 22, y + 43, 25, '#F8FAFC', `${item.nameAr} (${item.code})`);
    inner += arText(x + 22, y + 43, 26, '#FDE047', item.egpText, { anchor: 'start' });
  });

  return svgShell(fx, inner);
}

function buildMainCurrenciesSvg(fx) {
  const mainList = fx.items.filter((i) => i.group === 'main');
  return renderCurrencyGrid(fx, mainList, 'العملات العالمية والأساسية مقابل الجنيه');
}

function buildArabCurrenciesSvg(fx) {
  const arabList = fx.items.filter((i) => i.group === 'arab');
  return renderCurrencyGrid(fx, arabList, 'العملات العربية مقابل الجنيه المصري');
}

function buildPointsSvg(fx, insights) {
  let inner = arText(RIGHT, 202, 42, '#F59E0B', 'أبرز نقاط تحليل العملات');
  const points = insights.points.slice(0, 4);
  points.forEach((p, i) => {
    const y = 235 + i * 98;
    inner += `<rect x="${LEFT}" y="${y}" width="${RIGHT - LEFT}" height="82" rx="16" fill="#1E293B" stroke="#F59E0B" stroke-opacity="0.25" stroke-width="1.5"/>`;
    inner += `<circle cx="${RIGHT - 44}" cy="${y + 41}" r="24" fill="url(#gold)"/>`;
    inner += `<text x="${RIGHT - 44}" y="${y + 51}" text-anchor="middle" font-family="${CARD_FONT}" font-size="28" font-weight="bold" fill="#0F172A">${i + 1}</text>`;
    const lines = wrapText(p, 62, 2);
    const size = lines.length > 1 ? 26 : 30;
    const base = lines.length > 1 ? y + 34 : y + 51;
    lines.forEach((line, li) => {
      inner += arText(RIGHT - 90, base + li * 34, size, '#F8FAFC', line, { weight: 'normal' });
    });
  });
  return svgShell(fx, inner);
}

async function createCurrencyImages(fx, insights) {
  const svgs = [
    buildCoverSvg(fx, insights),
    buildMainCurrenciesSvg(fx),
    buildArabCurrenciesSvg(fx),
    buildPointsSvg(fx, insights)
  ];
  return Promise.all(svgs.map((s) => sharp(Buffer.from(s)).png().toBuffer()));
}

function isNonChatModel(modelId) {
  const lower = modelId.toLowerCase();
  return ['whisper', 'orpheus', 'tts', 'guard', 'safeguard', 'embed'].some((kw) => lower.includes(kw));
}

async function resolveGroqModelCandidates() {
  const candidates = [];
  try {
    const res = await fetchWithRetry('https://api.groq.com/openai/v1/models', {
      headers: {
        'Authorization': `Bearer ${CONFIG.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      }
    }, 1);
    if (res?.ok) {
      const data = await res.json();
      const allModels = (data.data || []).map((m) => m.id).filter((id) => !isNonChatModel(id));
      const availableSet = new Set(allModels);
      for (const m of CONFIG.PREFERRED_MODELS) {
        if (availableSet.has(m) && !candidates.includes(m)) candidates.push(m);
      }
      for (const id of allModels) {
        if (!candidates.includes(id)) candidates.push(id);
      }
    }
  } catch (err) {
    console.warn(`تعذر جلب قائمة نماذج Groq: ${err.message}`);
  }
  for (const fallback of ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  return candidates;
}

function sanitizeTelegramHtml(text) {
  let cleaned = text.trim()
    .replace(/\*\*(.+?)\*\*/gs, '<b>$1</b>')
    .replace(/^#{1,4}\s+(.+)$/gm, '<b>$1</b>')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
    .replace(/<p[^>]*>/gi, '');

  const allowedTags = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'code', 'blockquote']);
  cleaned = cleaned.replace(/<\/?([a-zA-Z0-9]+)([^>]*)>/g, (match, tagName) => {
    const lowerTag = tagName.toLowerCase();
    if (allowedTags.has(lowerTag)) {
      return match.startsWith('</') ? `</${lowerTag}>` : `<${lowerTag}>`;
    }
    return '';
  });

  cleaned = cleaned.replace(/&(?!(amp|lt|gt|quot);)/g, '&amp;');
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function stripHtmlTags(htmlText) {
  return htmlText
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
}

function cleanModelOutput(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

async function callGroq(messages, { temperature = 0.5, maxTokens = 3000 } = {}) {
  const candidates = await resolveGroqModelCandidates();
  let lastError = null;
  for (const model of candidates) {
    try {
      const res = await fetchWithRetry('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CONFIG.GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens })
      });
      if (!res?.ok) {
        lastError = new Error(res ? await res.text() : 'خطأ في اتصال Groq');
        continue;
      }
      const data = await res.json();
      const content = cleanModelOutput(data.choices?.[0]?.message?.content);
      if (content) return content;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('فشل الاتصال بنماذج Groq');
}

function buildFxBrief(fx, isManualNewArticle = false) {
  const base = !fx.available
    ? 'تحليل عام لحركة العملات الرئيسية والعربية مقابل الجنيه المصري.'
    : ['أسعار العملات مقابل الجنيه المصري (EGP):', ...fx.items.map((i) => `• ${i.nameAr} (${i.code}): ${i.egpText}`)].join('\n');

  if (!isManualNewArticle) return base;
  return `${base}\n\nملاحظة: هذا طلب نشر مقال جديد إضافي لنفس اليوم، فاجعل الزاوية التحليلية والعنوان وصياغة الأفكار مختلفة ومجددة عن النشر الصباحي المعتاد.`;
}

async function generateFxArticle(fx, isManualNewArticle = false) {
  const systemPrompt = [
    'أنت محلل أسواق صرف وعملات خبير، تكتب مقالات اقتصادية واضحة ومفيدة للقراء في مصر والعالم العربي.',
    'اكتب مقالاً تحليلياً عن حركة أسعار العملات الرئيسية والعربية مقابل الجنيه المصري بناءً على البيانات المرفقة فقط (حوالي 700 إلى 950 كلمة).',
    'ابدأ بعنوان جذاب داخل <b></b> في السطر الأول، واستخدم <b> و <i> فقط، واستخدم "•" للقوائم بدون ** أو ## أو شرطات -.'
  ].join('\n');

  const raw = await callGroq(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildFxBrief(fx, isManualNewArticle) }
    ],
    { temperature: isManualNewArticle ? 0.7 : 0.45, maxTokens: 3000 }
  );
  return sanitizeTelegramHtml(raw);
}

function defaultFxInsights(fx) {
  const usd = fx.items.find((i) => i.code === 'USD');
  return {
    headline: usd?.egpText
      ? `الدولار عند ${usd.egpText} وقراءة شاملة للعملات`
      : 'تقرير أسعار العملات مقابل الجنيه المصري',
    points: [
      'الدولار واليورو والإسترليني يتصدرون متابعة أسواق الصرف العالمية',
      'الريال السعودي والدرهم الإماراتي يرتبطان بتحويلات وحركة السفر',
      'الدينار الكويتي والبحريني والأردني من أعلى العملات العربية قيمة',
      'متابعة الفروق بين العملات تساعد في التخطيط المالي وتقليل المخاطر'
    ],
    outlook: 'تستمر متابعة أسعار الصرف والسياسات النقدية كعامل رئيسي في قرارات الأفراد والشركات.'
  };
}

function parseInsights(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  const obj = JSON.parse(match[0]);
  const headline = String(obj.headline || '').trim();
  const outlook = String(obj.outlook || '').trim();
  const points = Array.isArray(obj.points)
    ? obj.points.map((p) => String(p).trim()).filter(Boolean)
    : [];
  if (!headline || !outlook || points.length < 3) return null;
  return { headline, outlook, points: points.slice(0, 4) };
}

async function generateFxInsights(fx, articleHtml) {
  try {
    const raw = await callGroq(
      [
        {
          role: 'system',
          content: [
            'أعد JSON صالحاً فقط بدون أي علامات ``` بهذا الشكل:',
            '{"headline":"عنوان قصير لا يتجاوز 60 حرفاً","points":["نقطة 1","نقطة 2","نقطة 3","نقطة 4"],"outlook":"خلاصة مختصرة لا تتجاوز 140 حرفاً"}'
          ].join('\n')
        },
        { role: 'user', content: stripHtmlTags(articleHtml).slice(0, 5000) }
      ],
      { temperature: 0.3, maxTokens: 700 }
    );
    return parseInsights(raw) || defaultFxInsights(fx);
  } catch {
    return defaultFxInsights(fx);
  }
}

async function sendAlbumToTelegram(pngBuffers, fx) {
  const usd = fx.items.find((i) => i.code === 'USD');
  const sar = fx.items.find((i) => i.code === 'SAR');
  const eur = fx.items.find((i) => i.code === 'EUR');

  const caption = fx.available
    ? `<b>تقرير العملات اليومي 💱</b>\n• الدولار: <b>${usd?.egpText || '--'}</b> | اليورو: <b>${eur?.egpText || '--'}</b>\n• الريال السعودي: <b>${sar?.egpText || '--'}</b>`
    : '<b>تقرير العملات اليومي 💱</b>';

  const formData = new FormData();
  formData.append('chat_id', CONFIG.TELEGRAM_CHAT_ID);

  const media = pngBuffers.map((_, i) => {
    const item = { type: 'photo', media: `attach://img${i}` };
    if (i === 0) {
      item.caption = caption;
      item.parse_mode = 'HTML';
    }
    return item;
  });

  formData.append('media', JSON.stringify(media));
  pngBuffers.forEach((buf, i) => {
    formData.append(`img${i}`, new Blob([buf], { type: 'image/png' }), `fx-${i + 1}.png`);
  });

  const res = await fetchWithRetry(telegramApiUrl('sendMediaGroup'), { method: 'POST', body: formData }, 2, 45000);
  if (!res?.ok) {
    throw new Error(`فشل إرسال ألبوم العملات: ${res ? await res.text() : 'خطأ اتصال'}`);
  }
}

async function sendArticleToTelegram(htmlText) {
  const url = telegramApiUrl('sendMessage');
  const MAX_LENGTH = 4000;
  const chunks = [];
  let remaining = htmlText;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_LENGTH) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n\n', MAX_LENGTH);
    if (splitIdx === -1) splitIdx = remaining.lastIndexOf('\n', MAX_LENGTH);
    if (splitIdx === -1) splitIdx = MAX_LENGTH;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  for (const chunk of chunks) {
    const res = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: chunk,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    if (res?.ok) continue;

    const errText = res ? await res.text() : 'خطأ اتصال';
    if (res?.status === 400 && errText.includes("can't parse entities")) {
      const plain = await fetchWithRetry(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: CONFIG.TELEGRAM_CHAT_ID,
          text: stripHtmlTags(chunk),
          disable_web_page_preview: true
        })
      });
      if (plain?.ok) continue;
    }
    throw new Error(`فشل إرسال المقال: ${errText}`);
  }
}

async function sendBotReply(chatId, text, withStartKeyboard = false) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML'
  };

  if (withStartKeyboard) {
    payload.reply_markup = {
      keyboard: [[{ text: START_BUTTON_TEXT }]],
      resize_keyboard: true,
      persistent: true
    };
  }

  const res = await fetchWithRetry(telegramApiUrl('sendMessage'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!res?.ok) {
    console.warn(`تعذر إرسال رد للمستخدم (${chatId}): ${res ? await res.text() : 'خطأ اتصال'}`);
  }
}

async function publishFxReportToChannel({ requesterChatId = null, isManualNewArticle = false } = {}) {
  if (isPublishing) {
    if (requesterChatId) {
      await sendBotReply(requesterChatId, '⏳ يتم الآن تجهيز ونشر مقال سابق، انتظر لحظات...', true);
    }
    return;
  }

  isPublishing = true;
  try {
    if (requesterChatId) {
      await sendBotReply(requesterChatId, '🚀 جاري توليد مقال جديد والصور وإرسالها إلى القناة...', true);
    }

    const fx = await fetchCurrenciesToEgp();
    const editorial = await generateFxArticle(fx, isManualNewArticle);
    const updatedAt = new Date().toLocaleString('ar-EG', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: CONFIG.TIMEZONE
    });
    const article = `${editorial}\n\n<b>المصادر والتوثيق</b>\n• المصدر: ${esc(fx.source || 'تحديث أسواق الصرف')}\n• توقيت التقرير: ${esc(updatedAt)}`;

    const insights = await generateFxInsights(fx, article);
    const images = await createCurrencyImages(fx, insights);

    await sendAlbumToTelegram(images, fx);
    await sendArticleToTelegram(article);
    console.log('تم نشر صور ومقال العملات بنجاح!');

    if (requesterChatId) {
      await sendBotReply(requesterChatId, '✅ تم إرسال المقال والصور الجديدة إلى القناة بنجاح.', true);
    }
  } catch (err) {
    console.error('❌ خطأ في تشغيل بوت العملات:', err.message);
    if (requesterChatId) {
      await sendBotReply(requesterChatId, `❌ حدث خطأ أثناء النشر: ${esc(err.message)}`, true);
    }
  } finally {
    isPublishing = false;
  }
}

async function checkDailySchedule() {
  const { dateKey, hour, minute } = getCairoDateAndTimeParts(new Date());
  const isTargetTime =
    hour > CONFIG.DAILY_PUBLISH_HOUR ||
    (hour === CONFIG.DAILY_PUBLISH_HOUR && minute >= CONFIG.DAILY_PUBLISH_MINUTE);

  if (isTargetTime && lastScheduledPublishDateKey !== dateKey && !isPublishing) {
    lastScheduledPublishDateKey = dateKey;
    console.log(`⏰ موعد النشر اليومي (09:00 صباحاً بتوقيت القاهرة) - جاري النشر ليوم ${dateKey}...`);
    await publishFxReportToChannel({ requesterChatId: null, isManualNewArticle: false });
  }
}

function startDailyScheduler() {
  const initial = getCairoDateAndTimeParts(new Date());
  const alreadyPassedToday =
    initial.hour > CONFIG.DAILY_PUBLISH_HOUR ||
    (initial.hour === CONFIG.DAILY_PUBLISH_HOUR && initial.minute >= CONFIG.DAILY_PUBLISH_MINUTE);
  if (alreadyPassedToday) {
    lastScheduledPublishDateKey = initial.dateKey;
  }

  setInterval(() => {
    checkDailySchedule().catch((err) => {
      console.error('❌ خطأ في مؤقت النشر اليومي:', err.message);
    });
  }, 15000);
}

async function handleTelegramUpdate(update) {
  const msg = update?.message;
  if (!msg || typeof msg.text !== 'string') return;

  const chatId = msg.chat?.id;
  const text = msg.text.trim();
  if (!chatId) return;

  if (text === '/start') {
    await sendBotReply(
      chatId,
      `مرحباً بك 👋\nالنشر التلقائي مضبوط يومياً الساعة <b>09:00 صباحاً</b> بتوقيت القاهرة، واضغط على زر <b>"${START_BUTTON_TEXT}"</b> في أي وقت لإرسال مقال جديد فوراً.`,
      true
    );
    return;
  }

  if (text === START_BUTTON_TEXT || text === 'ابدأ') {
    await publishFxReportToChannel({ requesterChatId: chatId, isManualNewArticle: true });
  }
}

async function startPollingLoop() {
  let offset = 0;
  console.log('🤖 البوت يعمل الآن: نشر يومي الساعة 09:00 ص + إرسال مقال جديد عند الضغط على زر "ابدا"...');

  while (true) {
    try {
      const url = `${telegramApiUrl('getUpdates')}?offset=${offset}&timeout=${CONFIG.POLL_TIMEOUT_SEC}`;
      const res = await fetchWithRetry(
        url,
        { method: 'GET' },
        1,
        (CONFIG.POLL_TIMEOUT_SEC + 10) * 1000
      );

      if (!res?.ok) {
        console.warn(`تعذر جلب تحديثات تليجرام: ${res ? await res.text() : 'خطأ اتصال'}`);
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      const data = await res.json();
      const updates = Array.isArray(data?.result) ? data.result : [];
      for (const upd of updates) {
        offset = Number(upd.update_id) + 1;
        await handleTelegramUpdate(upd);
      }
    } catch (err) {
      console.warn(`خطأ مؤقت في Polling: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  validateEnvironment();

  if (String(process.env.RUN_ONCE || '').trim().toLowerCase() === 'true') {
    await publishFxReportToChannel({ requesterChatId: null, isManualNewArticle: false });
    return;
  }

  startDailyScheduler();
  await startPollingLoop();
}

main().catch((err) => {
  console.error('❌ خطأ فادح في تشغيل البوت:', err.message);
  process.exit(1);
});
```[cite: 4]

---

### 2. ملف `.github/workflows/daily-fx.yml`

```yaml
name: Daily Currency Article Bot

on:
  schedule:
    - cron: '0 6 * * *'
  workflow_dispatch:

jobs:
  publish-fx:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install Arabic Fonts
        run: |
          sudo apt-get update
          sudo apt-get install -y fonts-hosny-amiri fonts-noto-core fontconfig
          fc-cache -f

      - name: Install Image Generator
        run: npm install sharp

      - name: Run Currency Bot
        env:
          RUN_ONCE: 'true'
          GROQ_API_KEY: ${{ secrets.GROQ_API_KEY }}
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
          TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}
        run: node currency-bot.js
```[cite: 4]

### ملاحظة سريعة قبل الحفظ
* تأكد من حفظ الملفين على الفرع `رئيسي` (`main`) قبل الضغط على **تشغيل سير العمل** (`workflow_dispatch`) حتى يأخذ `daily-fx.yml` القيمة `RUN_ONCE: 'true'` وينهي المهمة فور إرسال الصور والمقال[cite: 3, 4].
