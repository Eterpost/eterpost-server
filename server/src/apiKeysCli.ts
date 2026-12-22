import { parseArgs } from 'node:util';
import { readConfig } from './readConfig.js';
import { RedisConnectionPoolImpl } from './RedisConnectionPool.js';
import {
  ApiKeyRepository, ApiKeyRole, describeRole, MessagesRole
} from './ApiKeyRepository.js';
import { SpaceRepository } from './SpaceRepository.js';


const usage = `Управление ключами API mail-server (хранятся в Redis из конфига сервера)

  api-keys add <имя> [роль]      создать ключ и вывести его (показывается один раз)
  api-keys set-role <имя> <роль> сменить роль существующего ключа (сам ключ не меняется)
  api-keys list                  имя, роль, дата создания, последнее использование
  api-keys revoke <имя>          отозвать ключ

Роль (не больше одной; без роли — «старый» ключ, legacy):
  --space <пространство>         ключ работает только в этом пространстве
  --system                       системный ключ: все пространства (службы)
  --admin                        ключ админа: все пространства и управление
                                 пространствами и ключами (/admin)
  --proxy                        ключ фронта, которому сервер верит в заголовке
                                 X-Remote-User
  --messages                     ключ одиночных писем: только /messages
    --from <адрес|@домен>        разрешённый From (можно несколько раз; обязателен)
    --webhook <url>              куда слать события писем
    --retention <дни>            сколько хранить запись о письме (по умолчанию 30)`;

// Роль messages из флагов; строка — ошибка
function parseMessagesRole (
  from: string[] | undefined, webhook: string | undefined, retention: string | undefined
): MessagesRole | string {
  const allowedFrom = (from || []).map(entry => entry.trim().toLowerCase());
  if (!allowedFrom.length) {
    return '--messages needs at least one --from <address|@domain>';
  }
  const bad = allowedFrom.find(entry => !/^[^@\s]*@[^@\s]+\.[^@\s]+$/.test(entry));
  if (bad) {
    return `Invalid --from "${bad}": give an address or @domain`;
  }
  if (webhook !== undefined && !/^https?:\/\/\S+$/.test(webhook)) {
    return `Invalid --webhook "${webhook}": give an http(s) URL`;
  }
  const retentionDays = retention === undefined ? undefined : Number(retention);
  if (retentionDays !== undefined && !(Number.isInteger(retentionDays) && retentionDays > 0)) {
    return `Invalid --retention "${retention}": give a number of days`;
  }
  return {
    allowedFrom,
    ...retentionDays ? { retentionDays } : {},
    ...webhook ? { webhookUrl: webhook } : {}
  };
}

async function main () {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      admin: { type: 'boolean' },
      from: { multiple: true, type: 'string' },
      help: { short: 'h', type: 'boolean' },
      messages: { type: 'boolean' },
      proxy: { type: 'boolean' },
      retention: { type: 'string' },
      space: { type: 'string' },
      system: { type: 'boolean' },
      webhook: { type: 'string' }
    }
  });
  const [command, name] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return 0;
  }
  if (['add', 'revoke', 'set-role'].includes(command) && !name) {
    console.error(`Usage: api-keys ${command} <name>`);
    return 2;
  }
  if (values.space !== undefined && !values.space.trim()) {
    console.error('Empty --space: give a space name');
    return 2;
  }
  let messages: MessagesRole | undefined;
  if (values.messages) {
    const parsed = parseMessagesRole(values.from, values.webhook, values.retention);
    if (typeof parsed === 'string') {
      console.error(parsed);
      return 2;
    }
    messages = parsed;
  } else if (values.from || values.webhook || values.retention) {
    console.error('--from, --webhook and --retention go with --messages');
    return 2;
  }
  const role: ApiKeyRole = {
    admin: values.admin, messages, proxy: values.proxy, space: values.space,
    system: values.system
  };
  if (command === 'set-role' && !role.admin && !role.messages && !role.proxy && !role.space &&
      !role.system) {
    console.error(
      'Usage: api-keys set-role <name> --space <space> | --system | --admin | --proxy | --messages'
    );
    return 2;
  }

  const config = readConfig();
  const pool = new RedisConnectionPoolImpl(config.server.redis, { max: 1, min: 1 });
  const repository = new ApiKeyRepository(pool, config.server.redis.prefixes);
  try {
    const spaces = new SpaceRepository(pool, config.server.redis.prefixes);
    if (role.space && !await spaces.get(role.space)) {
      console.error(`No space "${role.space}"`);
      return 1;
    }
    switch (command) {
      case 'add': {
        const key = await repository.add(name, role);
        if (!key) {
          console.error(`Key "${name}" already exists; revoke it first to issue a new one`);
          return 1;
        }
        console.log(key);
        return 0;
      }
      case 'set-role':
        if (!await repository.setRole(name, role)) {
          console.error(`No key "${name}"`);
          return 1;
        }
        console.log(`Role of "${name}" changed`);
        return 0;
      case 'list': {
        for (const record of await repository.list()) {
          console.log([
            record.name, describeRole(record), record.createdAt,
            record.lastUsedAt || 'never'
          ].join('\t'));
        }
        return 0;
      }
      case 'revoke':
        if (!await repository.revoke(name)) {
          console.error(`No key "${name}"`);
          return 1;
        }
        console.log(`Revoked "${name}"`);
        return 0;
      default:
        console.error(`Unknown command "${command}"\n\n${usage}`);
        return 2;
    }
  } finally {
    await pool.close();
  }
}

main().then(code => {
  process.exitCode = code;
}, error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
