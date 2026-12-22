import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { createFakeLogger, getTestingRedisConnectionPool, redisSkip } from './testing-utils.js';
import { RedisConnectionPool } from '../src/RedisConnectionPool.js';
import { ApiKeyRepository } from '../src/ApiKeyRepository.js';
import { SpaceRepository } from '../src/SpaceRepository.js';
import { createExpressServer } from '../src/createExpressServer.js';
import { setupRoutes } from '../src/routes.js';
import {
  envelopeAddress, MESSAGE_ID_PATTERN, newMessageId, signMessageId
} from '../src/messages/Message.js';
import { MessageRepository } from '../src/messages/MessageRepository.js';
import { MessageService, resolveFrom } from '../src/messages/MessageService.js';
import {
  MessageTransport, OutgoingMessage, replyCode, SendError
} from '../src/messages/MessageTransport.js';
import { SmtpReply } from '../src/messages/Message.js';


describe('message envelope', () => {
  it('should build a lowercase VERP address from the service address', () => {
    const id = newMessageId();
    assert.match(id, MESSAGE_ID_PATTERN);
    const signature = signMessageId('secret', id);
    assert.match(signature, /^[a-z2-7]{8}$/);
    assert.equal(signMessageId('secret', id), signature);
    assert.notEqual(signMessageId('other', id), signature);
    const address = envelopeAddress('Sender@Etersoft.ru', id, signature);
    assert.equal(address, `sender+msg-${id}-${signature}@etersoft.ru`);
    assert.ok(address.split('@')[0].length <= 64);
    assert.equal(
      envelopeAddress('sender+old@etersoft.ru', id, signature),
      `sender+msg-${id}-${signature}@etersoft.ru`
    );
  });

  it('should take the reply code from the SMTP response', () => {
    assert.equal(replyCode('250 2.0.0 Ok: queued as 1'), 250);
    assert.equal(replyCode('Connection closed'), undefined);
  });

  it('should allow only the From addresses of the key', () => {
    const key: any = { messages: { allowedFrom: ['@eterfund.ru', 'noreply@etersoft.ru'] } };
    assert.equal(resolveFrom(key), 'noreply@etersoft.ru');
    assert.equal(resolveFrom(key, 'NoReply@Eterfund.ru'), 'NoReply@Eterfund.ru');
    assert.throws(() => resolveFrom(key, 'noreply@example.com'), /not allowed/);
    assert.throws(() => resolveFrom({ messages: { allowedFrom: ['@eterfund.ru'] } } as any));
  });
});

class FakeTransport implements MessageTransport {
  sent: OutgoingMessage[] = [];
  replies: Array<SmtpReply | SendError> = [];

  async send (message: OutgoingMessage): Promise<SmtpReply> {
    this.sent.push(message);
    const reply = this.replies.shift() || { code: 250, response: '250 2.0.0 Ok: queued as X' };
    if (reply instanceof SendError) {
      throw reply;
    }
    return reply;
  }
}

