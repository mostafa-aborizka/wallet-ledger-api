import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Currency,
  DepositIntentStatus,
  LedgerTransactionStatus,
  LedgerTransactionType,
  Prisma,
  WalletType,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { formatMinorUnits, minorUnitsToString } from '../common/utils/money.util';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateDepositIntentDto } from './dto/create-deposit-intent.dto';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import { verifyWebhookSignature } from './webhook-signature.util';

export const TREASURY_EGP_CODE = 'TREASURY_EGP';
const DEPOSIT_INTENT_TTL_MS = 30 * 60 * 1000; // 30 minutes

export interface DepositIntentResponse {
  depositId: string;
  reference: string;
  walletId: string;
  currency: Currency;
  amount: string;
  formattedAmount: string;
  status: DepositIntentStatus;
  expiresAt: string;
  createdAt: string;
}

export interface WebhookProcessingResponse {
  received: true;
  deduplicated: boolean;
  externalEventId: string;
  depositReference: string;
  status?: DepositIntentStatus;
  transactionId?: string;
}

interface LockedDepositIntentRow {
  id: string;
  wallet_id: string;
  amount: bigint | string;
  currency: Currency;
  reference: string;
  status: DepositIntentStatus;
  expires_at: Date;
}

interface LockedWalletRow {
  id: string;
  balance: bigint | string;
}

