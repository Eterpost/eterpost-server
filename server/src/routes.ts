import express, { Express, Request, Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MailingRepository } from './MailingRepository.js';
import { MailingExecutor } from './MailingExecutor.js';
import { getMailings } from './controllers/getMailings.js';
import { getMailing } from './controllers/getMailing.js';
import { addMailing } from './controllers/addMailing.js';
import { updateMailing } from './controllers/updateMailing.js';
import { Logger } from './Logger.js';
import { MailingStateManager } from './MailingStateManager.js';
import { getReceivers } from './controllers/getReceivers.js';
import { getReceiverFields } from './controllers/getReceiverFields.js';
import { deleteMailing } from './controllers/deleteMailing.js';
import { sendTestEmail } from './controllers/sendTestEmail.js';
import { getMe, setupAdminRoutes } from './controllers/admin.js';
import { previewEmail } from './controllers/previewEmail.js';
import { previewDraft } from './controllers/previewDraft.js';
import { getSpaces } from './controllers/getSpaces.js';
import { restoreExcluded } from './controllers/restoreExcluded.js';
import { trackClick, trackOpen } from './controllers/tracking.js';
import { getResults } from './controllers/getResults.js';
import { AddressStatsRepository } from './AddressStatsRepository.js';
import { getFailedReceivers } from './controllers/getFailedReceivers.js';
import { FailureCounter } from './FailureCounter.js';
import { ReceiverListFilter } from './ReceiverListFilter.js';
import { createRetryMailing } from './controllers/createRetryMailing.js';
import {
  requestSubscription, SubscribeTemplateContext
} from './controllers/requestSubscription.js';
import { SubscriptionRequestRepository } from './SubscriptionRequestRepository.js';
import { MailSender } from './MailSender.js';
import { Template } from './templates/Template.js';
import { subscribe } from './controllers/subscribe.js';
import { unsubscribe } from './controllers/unsubscribe.js';
import { deleteReceiver } from './controllers/deleteReceiver.js';
import { unsubscribeFromAll } from './controllers/unsubscribeFromAll.js';
import { getSorterStatus } from './controllers/getSorterStatus.js';
import { RedisSorterStatusRepository } from './RedisSorterStatusRepository.js';
import { openApiDocument, swaggerUiHtml, swaggerUiInit } from './openapi.js';
import { ApiKeyRepository } from './ApiKeyRepository.js';
import { apiKeyAuth } from './middleware/apiKeyAuth.js';
import { SpaceRepository } from './SpaceRepository.js';
import { loadMailing } from './middleware/loadMailing.js';
import { AttachmentStore } from './AttachmentStore.js';
import { MessageService } from './messages/MessageService.js';
import { getMessage, reportMessageEvent, sendMessage } from './controllers/messages.js';
import { getAttachmentsConfig } from './attachments.js';
import {
  checkAttachmentsBeforeStart, deleteAttachment, downloadAttachment, rawAttachmentBody,
  requireAttachmentStore, uploadAttachment
} from './controllers/attachments.js';


