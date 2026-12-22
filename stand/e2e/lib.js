const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { createTransport } = require('nodemailer');


const MAIL_SERVER_URL = process.env.MAIL_SERVER_URL || 'http://127.0.0.1:8000';
const FACADE_URL = process.env.FACADE_URL || 'http://127.0.0.1:8001';
const CLIENT_URL = process.env.CLIENT_URL || 'http://127.0.0.1';
const MAIL_HOST = process.env.MAIL_HOST || '127.0.0.1';

// Ключи пространств (создаются run.sh): «сайт» отдела продаж и новостей
const SALES_KEY = process.env.STAND_SALES_KEY;
const NEWS_KEY = process.env.STAND_NEWS_KEY;
// Ключ админа: пространства и ключи через /admin
const ADMIN_KEY = process.env.STAND_ADMIN_KEY;
// Ключ одиночных писем (роль messages, webhook http://e2e:8099/hook)
const MESSAGES_KEY = process.env.STAND_MESSAGES_KEY;
// Одиночное письмо e2e: этап 2 находит его повтором запроса с тем же ключом
const MESSAGE_REQUEST = {
  from: 'noreply@example.com',
  subject: 'Подтверждение адреса',
  text: 'Код подтверждения: 1234',
  to: 'grace@example.com'
};
const MESSAGE_IDEMPOTENCY_KEY = 'e2e-single-1';

const MAILING_NAME = 'E2E рассылка';

// Запрос к API mail-server с ключом (по умолчанию — ключ пространства sales);
// возвращает статус и разобранный JSON
async function rawApi (path, method = 'GET', body, key = SALES_KEY) {
  const response = await fetch(MAIL_SERVER_URL + path, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    method
  });
  return { json: await response.json(), status: response.status };
}

// Вызов API mail-server; возвращает поле data ответа
async function api (path, method = 'GET', body, key = SALES_KEY) {
  const { json, status } = await rawApi(path, method, body, key);
  if (status >= 400 || !json.success) {
    throw new Error(`${method} ${path}: ${status} ${JSON.stringify(json)}`);
  }
  return json.data;
}

// POST /messages ключом одиночных писем с Idempotency-Key
async function sendMessage (body) {
  const response = await fetch(MAIL_SERVER_URL + '/messages', {
    body: JSON.stringify(body),
    headers: {
      'Authorization': `Bearer ${MESSAGES_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': MESSAGE_IDEMPOTENCY_KEY
    },
    method: 'POST'
  });
  return { json: await response.json(), status: response.status };
}

async function findMailing (name = MAILING_NAME, key = SALES_KEY) {
  const list = await api('/mailings', 'GET', undefined, key);
  const found = list.filter(m => m.name === name);
  return found[found.length - 1];
}

// Письма ящика user (GreenMail создаёт пользователя при первом входе)
async function readMailbox (user) {
  const client = new ImapFlow({
    auth: { pass: 'x', user }, host: MAIL_HOST, logger: false, port: 3143, secure: false
  });
  await client.connect();
  try {
    await client.mailboxOpen('INBOX');
    const result = [];
    const fetched = await client.fetchAll('1:*', { flags: true, source: true, uid: true });
    for (const item of fetched) {
      const parsed = await simpleParser(item.source);
      result.push({ flags: item.flags, parsed, source: item.source.toString() });
    }
    return result;
  } catch (error) {
    // пустой ящик: fetch диапазона 1:* завершается ошибкой
    if (/Invalid messageset|empty/i.test(error.message)) {
      return [];
    }
    throw error;
  } finally {
    await client.logout();
  }
}

// to — получатель в конверте (ящик GreenMail); заголовок To берётся из raw
function sendRaw (to, raw) {
  const transport = createTransport({ host: MAIL_HOST, port: 3025, secure: false });
  return transport.sendMail({ envelope: { from: 'mailer-daemon@example.net', to }, raw });
}

async function waitFor (check, { timeout = 30000, interval = 500, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for ' + what);
    }
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

module.exports = {
  ADMIN_KEY, api, CLIENT_URL, FACADE_URL, findMailing, MAIL_SERVER_URL, MAILING_NAME,
  MESSAGE_REQUEST, MESSAGES_KEY, NEWS_KEY,
  rawApi,
  readMailbox,
  SALES_KEY, sendMessage, sendRaw, waitFor
};
