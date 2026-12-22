import { randomBytes } from 'node:crypto';
import { WatchError } from 'redis';
import { RedisConnectionPool } from '../RedisConnectionPool.js';
import { MessageContent, MessageRecord } from './Message.js';


export interface MessageRepositoryConfig {
  // id -> MessageRecord (JSON), живёт retentionDays
  messageKeyPrefix: string;
  // id -> MessageContent (JSON), удаляется после отправки
  messageContentKeyPrefix: string;
  // отсортированное множество: id письма -> время следующей попытки (мс)
  messageQueueKey: string;
  // <ключ API>:<sha256 Idempotency-Key> -> id письма
  messageIdempotencyKeyPrefix: string;
  // id события -> WebhookEvent (JSON)
  messageEventKeyPrefix: string;
  // отсортированное множество: id события -> время следующей попытки (мс)
  messageEventQueueKey: string;
  // блокировка письма на время попытки отправки
  messageLockKeyPrefix: string;
  // секрет подписи адресов конверта
  messageSecretKey: string;
}

const defaultConfig: MessageRepositoryConfig = {
  messageContentKeyPrefix: 'MESSAGE_CONTENT_',
  messageEventKeyPrefix: 'MESSAGE_EVENT_',
  messageEventQueueKey: 'MESSAGE_EVENT_QUEUE',
  messageIdempotencyKeyPrefix: 'MESSAGE_IDEMPOTENCY_',
  messageKeyPrefix: 'MESSAGE_',
  messageLockKeyPrefix: 'MESSAGE_LOCK_',
  messageQueueKey: 'MESSAGE_QUEUE',
  messageSecretKey: 'MESSAGE_SECRET'
};

/** Событие письма, ожидающее доставки на webhook */
export interface WebhookEvent {
  attempts: number;
  body: string;
  id: string;
  key: string;
}

const DAY = 24 * 60 * 60;
// Тело письма — не дольше 48 ч, даже если удалить его после отправки не удалось
export const CONTENT_TTL = 2 * DAY;
export const IDEMPOTENCY_TTL = DAY;
export const EVENT_TTL = DAY;

export class MessageRepository {
  private readonly config: MessageRepositoryConfig;

  constructor (
    private readonly redisConnectionPool: RedisConnectionPool,
    config: Partial<MessageRepositoryConfig> = {}
  ) {
    this.config = { ...defaultConfig, ...config };
  }

  /** Секрет подписи адресов конверта: создаётся при первом обращении */
  async getSecret (): Promise<string> {
    return this.redisConnectionPool.runWithConnection(async client => {
      await client.set(this.config.messageSecretKey, randomBytes(32).toString('hex'), { NX: true });
      return (await client.get(this.config.messageSecretKey))!;
    });
  }

  /**
   * Занимает Idempotency-Key для письма id; если ключ уже занят — id того письма
   */
  async reserveIdempotency (key: string, hash: string, id: string): Promise<string | null> {
    const redisKey = `${this.config.messageIdempotencyKeyPrefix}${key}:${hash}`;
    return this.redisConnectionPool.runWithConnection(async client => {
      const reserved = await client.set(redisKey, id, { EX: IDEMPOTENCY_TTL, NX: true });
      return reserved ? null : client.get(redisKey);
    });
  }

