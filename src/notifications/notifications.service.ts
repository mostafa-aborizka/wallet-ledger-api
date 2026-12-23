import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConnectionOptions, Job, Queue, Worker } from 'bullmq';
import { MailerService } from './mailer.service';
import {
  DepositReceiptJobPayload,
  NOTIFICATION_JOB_NAMES,
  RECEIPT_NOTIFICATIONS_QUEUE,
  TransferReceiptJobPayload,
} from './notification-jobs.interface';

type NotificationJobPayload = TransferReceiptJobPayload | DepositReceiptJobPayload;

function parseBullMqConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath ? Number.parseInt(dbPath, 10) : 0;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isNaN(db) ? 0 : db,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly connection: ConnectionOptions;
  private queue!: Queue<NotificationJobPayload>;
  private worker!: Worker<NotificationJobPayload>;

  constructor(
    private readonly configService: ConfigService,
    private readonly mailerService: MailerService,
  ) {
    const redisUrl = this.configService.getOrThrow<string>('REDIS_URL');
    this.connection = parseBullMqConnection(redisUrl);
  }

  onModuleInit(): void {
    this.queue = new Queue<NotificationJobPayload>(RECEIPT_NOTIFICATIONS_QUEUE, {
      connection: this.connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: { count: 100 },
        // Keep exhausted failed jobs in Redis so operators can inspect/replay them (dead-letter set)
        removeOnFail: false,
      },
    });

    this.worker = new Worker<NotificationJobPayload>(
      RECEIPT_NOTIFICATIONS_QUEUE,
      async (job: Job<NotificationJobPayload>) => {
        await this.processJob(job);
      },
      {
        connection: this.connection,
        concurrency: 5,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.debug(`Notification job completed: ${job.name} (${job.id})`);
    });

    this.worker.on('failed', (job, err) => {
      const attemptsMade = job?.attemptsMade ?? 0;
      const maxAttempts = job?.opts.attempts ?? 1;
      if (attemptsMade >= maxAttempts) {
        this.logger.error(
          `[DEAD-LETTER] Notification job permanently failed after ${attemptsMade} attempts: ${job?.name} (${job?.id}) - ${err.message}`,
        );
      } else {
        this.logger.warn(
          `Notification job failed (attempt ${attemptsMade}/${maxAttempts}), retrying with exponential backoff: ${job?.name} (${job?.id}) - ${err.message}`,
        );
      }
    });

    this.logger.log(`BullMQ queue & worker started: ${RECEIPT_NOTIFICATIONS_QUEUE}`);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
    if (this.queue) {
      await this.queue.close();
    }
    this.logger.log(`BullMQ queue & worker stopped: ${RECEIPT_NOTIFICATIONS_QUEUE}`);
  }

  async enqueueTransferReceipt(payload: TransferReceiptJobPayload): Promise<void> {
    try {
      await this.queue.add(NOTIFICATION_JOB_NAMES.TRANSFER_RECEIPT, payload, {
        jobId: `transfer-receipt-${payload.transactionId}`,
      });
    } catch (error) {
      this.logger.error(
        `Failed to enqueue transfer receipt for tx=${payload.transactionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async enqueueDepositReceipt(payload: DepositReceiptJobPayload): Promise<void> {
    try {
      await this.queue.add(NOTIFICATION_JOB_NAMES.DEPOSIT_RECEIPT, payload, {
        jobId: `deposit-receipt-${payload.transactionId}`,
      });
    } catch (error) {
      this.logger.error(
        `Failed to enqueue deposit receipt for tx=${payload.transactionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  getQueue(): Queue<NotificationJobPayload> {
    return this.queue;
  }

  private async processJob(job: Job<NotificationJobPayload>): Promise<void> {
    if (job.name === NOTIFICATION_JOB_NAMES.TRANSFER_RECEIPT) {
      await this.mailerService.sendTransferReceipt(job.data as TransferReceiptJobPayload);
      return;
    }

    if (job.name === NOTIFICATION_JOB_NAMES.DEPOSIT_RECEIPT) {
      await this.mailerService.sendDepositReceipt(job.data as DepositReceiptJobPayload);
      return;
    }

    this.logger.warn(`Ignoring unknown notification job name: ${job.name}`);
  }
}