describe('messages API', { skip: redisSkip }, () => {
  let pool: RedisConnectionPool;
  let keys: ApiKeyRepository;
  let repository: MessageRepository;
  let transport: FakeTransport;
  let service: MessageService;
  let server: Server;
  let base: string;
  let messagesKey: string;
  let otherMessagesKey: string;
  let sysKey: string;
  let spaceKey: string;
  let now: number;
  let webhookCalls: Array<{ body: string, signature: string, url: string }>;
  let webhookStatus: number;

  const message = {
    html: '<p>Ссылка: <a href="https://example.com/x">войти</a></p>',
    subject: 'Вход', to: 'user@example.com'
  };

  function request (key: string, path: string, body?: object, headers = {}) {
    return fetch(base + path, {
      body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
      method: body ? 'POST' : 'GET'
    });
  }

  async function send (body: object, key = messagesKey, headers = {}) {
    const response = await request(key, '/messages', body, headers);
    return { body: await response.json() as any, status: response.status };
  }

  async function envelopeOf (id: string) {
    const secret = await repository.getSecret();
    return { secret, signature: signMessageId(secret, id) };
  }

  before(async () => {
    pool = await getTestingRedisConnectionPool();
  });

  beforeEach(async () => {
    server?.close();
    await pool.runWithConnection(client => client.flushDb());
    keys = new ApiKeyRepository(pool);
    messagesKey = (await keys.add('vpn', {
      messages: {
        allowedFrom: ['noreply@eterfund.ru'], retentionDays: 30,
        webhookUrl: 'https://vpn.example/hook'
      }
    }))!;
    otherMessagesKey = (await keys.add('other', {
      messages: { allowedFrom: ['@example.org'] }
    }))!;
    sysKey = (await keys.add('sorter', { system: true }))!;
    const spaces = new SpaceRepository(pool);
    await spaces.add({ name: 'sales', title: 'Sales' });
    spaceKey = (await keys.add('site', { space: 'sales' }))!;
    repository = new MessageRepository(pool);
    transport = new FakeTransport();
    now = Date.parse('2026-12-22T10:00:00Z');
    webhookCalls = [];
    webhookStatus = 200;
    const fakeFetch = async (url: any, init: any) => {
      webhookCalls.push({
        body: init.body, signature: init.headers['X-Eterpost-Signature'], url: String(url)
      });
      return new Response(null, { status: webhookStatus });
    };
    service = new MessageService(repository, transport, keys, createFakeLogger(), {
      fetch: fakeFetch as typeof fetch, now: () => now, serviceFrom: 'sender@etersoft.ru'
    });
    const config = { server: { auth: { required: true }, subscription: {} } };
    const app = createExpressServer(config);
    const stub: any = {};
    setupRoutes(
      config, app, stub, stub, createFakeLogger(), stub, stub, stub, stub, stub, stub, stub,
      keys, stub, spaces, [], undefined, service
    );
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.close();
    await pool.close();
  });

  it('should send synchronously with a VERP envelope and no bulk headers', async () => {
    const { body, status } = await send({ ...message, fromName: 'Eterfund VPN', wait: true });
    assert.equal(status, 200);
    const record = body.data;
    assert.match(record.id, MESSAGE_ID_PATTERN);
    assert.equal(record.state, 'sent');
    assert.equal(record.from, 'noreply@eterfund.ru');
    assert.deepEqual(record.smtp, { code: 250, response: '250 2.0.0 Ok: queued as X' });
    assert.equal(record.attempts, 1);

    assert.equal(transport.sent.length, 1);
    const sent = transport.sent[0];
    const { signature } = await envelopeOf(record.id);
    assert.equal(sent.envelopeFrom, `sender+msg-${record.id}-${signature}@etersoft.ru`);
    assert.deepEqual(sent.from, { address: 'noreply@eterfund.ru', name: 'Eterfund VPN' });
    assert.deepEqual(sent.headers, { 'X-Eterpost-Message': record.id });
    assert.equal(sent.messageId, `${record.id}@eterfund.ru`);
    assert.match(sent.text!, /войти/);
    assert.equal(await repository.getContent(record.id), null);
    assert.deepEqual(await repository.due(Date.now() + 1e9, 10), []);
  });

  it('should send in the background without wait', async () => {
    const { body, status } = await send(message);
    assert.equal(status, 202);
    assert.equal(body.data.state, 'queued');
    for (let i = 0; i < 50 && transport.sent.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(transport.sent.length, 1);
    const record = await (await request(messagesKey, `/messages/${body.data.id}`)).json() as any;
    assert.equal(record.data.state, 'sent');
  });

  it('should fail on a permanent SMTP rejection', async () => {
    transport.replies.push(new SendError({ code: 550, response: '550 5.7.1 Rejected' }, false));
    const { body, status } = await send({ ...message, wait: true });
    assert.equal(status, 200);
    assert.equal(body.data.state, 'failed');
    assert.equal(body.data.error, '550 5.7.1 Rejected');
    assert.equal(body.data.attempts, 1);
  });

  it('should retry a temporary failure from the queue', async () => {
    transport.replies.push(new SendError({ code: 451, response: '451 4.3.0 Try later' }, true));
    const { body, status } = await send({ ...message, wait: true });
    assert.equal(status, 202);
    assert.equal(body.data.state, 'queued');
    assert.equal(body.data.nextAttemptAt, '2026-12-22T10:01:00.000Z');

    await service.tick();
    assert.equal(transport.sent.length, 1, 'not yet due');
    now += 60 * 1000;
    await service.tick();
    assert.equal(transport.sent.length, 2);
    assert.equal(transport.sent[0].messageId, transport.sent[1].messageId);
    assert.equal((await service.get(body.data.id))?.state, 'sent');
  });

  it('should give up after the ttl', async () => {
    transport.replies.push(new SendError({ response: 'Connection closed' }, true));
    const { body } = await send({ ...message, ttl: 90, wait: true });
    assert.equal(body.data.state, 'queued');
    now += 60 * 1000;
    transport.replies.push(new SendError({ response: 'Connection closed' }, true));
    await service.tick();
    const record = await service.get(body.data.id);
    assert.equal(record?.state, 'failed');
    assert.equal(record?.error, 'expired');
    assert.equal(await repository.getContent(body.data.id), null);
  });

  it('should refuse a From the key may not use', async () => {
    const { body, status } = await send({ ...message, from: 'boss@eterfund.ru' });
    assert.equal(status, 403);
    assert.equal(body.code, 'FROM_FORBIDDEN');
    assert.equal(transport.sent.length, 0);
  });

  it('should validate the body', async () => {
    assert.equal((await send({ subject: 'x', to: 'user@example.com' })).status, 400);
    assert.equal((await send({ ...message, to: 'not an address' })).status, 400);
    assert.equal((await send({ ...message, extra: 1 })).status, 400);
  });

  it('should keep messages and mailings apart by key role', async () => {
    assert.equal((await request(messagesKey, '/mailings')).status, 403);
    assert.equal((await send(message, spaceKey)).status, 403);
    assert.equal((await send(message, sysKey)).status, 403);
  });

  it('should show a message only to its key', async () => {
    const { body } = await send({ ...message, wait: true });
    assert.equal((await request(messagesKey, `/messages/${body.data.id}`)).status, 200);
    assert.equal((await request(otherMessagesKey, `/messages/${body.data.id}`)).status, 404);
    assert.equal((await request(messagesKey, '/messages/unknown')).status, 404);
  });

  it('should not send twice with the same Idempotency-Key', async () => {
    const headers = { 'Idempotency-Key': 'confirm-42' };
    const first = await send({ ...message, wait: true }, messagesKey, headers);
    const again = await send({ ...message, wait: true }, messagesKey, headers);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.id, first.body.data.id);
    assert.equal(transport.sent.length, 1);

    const other = await send({ ...message, subject: 'Другое' }, messagesKey, headers);
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'IDEMPOTENCY_CONFLICT');
    // Тот же ключ у другого ключа API — другое письмо
    const otherKey = await send(
      { ...message, from: 'a@example.org', wait: true }, otherMessagesKey, headers
    );
    assert.notEqual(otherKey.body.data.id, first.body.data.id);
  });

  it('should take a bounce from mail-sorter and notify the webhook', async () => {
    const { body } = await send({ ...message, wait: true });
    const id = body.data.id;
    const { signature } = await envelopeOf(id);

    assert.equal((await request(messagesKey, `/messages/${id}/events`, {
      kind: 'permanent', status: '5.1.1'
    })).status, 403, 'only a system key');
    assert.equal((await request(sysKey, `/messages/${id}/events`, {
      kind: 'permanent', signature: 'aaaaaaaa', status: '5.1.1'
    })).status, 403, 'wrong signature');
    assert.equal((await request(sysKey, '/messages/aaaaaaaaaaaaaaaa/events', {
      kind: 'permanent', status: '5.1.1'
    })).status, 404);

    const delayed = await request(sysKey, `/messages/${id}/events`, {
      date: '2026-12-22T10:05:00.000Z', diagnostic: 'smtp; 451 greylisted', kind: 'temporary',
      signature, status: '4.7.1'
    });
    assert.equal(((await delayed.json()) as any).data.state, 'delayed');

    const bounced = await request(sysKey, `/messages/${id}/events`, {
      auth: { mentioned: ['spf'] }, diagnostic: 'smtp; 550 5.1.1 No such user', kind: 'permanent',
      signature, status: '5.1.1'
    });
    const bouncedRecord = ((await bounced.json()) as any).data;
    assert.equal(bouncedRecord.state, 'bounced');
    assert.deepEqual(bouncedRecord.bounce, {
      at: '2026-12-22T10:00:00.000Z', diagnostic: 'smtp; 550 5.1.1 No such user',
      kind: 'permanent', status: '5.1.1'
    });

    // Поздний «отложено» не отменяет возврат
    const late = await request(sysKey, `/messages/${id}/events`, {
      kind: 'temporary', signature, status: '4.4.7'
    });
    assert.equal(((await late.json()) as any).data.state, 'bounced');

    // Время событий в очереди растёт на 1 мс на событие
    now += 1000;
    await service.tick();
    const events = webhookCalls.map(call => JSON.parse(call.body));
    assert.deepEqual(events.map(event => event.event), ['sent', 'delayed', 'bounced']);
    assert.equal(new Set(events.map(event => event.eventId)).size, 3);
    const bounce = events[2];
    assert.equal(bounce.message, id);
    assert.equal(bounce.to, 'user@example.com');
    assert.equal(bounce.state, 'bounced');
    assert.equal(bounce.bounce.status, '5.1.1');
    assert.ok(bounce.at && bounce.deliveredAt);
    assert.equal(webhookCalls[2].url, 'https://vpn.example/hook');

    const keyHash = createHash('sha256').update(messagesKey).digest('hex');
    for (const call of webhookCalls) {
      assert.equal(
        call.signature,
        'sha256=' + createHmac('sha256', keyHash).update(call.body).digest('hex')
      );
    }
  });

  it('should retry the webhook and then drop the event', async () => {
    webhookStatus = 500;
    await send({ ...message, wait: true });
    await service.tick();
    assert.equal(webhookCalls.length, 1);
    await service.tick();
    assert.equal(webhookCalls.length, 1, 'waits before the retry');
    for (const minutes of [1, 5, 30, 120]) {
      now += minutes * 60 * 1000;
      await service.tick();
    }
    assert.equal(webhookCalls.length, 5);
    now += 24 * 60 * 60 * 1000;
    await service.tick();
    assert.equal(webhookCalls.length, 5, 'dropped');
    const first = JSON.parse(webhookCalls[0].body);
    const last = JSON.parse(webhookCalls[4].body);
    assert.equal(first.eventId, last.eventId);
    assert.notEqual(first.deliveredAt, last.deliveredAt);
  });

  it('should expire the record after the retention of the key', async () => {
    const { body } = await send({ ...message, wait: true });
    const ttl = await pool.runWithConnection(client => client.ttl(`MESSAGE_${body.data.id}`));
    assert.ok(ttl > 29 * 86400 && ttl <= 30 * 86400);
  });
});
