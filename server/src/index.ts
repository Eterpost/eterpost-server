import path from 'node:path';
import { readConfig } from './readConfig.js';
import { validateConfig } from './validateConfig.js';
import { RedisMailingRepository } from './RedisMailingRepository.js';
import { createExpressServer } from './createExpressServer.js';
import { setupRoutes } from './routes.js';
import { MailingExecutor } from './MailingExecutor.js';
import { ConsoleMailSender } from './ConsoleMailSender.js';
import { Logger } from './Logger.js';
import { MailingStateManager } from './MailingStateManager.js';
import { SmtpMailSender } from './SmtpMailSender.js';
import { RedisAddressStatsRepository } from './RedisAddressStatsRepository.js';
import { RedisConnectionPoolImpl } from './RedisConnectionPool.js';
import { FailureCounter } from './FailureCounter.js';
import { ReceiverListFilter } from './ReceiverListFilter.js';
import { RedisSubscriptionRequestRepository } from './RedisSubscriptionRequestRepository.js';
import { RedisSorterStatusRepository } from './RedisSorterStatusRepository.js';
import { readHandlebarsTemplate } from './templates/readTemplate.js';
import { ApiKeyRepository } from './ApiKeyRepository.js';
import { SpaceRepository } from './SpaceRepository.js';
import { migrateMailingsToDefaultSpace } from './migrateSpaces.js';
import { AttachmentStore } from './AttachmentStore.js';
import { getAttachmentsConfig } from './attachments.js';
import { MessageRepository } from './messages/MessageRepository.js';
import { MessageService } from './messages/MessageService.js';
import { ConsoleMessageTransport, SmtpMessageTransport } from './messages/MessageTransport.js';


async function main () {
  const config = readConfig();
  // Будет исключение, если конфиг некорректный
  validateConfig(config);

  const redisConnectionPool = new RedisConnectionPoolImpl(
    config.server.redis, config.server.redis.pool
  );
  const mailingRepository = new RedisMailingRepository(
    redisConnectionPool, config.server.redis.prefixes
  );
  const addressStatsRepository = new RedisAddressStatsRepository(
    redisConnectionPool, config.server.redis.prefixes
  );
  const subscriptionRepository = new RedisSubscriptionRequestRepository(
    redisConnectionPool, config.server.subscription.requestTTL
  );
  const sorterStatusRepository = new RedisSorterStatusRepository(
    redisConnectionPool, config.server.redis.prefixes
  );
  const apiKeyRepository = new ApiKeyRepository(
    redisConnectionPool, config.server.redis.prefixes
  );
  const spaceRepository = new SpaceRepository(
    redisConnectionPool, config.server.redis.prefixes
  );
  const failureCounter = new FailureCounter(mailingRepository, addressStatsRepository);
  const receiverListFilter = new ReceiverListFilter(addressStatsRepository);
  const logger = new Logger(config.server.logLevel);
  if (!config.server.subscription.url) {
    logger.error(
      'server.subscription.url is not set: letters confirming a subscription ' +
      'will have no link to the subscription pages'
    );
  }
  if (!config.server.auth?.required) {
    logger.warn(
      'server.auth.required is not true: requests without an API key are allowed and logged'
    );
  }
  const sender = config.server.fakeSender ? new ConsoleMailSender() : new SmtpMailSender({
    ...config.server.smtp,
    from: config.server.mail.from
  });
  const attachmentStore = new AttachmentStore(path.resolve(getAttachmentsConfig(config).dir));
  if (!await attachmentStore.init()) {
    logger.error(
      `Attachment directory ${attachmentStore.dir} is not writable: attachments are off`
    );
  }
  const executor = new MailingExecutor(
    sender,
    mailingRepository,
    addressStatsRepository,
    spaceRepository,
    logger,
    config,
    attachmentStore
  );
  const stateManager = new MailingStateManager(
    executor,
    logger,
    mailingRepository,
    config
  );
  const messageService = new MessageService(
    new MessageRepository(redisConnectionPool, config.server.redis.prefixes),
    config.server.fakeSender ? new ConsoleMessageTransport() : new SmtpMessageTransport(
      config.server.smtp
    ),
    apiKeyRepository, logger, { serviceFrom: config.server.mail.from }
  );
  messageService.start();
  const migrated = await migrateMailingsToDefaultSpace(mailingRepository);
  if (migrated > 0) {
    logger.info(`Moved ${migrated} mailings to the default space`);
  }
  await stateManager.initialize();
  const app = createExpressServer(config.server);
  setupRoutes(
    config, app, mailingRepository, stateManager, logger, executor, failureCounter,
    subscriptionRepository, sender, readHandlebarsTemplate('confirm-subscription.hbs'),
    receiverListFilter, sorterStatusRepository, apiKeyRepository, addressStatsRepository,
    spaceRepository, config.server.auth?.admins ?? [], attachmentStore, messageService
  );
  const { host, port } = config.server;
  await new Promise<void>((resolve, reject) => {
    // host не задан — все интерфейсы
    app.listen(port, host, error => error ? reject(error) : resolve());
  });
  logger.info(`Listening on ${host || '*'}:${port}`);
}

main().catch(error => {
  console.error('Fatal: ', error);
  process.exit(1);
});
