import { createHash, createHmac, randomBytes } from 'node:crypto';
import { ApiKeyRecord, ApiKeyRepository } from '../ApiKeyRepository.js';
import { htmlToText } from '../composeMessage.js';
import { toEmailDocument } from '../emailDocument.js';
import { Logger } from '../Logger.js';
import {
  BounceKind, envelopeAddress, FINAL_STATES, MessageContent, MessageRecord, messageView,
  newMessageId, SmtpReply, signMessageId
} from './Message.js';
import { MessageRepository } from './MessageRepository.js';
import { MessageTransport, SendError } from './MessageTransport.js';


export interface MessageInput {
  from?: string;
  fromName?: string;
  html?: string;
  replyTo?: string;
  subject: string;
  text?: string;
  to: string;
  toName?: string;
  /** Срок годности письма, секунды: позже оно не отправляется */
  ttl?: number;
}

export interface BounceReport {
  auth?: object;
  date?: string;
  diagnostic?: string;
  kind: BounceKind;
  /** Подпись из адреса конверта; без неё id взят из копии письма */
  signature?: string;
  status: string;
}

export interface MessageServiceOptions {
  /** Ответ сервера получателя на webhook ждём не дольше, мс */
  eventTimeout?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** Как часто проверять очередь, мс */
  pollInterval?: number;
  /** Адрес сервиса (server.mail.from): из него строится адрес конверта */
  serviceFrom: string;
}

export type CreateResult =
  { conflict: true } | { conflict?: false, existing: boolean, record: MessageRecord };

export type BounceResult =
  { error: 'NOT_FOUND' | 'BAD_SIGNATURE' } | { error?: undefined, record: MessageRecord };

const MINUTE = 60 * 1000;
// Повторы отправки при временной ошибке: 1, 5, 15, 60 мин, дальше каждые 2 ч
const RETRY_DELAYS = [1, 5, 15, 60].map(minutes => minutes * MINUTE);
const LATER_RETRY_DELAY = 120 * MINUTE;
// Без ttl письмо пробуют отправить в течение суток
const DEFAULT_LIFETIME = 24 * 60 * MINUTE;
// Повторы доставки события: 1, 5, 30, 120 мин, дальше событие отбрасывается
const EVENT_RETRY_DELAYS = [1, 5, 30, 120].map(minutes => minutes * MINUTE);
// Блокировка письма дольше любой попытки отправки (таймауты транспорта — минуты)
const LOCK_TTL = 10 * MINUTE;
const DEFAULT_RETENTION_DAYS = 30;
const DIAGNOSTIC_MAX_LENGTH = 2000;

export class ForbiddenFromError extends Error {
  constructor () {
    super('This From address is not allowed for the key');
    this.name = 'ForbiddenFromError';
  }
}

/**
 * Адрес From письма: заданный (если разрешён ключу) или первый разрешённый адрес
 */
export function resolveFrom (key: ApiKeyRecord, from?: string): string {
  const allowed = (key.messages?.allowedFrom || []).map(entry => entry.toLowerCase());
  if (!from) {
    const address = allowed.find(entry => !entry.startsWith('@'));
    if (!address) {
      throw new ForbiddenFromError();
    }
    return address;
  }
  const address = from.toLowerCase();
  const domain = address.slice(address.lastIndexOf('@'));
  if (!allowed.includes(address) && !allowed.includes(domain)) {
    throw new ForbiddenFromError();
  }
  return from;
}