export function setupRoutes (
  config: any, app: Express, repository: MailingRepository, stateManager: MailingStateManager,
  logger: Logger, executor: MailingExecutor, failureCounter: FailureCounter,
  subscriptionRepository: SubscriptionRequestRepository, sender: MailSender,
  subscribeTemplate: Template<SubscribeTemplateContext>, receiverListFilter: ReceiverListFilter,
  sorterStatusRepository: RedisSorterStatusRepository, apiKeyRepository: ApiKeyRepository,
  addressStatsRepository: AddressStatsRepository, spaceRepository: SpaceRepository,
  admins: string[], attachmentStore?: AttachmentStore, messageService?: MessageService
) {
  app.use(apiKeyAuth(
    apiKeyRepository, logger, config.server.auth || {}, isApiDocsRequest, spaceRepository, admins
  ));
  // Каждый маршрут с номером рассылки получает её через loadMailing: он
  // проверяет пространство рассылки
  const mailing = loadMailing(repository);
  const mailingById = loadMailing(repository, 'mailingId');
  app.get('/me', getMe());
  setupAdminRoutes(app, spaceRepository, apiKeyRepository, repository, logger);
  app.get('/spaces', getSpaces(spaceRepository));
  app.get('/mailings', getMailings(repository));
  app.get('/mailings/:id', mailing, getMailing(repository, config));
  app.post('/mailings', addMailing(
    config, repository, logger, receiverListFilter, attachmentStore
  ));
  app.post('/mailings/unsubscribe', unsubscribeFromAll(repository, logger));
  app.post('/mailings/create-retry', createRetryMailing(
    config, repository, logger, failureCounter, attachmentStore
  ));
  app.put('/mailings/:id', mailing, checkAttachmentsBeforeStart(executor), updateMailing(
    repository, stateManager, logger, receiverListFilter
  ));
  app.get('/mailings/:id/receivers', mailing, getReceivers(repository));
  app.get('/mailings/:id/receiver-fields', mailing, getReceiverFields());
  app.get('/mailings/:id/failed-receivers', mailing, getFailedReceivers(failureCounter));
  app.get('/mailings/:id/results', mailing, getResults(repository, failureCounter));
  app.post('/mailings/:id/send-test-email', mailing, sendTestEmail(executor, logger));
  app.post('/mailings/:id/preview', mailing, previewEmail(executor));
  app.post('/preview', previewDraft(config, executor));
  app.post('/mailings/:id/restore-excluded', mailing, restoreExcluded(
    repository, addressStatsRepository, logger
  ));
  app.delete('/mailings/:id', mailing, deleteMailing(repository, logger, attachmentStore));
  // Без хранилища маршруты вложений отвечают 503 (requireAttachmentStore)
  const { maxSize } = getAttachmentsConfig(config);
  const store = requireAttachmentStore(attachmentStore);
  app.post('/mailings/:id/attachments', mailing, store, rawAttachmentBody(maxSize),
    uploadAttachment(repository, attachmentStore!, maxSize, logger));
  app.get('/mailings/:id/attachments/:attachmentId', mailing, store,
    downloadAttachment(attachmentStore!));
  app.delete('/mailings/:id/attachments/:attachmentId', mailing, store,
    deleteAttachment(repository, attachmentStore!, logger));
  app.post('/mailings/:mailingId/requestSubscription', mailingById, requestSubscription(
    subscriptionRepository, logger, sender, subscribeTemplate, config.server.subscription
  ));
  app.post('/mailings/:mailingId/subscribe', mailingById, subscribe(
    subscriptionRepository, logger
  ));
  app.post('/mailings/:mailingId/unsubscribe', mailingById, unsubscribe(
    subscriptionRepository, repository, logger
  ));
  app.delete('/mailings/:mailingId/receivers/:receiverId', mailingById, deleteReceiver(logger));
  app.post('/messages', sendMessage(messageService));
  app.get('/messages/:id', getMessage(messageService));
  app.post('/messages/:id/events', reportMessageEvent(messageService));
  app.get('/sorter/status', getSorterStatus(sorterStatusRepository, config));
  app.post('/tracking/open', trackOpen(repository));
  app.post('/tracking/click', trackClick(repository));

  setupApiDocs(app);
}

// Описание API открыто без ключа: ключ вводится в Swagger UI кнопкой Authorize
function isApiDocsRequest (req: Request): boolean {
  return req.path === '/openapi.json' || req.path === '/docs' || req.path.startsWith('/docs/');
}

/**
 * Описание API: /openapi.json и Swagger UI на /docs/
 */
export function setupApiDocs (app: Express) {
  app.get('/openapi.json', (req: Request, res: Response) => {
    res.json(openApiDocument);
  });
  // Express сопоставляет /docs и /docs/ одному маршруту. Без слэша — относительный
  // редирект: за nginx (/api/docs) он приведёт на /api/docs/
  app.get('/docs', (req: Request, res: Response) => {
    if (req.path.endsWith('/')) {
      res.type('html').send(swaggerUiHtml);
    } else {
      res.redirect(301, 'docs/');
    }
  });
  app.get('/docs/init.js', (req: Request, res: Response) => {
    res.type('js').send(swaggerUiInit);
  });
  const swaggerUiDir = path.dirname(
    fileURLToPath(import.meta.resolve('swagger-ui-dist/swagger-ui-bundle.js'))
  );
  app.use('/docs', express.static(swaggerUiDir, { index: false }));
}
