import { createTransport, Transporter } from 'nodemailer';
import { SmtpMailSenderConfig } from '../SmtpMailSender.js';
import { SmtpReply } from './Message.js';


export interface OutgoingMessage {
  envelopeFrom: string;
  from: { address: string, name: string };
  headers: { [name: string]: string };
  html?: string;
  messageId: string;
  replyTo?: string;
  subject: string;
  text?: string;
  to: { address: string, name: string };
}

/**
 * Отказ SMTP-сервера или ошибка соединения. temporary — стоит повторить:
 * ответ 4xx, нет ответа, обрыв соединения (в том числе после DATA)
 */
export class SendError extends Error {
  constructor (readonly reply: SmtpReply, readonly temporary: boolean) {
    super(reply.response);
    this.name = 'SendError';
  }
}

export interface MessageTransport {
  /** Ответ сервера, принявшего письмо; отказ или ошибка — SendError */
  send (message: OutgoingMessage): Promise<SmtpReply>;
}

/** Код ответа SMTP из начала строки ответа */
export function replyCode (response: string | undefined): number | undefined {
  const match = /^([2-5]\d\d)\b/.exec(response || '');
  return match ? Number(match[1]) : undefined;
}

export class SmtpMessageTransport implements MessageTransport {
  private transport: Transporter;

  constructor (config: Omit<SmtpMailSenderConfig, 'from'>) {
    // Таймауты короче блокировки письма в MessageService (10 мин)
    this.transport = createTransport({
      auth: config.auth,
      connectionTimeout: 30 * 1000,
      greetingTimeout: 30 * 1000,
      host: config.host,
      name: config.name,
      pool: true,
      port: Number(config.port),
      secure: config.secure,
      socketTimeout: 2 * 60 * 1000
    });
  }

  async send (message: OutgoingMessage): Promise<SmtpReply> {
    try {
      const info = await this.transport.sendMail({
        envelope: { from: message.envelopeFrom, to: [message.to.address] },
        from: message.from,
        headers: message.headers,
        html: message.html,
        messageId: `<${message.messageId}>`,
        replyTo: message.replyTo,
        subject: message.subject,
        text: message.text,
        to: message.to
      });
      const response = String(info.response || '');
      return { code: replyCode(response), response };
    } catch (error: any) {
      const code: number | undefined = error.responseCode || replyCode(error.response);
      const response = String(error.response || error.message || error);
      // Без кода — ошибка соединения или таймаут: письмо могло и уйти, но повтор
      // с тем же Message-ID лучше потери
      throw new SendError({ code, response }, !code || code < 500);
    }
  }
}

/**
 * Вместо отправки пишет в консоль получателя и тему (server.fakeSender)
 */
export class ConsoleMessageTransport implements MessageTransport {
  async send (message: OutgoingMessage): Promise<SmtpReply> {
    console.log(`Message to ${message.to.address}: ${message.subject}`);
    return { code: 250, response: '250 written to the console' };
  }
}
