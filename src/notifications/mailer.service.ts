import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer, { Transporter } from 'nodemailer';
import { MailTransport } from '../config/env.validation';
import {
  DepositReceiptJobPayload,
  TransferReceiptJobPayload,
} from './notification-jobs.interface';

@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);
  private readonly mode: MailTransport;
  private readonly transporter: Transporter | null;
  private readonly fromAddress: string;

  constructor(private readonly configService: ConfigService) {
    this.mode = this.configService.get<MailTransport>('MAIL_TRANSPORT', MailTransport.Smtp);
    this.fromAddress = this.configService.get<string>(
      'SMTP_FROM',
      'no-reply@wallet-ledger.local',
    );

    if (this.mode === MailTransport.Smtp) {
      const host = this.configService.get<string>('SMTP_HOST', 'localhost');
      const port = this.configService.get<number>('SMTP_PORT', 1025);
      const user = this.configService.get<string>('SMTP_USER');
      const pass = this.configService.get<string>('SMTP_PASS');

      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: user && pass ? { user, pass } : undefined,
        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
      });
    } else {
      this.transporter = null;
      this.logger.log('Mailer running in log transport mode (no external SMTP required)');
    }
  }

  async sendTransferReceipt(payload: TransferReceiptJobPayload): Promise<void> {
    if (!this.transporter) {
      this.logger.log(
        `[RECEIPT:TRANSFER] ref=${payload.reference} amount=${payload.formattedAmount} ${payload.currency} from=${payload.senderEmail} to=${payload.recipientEmail}`,
      );
      return;
    }

    const noteLine = payload.note ? `\nNote: ${payload.note}` : '';

    await Promise.all([
      this.transporter.sendMail({
        from: this.fromAddress,
        to: payload.senderEmail,
        subject: `Transfer Sent: ${payload.formattedAmount} ${payload.currency}`,
        text:
          `Hi ${payload.senderName},\n\n` +
          `You sent ${payload.formattedAmount} ${payload.currency} to ${payload.recipientName} (${payload.recipientEmail}).\n` +
          `Reference: ${payload.reference}${noteLine}\n` +
          `Date: ${payload.createdAt}\n`,
      }),
      this.transporter.sendMail({
        from: this.fromAddress,
        to: payload.recipientEmail,
        subject: `Transfer Received: ${payload.formattedAmount} ${payload.currency}`,
        text:
          `Hi ${payload.recipientName},\n\n` +
          `You received ${payload.formattedAmount} ${payload.currency} from ${payload.senderName} (${payload.senderEmail}).\n` +
          `Reference: ${payload.reference}${noteLine}\n` +
          `Date: ${payload.createdAt}\n`,
      }),
    ]);

    this.logger.debug(`Sent transfer receipt emails for reference=${payload.reference}`);
  }

  async sendDepositReceipt(payload: DepositReceiptJobPayload): Promise<void> {
    if (!this.transporter) {
      this.logger.log(
        `[RECEIPT:DEPOSIT] ref=${payload.reference} amount=${payload.formattedAmount} ${payload.currency} to=${payload.recipientEmail}`,
      );
      return;
    }

    await this.transporter.sendMail({
      from: this.fromAddress,
      to: payload.recipientEmail,
      subject: `Deposit Credited: ${payload.formattedAmount} ${payload.currency}`,
      text:
        `Hi ${payload.recipientName},\n\n` +
        `Your wallet has been credited with ${payload.formattedAmount} ${payload.currency}.\n` +
        `Deposit Reference: ${payload.depositReference}\n` +
        `Ledger Reference: ${payload.reference}\n` +
        `Date: ${payload.createdAt}\n`,
    });

    this.logger.debug(`Sent deposit receipt email for reference=${payload.reference}`);
  }
}