  /** Сохраняет новое письмо и ставит его в очередь с попыткой в момент at (мс) */
  async create (record: MessageRecord, content: MessageContent, at: number): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.multi()
        .set(this.recordKey(record.id), JSON.stringify(record), {
          EX: record.retentionDays * DAY
        })
        .set(this.contentKey(record.id), JSON.stringify(content), { EX: CONTENT_TTL })
        .zAdd(this.config.messageQueueKey, { score: at, value: record.id })
        .exec();
    });
  }

  async get (id: string): Promise<MessageRecord | null> {
    return this.redisConnectionPool.runWithConnection(async client => {
      const json = await client.get(this.recordKey(id));
      return json ? JSON.parse(json) : null;
    });
  }

  async getContent (id: string): Promise<MessageContent | null> {
    return this.redisConnectionPool.runWithConnection(async client => {
      const json = await client.get(this.contentKey(id));
      return json ? JSON.parse(json) : null;
    });
  }

  /**
   * Меняет запись в транзакции (WATCH): change возвращает новую запись или null —
   * ничего не менять. Срок хранения записи сохраняется. Результат — запись после
   * изменения (или прежняя), null — письма нет
   */
  async modify (
    id: string, change: (record: MessageRecord) => MessageRecord | null
  ): Promise<{ changed: boolean, record: MessageRecord } | null> {
    const key = this.recordKey(id);
    return this.redisConnectionPool.runWithConnection(async client => {
      while (true) {
        await client.watch(key);
        const json = await client.get(key);
        if (!json) {
          await client.unwatch();
          return null;
        }
        const record: MessageRecord = JSON.parse(json);
        const changed = change(record);
        if (!changed) {
          await client.unwatch();
          return { changed: false, record };
        }
        try {
          if (await client.multi().set(key, JSON.stringify(changed), { KEEPTTL: true }).exec()) {
            return { changed: true, record: changed };
          }
        } catch (error) {
          if (!(error instanceof WatchError)) {
            throw error;
          }
        }
      }
    });
  }

  /** Удаляет содержимое письма и убирает его из очереди */
  async finish (id: string): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.multi()
        .del(this.contentKey(id))
        .zRem(this.config.messageQueueKey, id)
        .exec();
    });
  }

  async schedule (id: string, at: number): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.zAdd(this.config.messageQueueKey, { score: at, value: id });
    });
  }

  /** Письма, которым пора отправляться */
  async due (now: number, limit: number): Promise<string[]> {
    return this.redisConnectionPool.runWithConnection(client =>
      client.zRangeByScore(
        this.config.messageQueueKey, 0, now, { LIMIT: { count: limit, offset: 0 } }
      ));
  }

  /** Блокировка письма на время попытки; false — его уже отправляют */
  async lock (id: string, ttlMs: number): Promise<boolean> {
    return this.redisConnectionPool.runWithConnection(async client =>
      Boolean(await client.set(this.config.messageLockKeyPrefix + id, '1', { NX: true, PX: ttlMs }))
    );
  }

  async unlock (id: string): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.del(this.config.messageLockKeyPrefix + id);
    });
  }

  /** Событие для webhook с первой попыткой в момент at (мс) */
  async addEvent (event: WebhookEvent, at: number): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.multi()
        .set(
          this.config.messageEventKeyPrefix + event.id, JSON.stringify(event), { EX: EVENT_TTL }
        )
        .zAdd(this.config.messageEventQueueKey, { score: at, value: event.id })
        .exec();
    });
  }

  async dueEvents (now: number, limit: number): Promise<WebhookEvent[]> {
    return this.redisConnectionPool.runWithConnection(async client => {
      const ids = await client.zRangeByScore(
        this.config.messageEventQueueKey, 0, now, { LIMIT: { count: limit, offset: 0 } }
      );
      const events: WebhookEvent[] = [];
      for (const id of ids) {
        const json = await client.get(this.config.messageEventKeyPrefix + id);
        if (json) {
          events.push(JSON.parse(json));
        } else {
          await client.zRem(this.config.messageEventQueueKey, id);
        }
      }
      return events;
    });
  }

  async rescheduleEvent (event: WebhookEvent, at: number): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.multi()
        .set(this.config.messageEventKeyPrefix + event.id, JSON.stringify(event), { KEEPTTL: true })
        .zAdd(this.config.messageEventQueueKey, { score: at, value: event.id })
        .exec();
    });
  }

  async removeEvent (id: string): Promise<void> {
    await this.redisConnectionPool.runWithConnection(async client => {
      await client.multi()
        .del(this.config.messageEventKeyPrefix + id)
        .zRem(this.config.messageEventQueueKey, id)
        .exec();
    });
  }

  private recordKey (id: string): string {
    return this.config.messageKeyPrefix + id;
  }

  private contentKey (id: string): string {
    return this.config.messageContentKeyPrefix + id;
  }
}