function sha256 (text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Ключи по алфавиту: одно и то же тело даёт один хеш при любом порядке полей
function stableJson (value: object): string {
  return JSON.stringify(Object.fromEntries(Object.entries(value).sort()));
}

/** Подпись события: HMAC-SHA256 тела, ключ — sha256 (hex) ключа API */
export function signEvent (keyHash: string, body: string): string {
  return 'sha256=' + createHmac('sha256', keyHash).update(body).digest('hex');
}

/**
 * Одиночные служебные письма: очередь с повторами, возвраты, события на webhook
 */
export class MessageService {
  private readonly inFlight = new Map<string, Promise<MessageRecord | null>>();
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  // Время в очереди событий растёт строго: события одного письма уходят по порядку
  private lastEventAt = 0;

  constructor (
    private readonly repository: MessageRepository,
    private readonly transport: MessageTransport,
    private readonly keys: ApiKeyRepository,
    private readonly logger: Logger,
    private readonly options: MessageServiceOptions
  ) {
    this.now = options.now || Date.now;
    this.fetch = options.fetch || fetch;
  }

  /**
   * Создаёт письмо и ставит его в очередь. С idempotencyKey повтор запроса
   * возвращает прежнее письмо, а другое тело с тем же ключом — конфликт
   */
  async create (
    key: ApiKeyRecord, input: MessageInput, idempotencyKey?: string
  ): Promise<CreateResult> {
    const from = resolveFrom(key, input.from);
    const requestHash = sha256(stableJson(input));
    const id = newMessageId();
    if (idempotencyKey) {
      const existingId = await this.repository.reserveIdempotency(
        key.name, sha256(idempotencyKey), id
      );
      const existing = existingId ? await this.repository.get(existingId) : null;
      if (existing) {
        return existing.requestHash === requestHash
          ? { existing: true, record: existing } : { conflict: true };
      }
    }
    const createdAt = this.now();
    const lifetime = input.ttl ? input.ttl * 1000 : DEFAULT_LIFETIME;
    const record: MessageRecord = {
      attempts: 0,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + lifetime).toISOString(),
      from,
      ...input.fromName ? { fromName: input.fromName } : {},
      headerMessageId: `${id}${from.slice(from.lastIndexOf('@')).toLowerCase()}`,
      id,
      key: key.name,
      ...input.replyTo ? { replyTo: input.replyTo } : {},
      requestHash,
      retentionDays: key.messages?.retentionDays || DEFAULT_RETENTION_DAYS,
      state: 'queued',
      to: input.to,
      ...input.toName ? { toName: input.toName } : {},
      updatedAt: new Date(createdAt).toISOString()
    };
    const content: MessageContent = {
      ...input.html ? { html: input.html } : {},
      subject: input.subject,
      ...input.text ? { text: input.text } : {}
    };
    await this.repository.create(record, content, createdAt);
    this.logger.info(`Message ${id} queued by key "${key.name}"`);
    return { existing: false, record };
  }

  get (id: string): Promise<MessageRecord | null> {
    return this.repository.get(id);
  }

  /**
   * Отправляет письмо сейчас. С waitMs ждёт не дольше: дальше попытка идёт в фоне,
   * а результат — текущее состояние письма
   */
  async deliver (id: string, waitMs?: number): Promise<MessageRecord | null> {
    const attempt = this.attempt(id);
    if (waitMs === undefined) {
      return attempt;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), waitMs);
    });
    const result = await Promise.race([attempt, timeout]);
    clearTimeout(timer);
    return result === 'timeout' ? this.repository.get(id) : result;
  }

  /**
   * Возврат письма (от mail-sorter). bounced и failed — конечные состояния:
   * поздний возврат их не меняет
   */
  async handleBounce (id: string, report: BounceReport): Promise<BounceResult> {
    if (report.signature &&
        report.signature !== signMessageId(await this.repository.getSecret(), id)) {
      return { error: 'BAD_SIGNATURE' };
    }
    const at = new Date(this.now()).toISOString();
    const result = await this.repository.modify(id, record => {
      if (FINAL_STATES.includes(record.state)) {
        return null;
      }
      const temporary = report.kind === 'temporary';
      // Отложенная доставка — только для письма, которое уже приняли
      if (temporary && record.state === 'queued') {
        return null;
      }
      return {
        ...record,
        bounce: {
          at: report.date || at,
          ...report.auth ? { auth: report.auth } : {},
          ...report.diagnostic
            ? { diagnostic: report.diagnostic.slice(0, DIAGNOSTIC_MAX_LENGTH) } : {},
          kind: report.kind,
          status: report.status
        },
        state: temporary ? 'delayed' : 'bounced',
        updatedAt: at
      };
    });
    if (!result) {
      return { error: 'NOT_FOUND' };
    }
    if (result.changed) {
      if (result.record.state === 'bounced') {
        // Возврат мог опередить запись об отправке: повторять письмо уже незачем
        await this.repository.finish(id);
      }
      this.logger.info(`Message ${id} ${result.record.state}: ${report.status}`);
      await this.emit(result.record, result.record.state === 'delayed' ? 'delayed' : 'bounced');
    }
    return { record: result.record };
  }

  start (): void {
    this.timer = setInterval(() => {
      this.tick().catch(error => this.logger.error(error));
    }, this.options.pollInterval || 5000);
  }

  stop (): void {
    clearInterval(this.timer);
  }

  /** Одна проверка очереди: письма, которым пора, и события для webhook */
  async tick (): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      for (const id of await this.repository.due(this.now(), 20)) {
        if (!this.inFlight.has(id)) {
          await this.attempt(id);
        }
      }
      await this.deliverEvents();
    } finally {
      this.ticking = false;
    }
  }

  // Одна попытка на письмо одновременно: в процессе — общий промис, между
  // процессами — блокировка в Redis
  private attempt (id: string): Promise<MessageRecord | null> {
    let attempt = this.inFlight.get(id);
    if (!attempt) {
      attempt = this.lockedAttempt(id).finally(() => this.inFlight.delete(id));
      this.inFlight.set(id, attempt);
    }
    return attempt;
  }

  private async lockedAttempt (id: string): Promise<MessageRecord | null> {
    if (!await this.repository.lock(id, LOCK_TTL)) {
      return this.repository.get(id);
    }
    try {
      return await this.send(id);
    } catch (error) {
      this.logger.error(`Message ${id}: ${error instanceof Error ? error.message : error}`);
      return this.repository.get(id);
    } finally {
      await this.repository.unlock(id);
    }
  }

  private async send (id: string): Promise<MessageRecord | null> {
    const record = await this.repository.get(id);
    if (!record || record.state !== 'queued') {
      await this.repository.finish(id);
      return record;
    }
    if (this.now() >= Date.parse(record.expiresAt)) {
      return this.fail(record, 'expired');
    }
    const content = await this.repository.getContent(id);
    if (!content) {
      return this.fail(record, 'content expired');
    }
    const secret = await this.repository.getSecret();
    let reply: SmtpReply;
    try {
      reply = await this.transport.send({
        envelopeFrom: envelopeAddress(this.options.serviceFrom, id, signMessageId(secret, id)),
        from: { address: record.from, name: record.fromName || '' },
        headers: { 'X-Eterpost-Message': id },
        html: content.html ? toEmailDocument(content.html) : undefined,
        messageId: record.headerMessageId,
        replyTo: record.replyTo,
        subject: content.subject,
        text: content.text || (content.html ? htmlToText(content.html) : undefined),
        to: { address: record.to, name: record.toName || '' }
      });
    } catch (error) {
      const sendError = error instanceof SendError
        ? error
        : new SendError({ response: error instanceof Error ? error.message : String(error) }, true);
      return sendError.temporary
        ? this.retry(record, sendError.reply)
        : this.fail({ ...record, attempts: record.attempts + 1 }, sendError.reply.response,
          sendError.reply);
    }
    return this.markSent(record, reply);
  }

  private async markSent (record: MessageRecord, smtp: SmtpReply): Promise<MessageRecord | null> {
    const at = new Date(this.now()).toISOString();
    const result = await this.repository.modify(record.id, current => current.state === 'queued'
      ? {
          ...current, attempts: current.attempts + 1, nextAttemptAt: undefined, sentAt: at, smtp,
          state: 'sent', updatedAt: at
        }
      : null);
    await this.repository.finish(record.id);
    this.logger.info(`Message ${record.id} sent: ${smtp.response}`);
    if (result?.changed) {
      await this.emit(result.record, 'sent');
    }
    return result?.record || null;
  }

  private async retry (record: MessageRecord, smtp: SmtpReply): Promise<MessageRecord | null> {
    const attempts = record.attempts + 1;
    const next = this.now() + (RETRY_DELAYS[attempts - 1] || LATER_RETRY_DELAY);
    if (next >= Date.parse(record.expiresAt)) {
      return this.fail({ ...record, attempts }, 'expired', smtp);
    }
    const at = new Date(this.now()).toISOString();
    const result = await this.repository.modify(record.id, current => current.state === 'queued'
      ? {
          ...current, attempts, nextAttemptAt: new Date(next).toISOString(), smtp, updatedAt: at
        }
      : null);
    if (result?.changed) {
      await this.repository.schedule(record.id, next);
    }
    this.logger.info(`Message ${record.id} will be retried: ${smtp.response}`);
    return result?.record || null;
  }

  // record.attempts — уже с учётом этой попытки, если она была
  private async fail (
    record: MessageRecord, reason: string, smtp?: SmtpReply
  ): Promise<MessageRecord | null> {
    const at = new Date(this.now()).toISOString();
    const result = await this.repository.modify(record.id, current => current.state === 'queued'
      ? {
          ...current, attempts: record.attempts, error: reason, nextAttemptAt: undefined,
          ...smtp ? { smtp } : {}, state: 'failed', updatedAt: at
        }
      : null);
    await this.repository.finish(record.id);
    this.logger.info(`Message ${record.id} failed: ${reason}`);
    if (result?.changed) {
      await this.emit(result.record, 'failed');
    }
    return result?.record || null;
  }

  // Событие уходит, только если у ключа задан webhook
  private async emit (record: MessageRecord, event: string): Promise<void> {
    const key = await this.keys.get(record.key);
    if (!key?.messages?.webhookUrl) {
      return;
    }
    const view = messageView(record);
    const payload = {
      at: new Date(this.now()).toISOString(),
      ...view.bounce ? { bounce: view.bounce } : {},
      ...view.error ? { error: view.error } : {},
      event,
      eventId: randomBytes(12).toString('hex'),
      message: record.id,
      ...view.smtp ? { smtp: view.smtp } : {},
      state: record.state,
      to: record.to
    };
    this.lastEventAt = Math.max(this.now(), this.lastEventAt + 1);
    await this.repository.addEvent({
      attempts: 0, body: JSON.stringify(payload), id: payload.eventId, key: record.key
    }, this.lastEventAt);
  }

  private async deliverEvents (): Promise<void> {
    for (const event of await this.repository.dueEvents(this.now(), 20)) {
      const key = await this.keys.get(event.key);
      const url = key?.messages?.webhookUrl;
      if (!url) {
        await this.repository.removeEvent(event.id);
        continue;
      }
      // Время этой попытки — внутри подписанного тела
      const body = JSON.stringify({
        ...JSON.parse(event.body), deliveredAt: new Date(this.now()).toISOString()
      });
      let failure: string | undefined;
      try {
        const response = await this.fetch(url, {
          body,
          headers: {
            'Content-Type': 'application/json',
            'X-Eterpost-Signature': signEvent(key.hash, body)
          },
          method: 'POST',
          signal: AbortSignal.timeout(this.options.eventTimeout || 10000)
        });
        failure = response.ok ? undefined : `HTTP ${response.status}`;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      if (!failure) {
        await this.repository.removeEvent(event.id);
        continue;
      }
      const attempts = event.attempts + 1;
      if (attempts > EVENT_RETRY_DELAYS.length) {
        this.logger.warn(`Event ${event.id} for key "${event.key}" dropped: ${failure}`);
        await this.repository.removeEvent(event.id);
      } else {
        await this.repository.rescheduleEvent(
          { ...event, attempts }, this.now() + EVENT_RETRY_DELAYS[attempts - 1]
        );
      }
    }
  }
}
