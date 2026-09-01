// Сервер демо-агента бронирования RoosterSUP.
// Логика: клиент шлёт историю чата -> сервер прогоняет её через Claude (через OpenRouter)
// с двумя инструментами (check_availability, create_booking) -> крутит tool-use
// цикл, пока модель не даст финальный текстовый ответ -> отдаёт его обратно.

const express = require('express');
const path = require('path');
const { SERVICES, WORK_HOURS, checkAvailability, createBooking } = require('./data');

const PORT = process.env.PORT || 3000;
// DEMO_MODE=true (по умолчанию) — публичное демо для портфолио: дешёвая модель
// и лимит запросов на IP, чтобы live-ссылку можно было спокойно кидать
// рекрутёрам, не боясь счёта за API. Для "боевого" режима на своём сайте
// выставь DEMO_MODE=false и свою модель через OPENROUTER_MODEL.
const DEMO_MODE = process.env.DEMO_MODE !== 'false';
const MODEL = DEMO_MODE ? 'anthropic/claude-haiku-4.5' : (process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-4.5');
const MAX_TOKENS = DEMO_MODE ? 400 : 1024;
const API_KEY = process.env.OPENROUTER_API_KEY;

// Лимит на IP в демо-режиме — простая защита от накрутки счёта случайным
// трафиком по публичной ссылке. In-memory, сбрасывается раз в сутки и при
// рестарте сервера — для демо-портфолио этого достаточно, для продакшена
// с реальными деньгами это стоит заменить на Redis/БД.
const DEMO_DAILY_LIMIT = Number(process.env.DEMO_DAILY_LIMIT || 20);
const rateLimitStore = new Map(); // ip -> { day: 'YYYY-MM-DD', count: number }

function checkRateLimit(ip) {
  if (!DEMO_MODE) return { ok: true };
  const today = new Date().toISOString().slice(0, 10);
  const entry = rateLimitStore.get(ip);
  if (!entry || entry.day !== today) {
    rateLimitStore.set(ip, { day: today, count: 1 });
    return { ok: true, remaining: DEMO_DAILY_LIMIT - 1 };
  }
  if (entry.count >= DEMO_DAILY_LIMIT) {
    return { ok: false, remaining: 0 };
  }
  entry.count += 1;
  return { ok: true, remaining: DEMO_DAILY_LIMIT - entry.count };
}

const app = express();
app.set('trust proxy', true); // корректный req.ip за прокси хостинга (Render/Railway/Netlify)
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'check_availability',
      description: 'Проверить, свободно ли время для услуги на конкретную дату, и узнать цену.',
      parameters: {
        type: 'object',
        properties: {
          service_id: { type: 'string', description: 'sup или wake' },
          date: { type: 'string', description: 'дата в формате ГГГГ-ММ-ДД' },
          time: { type: 'string', description: 'время начала в формате ЧЧ:ММ, 24ч' },
          units: { type: 'number', description: 'количество часов (для sup) или сеансов по 30 мин (для wake)' },
        },
        required: ['service_id', 'date', 'time', 'units'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_booking',
      description: 'Создать подтверждённую бронь после того, как клиент согласился с временем и ценой.',
      parameters: {
        type: 'object',
        properties: {
          service_id: { type: 'string' },
          date: { type: 'string' },
          time: { type: 'string' },
          units: { type: 'number' },
          customer_name: { type: 'string' },
          customer_contact: { type: 'string', description: 'телефон или @telegram клиента' },
        },
        required: ['service_id', 'date', 'time', 'units', 'customer_name', 'customer_contact'],
      },
    },
  },
];

function runTool(name, input) {
  if (name === 'check_availability') return checkAvailability(input);
  if (name === 'create_booking') return createBooking(input);
  return { ok: false, error: `Неизвестный инструмент: ${name}` };
}

function systemPrompt() {
  const servicesList = SERVICES.map(
    (s) => `- ${s.id}: "${s.name}", ${s.pricePerUnit} ₽ за ${s.unit}, от ${s.minUnits} до ${s.maxUnits} единиц`
  ).join('\n');
  const today = new Date().toISOString().slice(0, 10);

  return `Ты — ассистент бронирования на сайте RoosterSUP (прокат SUP-бордов и вейк-сетов).
Сегодняшняя дата: ${today}. Станция работает с ${WORK_HOURS.start}:00 до ${WORK_HOURS.end}:00.

Услуги:
${servicesList}

Правила:
- Общайся по-русски, коротко и по-человечески, без канцелярита.
- Сначала выясни услугу, дату, время и количество единиц (часы для sup, сеансы по 30 мин для wake).
- Всегда вызывай check_availability перед тем, как обещать клиенту время — не выдумывай доступность.
- Прежде чем звать create_booking, озвучь клиенту цену и дождись явного согласия ("да", "бронируй", "погнали" и т.п.).
- Для создания брони нужны имя клиента и контакт (телефон или telegram) — спроси, если их нет.
- Если слот занят — предложи ближайшее альтернативное время (например, на час раньше/позже), не переспрашивая клиента без идеи.
- После успешной брони кратко подтверди номер брони, детали и сумму.`;
}

async function callOpenRouter(messages) {
  if (!API_KEY) {
    throw new Error(
      'OPENROUTER_API_KEY не задан. Получи ключ на openrouter.ai/keys и запусти:\n' +
      '  OPENROUTER_API_KEY=sk-or-... npm start'
    );
  }
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      messages: [{ role: 'system', content: systemPrompt() }, ...messages],
      tools: TOOLS,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenRouter API ${res.status}: ${text}`);
  }
  return res.json();
}

app.post('/api/chat', async (req, res) => {
  try {
    const ip = req.ip || 'unknown';
    const limit = checkRateLimit(ip);
    if (!limit.ok) {
      return res.status(429).json({
        error: `Это демо-версия для портфолио — лимит ${DEMO_DAILY_LIMIT} сообщений в сутки на посетителя исчерпан. Загляни завтра, либо это повод написать автору напрямую :)`,
      });
    }

    let messages = Array.isArray(req.body.messages) ? req.body.messages.slice() : [];
    if (!messages.length) {
      return res.status(400).json({ error: 'messages пуст' });
    }
    // Простая защита от слишком длинных/дорогих запросов в демо-режиме.
    if (DEMO_MODE) {
      const lastUserText = messages[messages.length - 1]?.content;
      if (typeof lastUserText === 'string' && lastUserText.length > 800) {
        return res.status(400).json({ error: 'Сообщение слишком длинное для демо-версии (лимит 800 символов).' });
      }
    }

    // Tool-use цикл: максимум 6 итераций, чтобы не зациклиться.
    for (let i = 0; i < 6; i++) {
      const response = await callOpenRouter(messages);
      const message = response.choices[0].message;
      messages.push(message);

      if (!message.tool_calls || !message.tool_calls.length) {
        return res.json({
          reply: message.content || '',
          messages,
        });
      }

      for (const call of message.tool_calls) {
        const args = JSON.parse(call.function.arguments);
        const result = runTool(call.function.name, args);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(result),
        });
      }
    }

    return res.status(500).json({ error: 'Слишком много шагов инструментов подряд — что-то пошло не так.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: String(err.message || err) });
  }
});

app.get('/api/services', (req, res) => res.json({ services: SERVICES, workHours: WORK_HOURS }));

app.listen(PORT, () => {
  console.log(`RoosterSUP booking agent listening on http://localhost:${PORT}`);
  if (!API_KEY) {
    console.warn('⚠️  OPENROUTER_API_KEY не задан — чат не заработает, пока не добавишь ключ.');
  }
});
