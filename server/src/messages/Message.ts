import { createHmac, randomBytes } from 'node:crypto';


export type MessageState = 'queued' | 'sent' | 'delayed' | 'bounced' | 'failed';

/** Тип возврата: постоянная ошибка, временная (отложенная доставка), отказ как спам */
export type BounceKind = 'permanent' | 'temporary' | 'spam';

export interface SmtpReply {
  code?: number;
  response: string;
}

export interface MessageBounce {
  at: string;
  auth?: object;
  diagnostic?: string;
  kind: BounceKind;
  status: string;
}

/**
 * Запись об одиночном письме — без темы и тела (они хранятся отдельно, до отправки)
 */
export interface MessageRecord {
  attempts: number;
  bounce?: MessageBounce;
  createdAt: string;
  /** Причина failed: отказ SMTP, expired */
  error?: string;
  expiresAt: string;
  from: string;
  fromName?: string;
  /** Message-ID письма (без угловых скобок), один и тот же при повторах */
  headerMessageId: string;
  id: string;
  /** Имя ключа API, создавшего письмо */
  key: string;
  nextAttemptAt?: string;
  replyTo?: string;
  /** sha256 тела запроса: повтор с тем же Idempotency-Key и другим телом — конфликт */
  requestHash?: string;
  retentionDays: number;
  sentAt?: string;
  smtp?: SmtpReply;
  state: MessageState;
  to: string;
  toName?: string;
  updatedAt: string;
}

/** Содержимое письма: хранится только до отправки */
export interface MessageContent {
  html?: string;
  subject: string;
  text?: string;
}

export const FINAL_STATES: MessageState[] = ['bounced', 'failed'];

// id и подпись — только [a-z0-9] в нижнем регистре: Cyrus приводит адрес к нижнему
// регистру (lmtp_downcase_rcpt), регистр в адресе конверта может потеряться
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export const MESSAGE_ID_PATTERN = /^[a-z2-7]{16}$/;
export const SIGNATURE_PATTERN = /^[a-z2-7]{8}$/;

function base32 (bytes: Buffer, length: number): string {
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && result.length < length) {
      result += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return result;
}

/** Новый id письма: 16 знаков base32 (80 бит) */
export function newMessageId (): string {
  return base32(randomBytes(10), 16);
}

/** Подпись id для адреса конверта: 8 знаков HMAC-SHA256 */
export function signMessageId (secret: string, id: string): string {
  return base32(createHmac('sha256', secret).update(id).digest(), 8);
}

/**
 * Адрес конверта одиночного письма (VERP): <user>+msg-<id>-<подпись>@<домен>
 * из адреса сервиса. Возврат приходит на него, и по нему mail-sorter находит письмо
 */
export function envelopeAddress (serviceFrom: string, id: string, signature: string): string {
  const at = serviceFrom.lastIndexOf('@');
  const user = serviceFrom.slice(0, at).replace(/\+.*$/, '');
  return `${user}+msg-${id}-${signature}${serviceFrom.slice(at)}`.toLowerCase();
}

/**
 * Запись для ответа API и событий: без служебных полей
 */
export function messageView (record: MessageRecord) {
  return {
    attempts: record.attempts,
    ...record.bounce ? { bounce: viewBounce(record.bounce) } : {},
    createdAt: record.createdAt,
    ...record.error ? { error: record.error } : {},
    expiresAt: record.expiresAt,
    from: record.from,
    id: record.id,
    ...record.nextAttemptAt ? { nextAttemptAt: record.nextAttemptAt } : {},
    ...record.sentAt ? { sentAt: record.sentAt } : {},
    ...record.smtp ? { smtp: record.smtp } : {},
    state: record.state,
    to: record.to,
    updatedAt: record.updatedAt
  };
}

function viewBounce (bounce: MessageBounce) {
  return {
    at: bounce.at,
    ...bounce.diagnostic ? { diagnostic: bounce.diagnostic } : {},
    kind: bounce.kind,
    status: bounce.status
  };
}
