// Этап 1: одиночные письма. Синхронная отправка, повтор по Idempotency-Key,
// событие webhook с подписью, возврат на адрес VERP в ящик noreply@example.com
// (результат проверяет 2-messages-after-sorter.test.js)
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { createServer } = require('node:http');
const {
  MESSAGE_REQUEST, MESSAGES_KEY, rawApi, readMailbox, sendMessage, sendRaw, waitFor
} = require('./lib');


const RECIPIENT = MESSAGE_REQUEST.to;

describe('single messages', function () {
  const events = [];
  let server;
  let message;

  // Приёмник webhook: адрес http://e2e:8099/hook задан ключу в run.sh
  before(async function () {
    server = createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        events.push({ body: Buffer.concat(chunks), signature: request.headers['x-eterpost-signature'] });
        response.end('ok');
      });
    });
    await new Promise(resolve => server.listen(8099, resolve));
  });

  after(function () {
    server.close();
  });

  it('sends a message synchronously', async function () {
    const { json, status } = await sendMessage({ ...MESSAGE_REQUEST, wait: true });
    assert.equal(status, 200, JSON.stringify(json));
    message = json.data;
    assert.match(message.id, /^[a-z2-7]{16}$/);
    assert.equal(message.state, 'sent');
    assert.equal(message.smtp.code, 250);
  });

  it('returns the same message for a repeated request', async function () {
    const { json, status } = await sendMessage({ ...MESSAGE_REQUEST, wait: true });
    assert.equal(status, 200);
    assert.equal(json.data.id, message.id);
  });

  it('rejects the idempotency key with another body', async function () {
    const { json, status } = await sendMessage({ ...MESSAGE_REQUEST, subject: 'Другое' });
    assert.equal(status, 409);
    assert.equal(json.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('forbids other keys to read the message', async function () {
    const { status } = await rawApi(`/messages/${message.id}`);
    assert.notEqual(status, 200);
  });

  it('delivers the message with a VERP envelope', async function () {
    const [received] = await waitFor(async () => {
      const list = await readMailbox(RECIPIENT);
      return list.length ? list : null;
    }, { what: `${RECIPIENT} mailbox` });
    assert.equal(received.parsed.subject, MESSAGE_REQUEST.subject);
    assert.match(received.parsed.headers.get('return-path').text,
      new RegExp(`noreply\\+msg-${message.id}-[a-z2-7]{8}@example\\.com`));
  });

  it('posts a signed webhook event', async function () {
    const event = await waitFor(() => events[0], { timeout: 15000, what: 'webhook event' });
    const secret = createHash('sha256').update(MESSAGES_KEY).digest('hex');
    const expected = 'sha256=' + createHmac('sha256', secret).update(event.body).digest('hex');
    assert.equal(event.signature, expected);
    const payload = JSON.parse(event.body);
    assert.equal(payload.event, 'sent');
    assert.equal(payload.message, message.id);
    assert.equal(payload.state, 'sent');
  });

  it('delivers a bounce for the VERP address to noreply mailbox', async function () {
    const [received] = await readMailbox(RECIPIENT);
    const envelope = received.parsed.headers.get('return-path').value[0].address;
    await sendRaw('noreply@example.com', buildDsn(envelope, received.source));
    await waitFor(async () => {
      const list = await readMailbox('noreply@example.com');
      return list.some(item => item.parsed.subject === 'Undelivered Mail Returned to Sender' &&
        item.source.includes(envelope)) || null;
    }, { what: 'bounce in noreply mailbox' });
  });
});

// DSN на адрес конверта (как его доставляет почтовый сервер с LMTP: To — адрес VERP)
function buildDsn (envelope, original) {
  const boundary = 'E2E.DSN.single/stand.local';
  return [
    'From: MAILER-DAEMON@example.net (Mail Delivery System)',
    `To: ${envelope}`,
    'Subject: Undelivered Mail Returned to Sender',
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <dsn-single-1@example.net>',
    'Auto-Submitted: auto-replied',
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'Your message could not be delivered.',
    '',
    `--${boundary}`,
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; mx.example.net',
    '',
    `Final-Recipient: rfc822; ${RECIPIENT}`,
    'Action: failed',
    'Status: 5.1.1',
    'Diagnostic-Code: smtp; 550 5.1.1 User unknown',
    '',
    `--${boundary}`,
    'Content-Type: text/rfc822-headers',
    '',
    original.split(/\r?\n\r?\n/)[0],
    '',
    `--${boundary}--`,
    ''
  ].join('\r\n');
}