@Injectable()
export class WebhooksService implements OnModuleInit {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly signingSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly notificationsService: NotificationsService,
  ) {
    this.signingSecret = this.configService.getOrThrow<string>('WEBHOOK_SIGNING_SECRET');
  }

  async onModuleInit(): Promise<void> {
    await this.prisma.wallet.upsert({
      where: { code: TREASURY_EGP_CODE },
      update: {},
      create: {
        code: TREASURY_EGP_CODE,
        type: WalletType.TREASURY,
        currency: Currency.EGP,
        balance: 0n,
      },
    });
    this.logger.log(`Ensured system wallet exists: ${TREASURY_EGP_CODE}`);
  }

  async createDepositIntent(
    userId: string,
    dto: CreateDepositIntentDto,
  ): Promise<DepositIntentResponse> {
    const wallet = await this.prisma.wallet.findUnique({
      where: {
        userId_currency: {
          userId,
          currency: Currency.EGP,
        },
      },
      select: { id: true, currency: true },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found for authenticated user');
    }

    const amount = BigInt(dto.amount);
    const reference = `dep_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + DEPOSIT_INTENT_TTL_MS);

    const intent = await this.prisma.depositIntent.create({
      data: {
        walletId: wallet.id,
        amount,
        currency: wallet.currency,
        reference,
        status: DepositIntentStatus.PENDING,
        expiresAt,
      },
    });

    return {
      depositId: intent.id,
      reference: intent.reference,
      walletId: intent.walletId,
      currency: intent.currency,
      amount: minorUnitsToString(intent.amount),
      formattedAmount: formatMinorUnits(intent.amount),
      status: intent.status,
      expiresAt: intent.expiresAt.toISOString(),
      createdAt: intent.createdAt.toISOString(),
    };
  }

  async handlePaymentWebhook(params: {
    rawBody: Buffer | undefined;
    timestampHeader: string | undefined;
    signatureHeader: string | undefined;
    dto: PaymentWebhookDto;
  }): Promise<WebhookProcessingResponse> {
    const { rawBody, timestampHeader, signatureHeader, dto } = params;

    // Step 1: Verify HMAC-SHA256 signature on exact raw bytes + 5-minute replay window
    const verification = verifyWebhookSignature({
      rawBody,
      timestampHeader,
      signatureHeader,
      secret: this.signingSecret,
    });

    if (!verification.valid) {
      throw new UnauthorizedException(verification.reason ?? 'Invalid webhook signature');
    }

    // Step 2: Deduplicate event & atomically post double-entry deposit from TREASURY_EGP
    try {
      const outcome = await this.prisma.$transaction(
        async (tx) => {
          await tx.webhookEvent.create({
            data: {
              externalEventId: dto.externalEventId,
              provider: dto.provider,
              eventType: dto.eventType,
              payload: dto as unknown as Prisma.InputJsonValue,
            },
          });

          const intents = await tx.$queryRaw<LockedDepositIntentRow[]>`
            SELECT id, wallet_id, amount, currency, reference, status, expires_at
            FROM "deposit_intents"
            WHERE reference = ${dto.depositReference}
            FOR UPDATE
          `;

          const intent = intents[0];
          if (!intent) {
            throw new NotFoundException(`Deposit intent not found: ${dto.depositReference}`);
          }

          if (intent.status !== DepositIntentStatus.PENDING) {
            return {
              response: {
                received: true as const,
                deduplicated: false,
                externalEventId: dto.externalEventId,
                depositReference: dto.depositReference,
                status: intent.status,
              },
              receiptPayload: null,
            };
          }

          if (dto.eventType === 'payment.failed') {
            await tx.depositIntent.update({
              where: { id: intent.id },
              data: { status: DepositIntentStatus.FAILED },
            });

            return {
              response: {
                received: true as const,
                deduplicated: false,
                externalEventId: dto.externalEventId,
                depositReference: dto.depositReference,
                status: DepositIntentStatus.FAILED,
              },
              receiptPayload: null,
            };
          }

          const expectedAmount = BigInt(intent.amount);
          const incomingAmount = BigInt(dto.amount);
          if (expectedAmount !== incomingAmount || intent.currency !== dto.currency) {
            throw new BadRequestException('Webhook amount or currency does not match deposit intent');
          }

          const treasury = await tx.wallet.findUnique({
            where: { code: TREASURY_EGP_CODE },
            select: { id: true },
          });

          if (!treasury) {
            throw new InternalServerErrorException('System TREASURY_EGP wallet is not seeded');
          }

          // Deterministic ascending UUID lock order across TREASURY and user wallet
          const lockedWallets = await tx.$queryRaw<LockedWalletRow[]>`
            SELECT id, balance
            FROM "wallets"
            WHERE id IN (${treasury.id}::uuid, ${intent.wallet_id}::uuid)
            ORDER BY id ASC
            FOR UPDATE
          `;

          const lockedTreasury = lockedWallets.find((w) => w.id === treasury.id);
          const lockedUserWallet = lockedWallets.find((w) => w.id === intent.wallet_id);

          if (!lockedTreasury || !lockedUserWallet) {
            throw new NotFoundException('Required wallet not found during deposit posting');
          }

          const newTreasuryBalance = BigInt(lockedTreasury.balance) - incomingAmount;
          const newUserBalance = BigInt(lockedUserWallet.balance) + incomingAmount;

          await tx.wallet.update({
            where: { id: treasury.id },
            data: { balance: newTreasuryBalance },
          });

          const updatedUserWallet = await tx.wallet.update({
            where: { id: intent.wallet_id },
            data: { balance: newUserBalance },
            include: {
              user: {
                select: { email: true, fullName: true },
              },
            },
          });

          await tx.depositIntent.update({
            where: { id: intent.id },
            data: { status: DepositIntentStatus.COMPLETED },
          });

          const ledgerReference = `dep_tx_${intent.reference}`;
          const ledgerTx = await tx.ledgerTransaction.create({
            data: {
              type: LedgerTransactionType.DEPOSIT,
              status: LedgerTransactionStatus.POSTED,
              reference: ledgerReference,
              description: `Deposit via ${dto.provider}`,
              metadata: {
                depositIntentId: intent.id,
                depositReference: intent.reference,
                externalEventId: dto.externalEventId,
                provider: dto.provider,
              },
            },
          });

          // Double-entry posting: TREASURY (-amount) + User (+amount) === 0
          await tx.ledgerEntry.createMany({
            data: [
              {
                transactionId: ledgerTx.id,
                walletId: treasury.id,
                amount: -incomingAmount,
                balanceAfter: newTreasuryBalance,
              },
              {
                transactionId: ledgerTx.id,
                walletId: intent.wallet_id,
                amount: incomingAmount,
                balanceAfter: newUserBalance,
              },
            ],
          });

          return {
            response: {
              received: true as const,
              deduplicated: false,
              externalEventId: dto.externalEventId,
              depositReference: dto.depositReference,
              status: DepositIntentStatus.COMPLETED,
              transactionId: ledgerTx.id,
            },
            receiptPayload: updatedUserWallet.user
              ? {
                  transactionId: ledgerTx.id,
                  reference: ledgerTx.reference,
                  depositReference: intent.reference,
                  amount: minorUnitsToString(incomingAmount),
                  formattedAmount: formatMinorUnits(incomingAmount),
                  currency: intent.currency,
                  recipientEmail: updatedUserWallet.user.email,
                  recipientName: updatedUserWallet.user.fullName,
                  createdAt: ledgerTx.createdAt.toISOString(),
                }
              : null,
          };
        },
        { timeout: 10_000 },
      );

      // Step 3: Post-commit async receipt notification via BullMQ
      if (outcome.receiptPayload) {
        await this.notificationsService.enqueueDepositReceipt(outcome.receiptPayload);
      }

      return outcome.response;
    } catch (error) {
      // Duplicate externalEventId -> idempotent 200 OK without double-crediting
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return {
          received: true,
          deduplicated: true,
          externalEventId: dto.externalEventId,
          depositReference: dto.depositReference,
        };
      }
      throw error;
    }
  }
}
