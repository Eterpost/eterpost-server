import { NextFunction, Request, Response } from 'express';
import { getApiKey } from '../middleware/apiKeyAuth.js';
import { jsonSchemaMiddleware } from '../middleware/jsonSchemaMiddleware.js';
import { getSpaceAccess } from '../middleware/spaceAccess.js';
import { MESSAGE_ID_PATTERN, messageView, SIGNATURE_PATTERN } from '../messages/Message.js';
import {
  BounceResult, ForbiddenFromError, MessageService
} from '../messages/MessageService.js';
import { catchPromise } from '../utils/catchPromise.js';
import { error, success } from '../utils/response.js';


// Синхронная отправка ждёт ответа SMTP-сервера не дольше
export const SYNC_TIMEOUT = 20 * 1000;
const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

const email = { format: 'email', maxLength: 254, type: 'string' };
const displayName = { maxLength: 128, type: 'string' };

export const sendMessageBody = {
  additionalProperties: false,
  anyOf: [{ required: ['html'] }, { required: ['text'] }],
  properties: {
    from: email,
    fromName: displayName,
    html: { maxLength: 1024 * 1024, minLength: 1, type: 'string' },
    replyTo: email,
    subject: { maxLength: 998, minLength: 1, type: 'string' },
    text: { maxLength: 1024 * 1024, minLength: 1, type: 'string' },
    to: email,
    toName: displayName,
    ttl: { maximum: 7 * 24 * 60 * 60, minimum: 60, type: 'integer' },
    wait: { type: 'boolean' }
  },
  required: ['to', 'subject'],
  type: 'object'
};

export const messageEventBody = {
  additionalProperties: false,
  properties: {
    auth: { type: 'object' },
    date: { format: 'date-time', type: 'string' },
    diagnostic: { type: 'string' },
    kind: { enum: ['permanent', 'temporary', 'spam'] },
    signature: { pattern: SIGNATURE_PATTERN.source, type: 'string' },
    status: { pattern: '^[245]\\.\\d{1,3}\\.\\d{1,3}$', type: 'string' }
  },
  required: ['kind', 'status'],
  type: 'object'
};

// Без хранилища писем (сервис не настроен) маршруты отвечают 503
function requireService (service: MessageService | undefined) {
  return function (req: Request, res: Response, next: NextFunction) {
    if (service) {
      next();
    } else {
      res.status(503).json(error('Messages are not available', 'MESSAGES_UNAVAILABLE'));
    }
  };
}

function requireMessagesKey (req: Request, res: Response, next: NextFunction) {
  if (getApiKey(res)?.messages) {
    next();
  } else {
    res.status(403).json(error('A key with the messages role is required', 'FORBIDDEN'));
  }
}

function headerValue (req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
}

/**
 * POST /messages — одиночное служебное письмо. wait: true — ответ после ответа
 * SMTP-сервера (200), иначе или при временной ошибке — 202 и письмо в очереди
 */
export function sendMessage (service?: MessageService) {
  const handler = async function (req: Request, res: Response) {
    const key = getApiKey(res)!;
    const idempotencyKey = headerValue(req, 'idempotency-key');
    if (idempotencyKey && idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      res.status(400).json(error('Idempotency-Key is too long', 'BAD_REQUEST'));
      return;
    }
    const { wait, ...input } = req.body;
    let result;
    try {
      result = await service!.create(key, input, idempotencyKey);
    } catch (err) {
      if (err instanceof ForbiddenFromError) {
        res.status(403).json(error(err.message, 'FROM_FORBIDDEN'));
        return;
      }
      throw err;
    }
    if (result.conflict) {
      res.status(409).json(error(
        'Idempotency-Key was used with another request', 'IDEMPOTENCY_CONFLICT'
      ));
      return;
    }
    let record = result.record;
    if (!result.existing && wait) {
      record = await service!.deliver(record.id, SYNC_TIMEOUT) || record;
    } else if (!result.existing) {
      // Не ждём: первая попытка сразу, в фоне; ошибки она сама пишет в журнал
      service!.deliver(record.id).catch(() => undefined);
    }
    res.status(record.state === 'queued' ? 202 : 200).json(success(messageView(record)));
  };
  return [
    requireService(service), requireMessagesKey, jsonSchemaMiddleware(sendMessageBody),
    catchPromise(handler)
  ];
}

/**
 * GET /messages/:id — состояние письма; ключ видит только свои письма
 */
export function getMessage (service?: MessageService) {
  const handler = async function (req: Request, res: Response) {
    const id = String(req.params.id);
    const record = MESSAGE_ID_PATTERN.test(id) ? await service!.get(id) : null;
    if (!record || record.key !== getApiKey(res)!.name) {
      res.status(404).json(error('No such message', 'NOT_FOUND'));
      return;
    }
    res.json(success(messageView(record)));
  };
  return [requireService(service), requireMessagesKey, catchPromise(handler)];
}

/**
 * POST /messages/:id/events — возврат письма от mail-sorter (системный ключ)
 */
export function reportMessageEvent (service?: MessageService) {
  const handler = async function (req: Request, res: Response) {
    if (!getSpaceAccess(res).system) {
      res.status(403).json(error('Only a system key may report message events', 'FORBIDDEN'));
      return;
    }
    const id = String(req.params.id);
    const result: BounceResult = MESSAGE_ID_PATTERN.test(id)
      ? await service!.handleBounce(id, req.body) : { error: 'NOT_FOUND' };
    if (!result.error) {
      res.json(success(messageView(result.record)));
    } else if (result.error === 'NOT_FOUND') {
      res.status(404).json(error('No such message', 'NOT_FOUND'));
    } else {
      res.status(403).json(error('Wrong signature', 'BAD_SIGNATURE'));
    }
  };
  return [requireService(service), jsonSchemaMiddleware(messageEventBody), catchPromise(handler)];
}
