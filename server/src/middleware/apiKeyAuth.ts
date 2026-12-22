import { Request, Response, NextFunction } from 'express';
import { ApiKeyRecord, ApiKeyRepository, isLegacyKey } from '../ApiKeyRepository.js';
import { Logger } from '../Logger.js';
import { SpaceRepository } from '../SpaceRepository.js';
import { error } from '../utils/response.js';
import { resolveSpaceAccess, SpaceForbiddenError } from './spaceAccess.js';


export interface ApiAuthConfig {
  /**
   * false — запросы без ключа пропускаются и записываются в журнал (на время
   * перехода, чтобы найти всех, кому нужен ключ); true — без ключа ответ 401.
   * Неизвестный ключ отклоняется всегда
   */
  required?: boolean;
}

/**
 * Кто сделал запрос: имя ключа и, для ключа фронта, пользователь из X-Remote-User
 */
export interface Actor {
  key?: string;
  user?: string;
}

// Время последнего использования ключа пишется в Redis не чаще раза в минуту
const TOUCH_INTERVAL = 60 * 1000;
// Запрос без ключа с того же адреса к тому же методу записывается раз в 10 минут
const ANONYMOUS_LOG_INTERVAL = 10 * 60 * 1000;
const MAX_REMEMBERED_ANONYMOUS = 1000;
// Предупреждение о ключе без роли — раз в 10 минут на ключ
const LEGACY_KEY_LOG_INTERVAL = 10 * 60 * 1000;

export function getActor (res: Response): Actor {
  return res.locals.actor || {};
}

export function describeActor (actor: Actor): string {
  if (!actor.key) {
    return 'anonymous';
  }
  return actor.user ? `${actor.user} via ${actor.key}` : actor.key;
}

/**
 * Проверка ключа API: Authorization: Bearer <ключ> или X-API-Key: <ключ>.
 * Определяет доступные запросу пространства (res.locals.spaceAccess, см.
 * getSpaceAccess); пространство без доступа в X-Eterpost-Space — ответ 403.
 * Изменяющие запросы записываются в журнал с именем ключа и пользователя
 */
export function apiKeyAuth (
  repository: ApiKeyRepository, logger: Logger, config: ApiAuthConfig,
  isPublic: (req: Request) => boolean, spaces: SpaceRepository, admins: string[]
) {
  const touchedAt = new Map<string, number>();
  const anonymousLoggedAt = new Map<string, number>();
  const legacyLoggedAt = new Map<string, number>();

  function touch (record: ApiKeyRecord) {
    const now = Date.now();
    if (now - (touchedAt.get(record.name) || 0) < TOUCH_INTERVAL) {
      return;
    }
    touchedAt.set(record.name, now);
    repository.touch(record.name).catch(err => logger.error(err));
  }

  function logAnonymous (req: Request) {
    // Номера рассылок и адреса в пути не важны: иначе каждый запрос был бы новым
    const route = `${req.ip} ${req.method} ${req.path.replace(/\/[^/]*[\d@][^/]*/g, '/:id')}`;
    const now = Date.now();
    if (now - (anonymousLoggedAt.get(route) || 0) < ANONYMOUS_LOG_INTERVAL) {
      return;
    }
    if (anonymousLoggedAt.size >= MAX_REMEMBERED_ANONYMOUS) {
      anonymousLoggedAt.clear();
    }
    anonymousLoggedAt.set(route, now);
    logger.warn(`Request without API key: ${route}`);
  }

  function logLegacy (record: ApiKeyRecord) {
    const now = Date.now();
    if (now - (legacyLoggedAt.get(record.name) || 0) < LEGACY_KEY_LOG_INTERVAL) {
      return;
    }
    legacyLoggedAt.set(record.name, now);
    logger.warn(`API key "${record.name}" has no role`);
  }

  return async function (req: Request, res: Response, next: NextFunction) {
    if (req.method === 'OPTIONS' || isPublic(req)) {
      next();
      return;
    }

    const key = getRequestKey(req);
    let record: ApiKeyRecord | null = null;
    let user: string | undefined;
    if (key) {
      record = await repository.findByKey(key);
      if (!record) {
        logger.warn(`Invalid API key from ${req.ip}: ${req.method} ${req.path}`);
        res.status(401).set('WWW-Authenticate', 'Bearer').json(
          error('Invalid API key', 'INVALID_API_KEY')
        );
        return;
      }
      touch(record);
      if (isLegacyKey(record)) {
        logLegacy(record);
      }
      // Ключу одиночных писем доступны только маршруты /messages
      if (record.messages && !isMessagesPath(req.path)) {
        res.status(403).json(error('This key may only send messages', 'FORBIDDEN'));
        return;
      }
      user = record.proxy ? headerValue(req, 'x-remote-user') : undefined;
      res.locals.actor = { key: record.name, user } as Actor;
      res.locals.apiKey = record;
    } else if (config.required) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json(
        error('API key required', 'API_KEY_REQUIRED')
      );
      return;
    } else {
      logAnonymous(req);
    }

    try {
      res.locals.spaceAccess = await resolveSpaceAccess(
        record, user, headerValue(req, 'x-eterpost-space'), spaces, admins
      );
    } catch (err) {
      if (err instanceof SpaceForbiddenError) {
        res.status(403).json(error('No access to the space', 'SPACE_FORBIDDEN'));
        return;
      }
      throw err;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      logger.info(
        `${req.method} ${req.path} by ${describeActor(getActor(res))} from ${req.ip}` +
        summarizeBody(req.body)
      );
    }
    next();
  };
}

function isMessagesPath (path: string): boolean {
  return path === '/messages' || path.startsWith('/messages/');
}

/**
 * Запись ключа запроса; undefined — запрос без ключа
 */
export function getApiKey (res: Response): ApiKeyRecord | undefined {
  return res.locals.apiKey;
}

function getRequestKey (req: Request): string | undefined {
  const authorization = headerValue(req, 'authorization');
  const match = authorization && /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (match) {
    return match[1];
  }
  return headerValue(req, 'x-api-key');
}

function headerValue (req: Request, name: string): string | undefined {
  const value = req.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return text ? text.trim() || undefined : undefined;
}

// Для журнала: какие поля пришли, без текста письма и адресов
function summarizeBody (body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return '';
  }
  const fields = Object.entries(body).map(([name, value]) => {
    if (name === 'state' || name === 'sourceId') {
      return `${name}=${String(value)}`;
    }
    if (Array.isArray(value)) {
      return `${name}[${value.length}]`;
    }
    return name;
  });
  return fields.length ? `: ${fields.join(', ')}` : '';
}
