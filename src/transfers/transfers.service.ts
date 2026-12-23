import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Currency,
  IdempotencyStatus,
  LedgerTransactionStatus,
  LedgerTransactionType,
  Prisma,
  WalletType,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  hashTransferPayload,
  validateIdempotencyKey,
} from '../common/utils/idempotency.util';
import { formatMinorUnits, minorUnitsToString } from '../common/utils/money.util';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTransferDto } from './dto/create-transfer.dto';

export interface TransferResponseBody {
  transactionId: string;
  reference: string;
  type: LedgerTransactionType;
  status: LedgerTransactionStatus;
  currency: Currency;
  amount: string;
  formattedAmount: string;
  senderWalletId: string;
  recipientWalletId: string;
  senderBalanceAfter: string;
  formattedSenderBalanceAfter: string;
  note: string | null;
  createdAt: string;
}

export interface TransferExecutionResult {
  statusCode: number;
  body: TransferResponseBody;
  replayed: boolean;
}

interface LockedWalletRow {
  id: string;
  user_id: string | null;
  type: WalletType;
  currency: Currency;
  balance: bigint | string;
}

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class TransfersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async createTransfer(
    senderUserId: string,
    rawIdempotencyKey: string | undefined,
    dto: CreateTransferDto,
  ): Promise<TransferExecutionResult> {
    const idempotencyKey = validateIdempotencyKey(rawIdempotencyKey);

    if (!dto.recipientWalletId && !dto.recipientEmail) {
      throw new BadRequestException(
        'Either recipientWalletId or recipientEmail must be provided',
      );
    }

    const senderWallet = await this.prisma.wallet.findUnique({
      where: {
        userId_currency: {
          userId: senderUserId,
          currency: Currency.EGP,
        },
      },
      select: {
        id: true,
        currency: true,
        type: true,
        user: { select: { email: true, fullName: true } },
      },
    });

    if (!senderWallet) {
      throw new NotFoundException('Sender wallet not found');
    }

    const recipientWallet = await this.resolveRecipientWallet(dto);

    if (recipientWallet.type !== WalletType.USER) {
      throw new BadRequestException('Cannot transfer directly to a system wallet');
    }

    if (recipientWallet.id === senderWallet.id) {
      throw new BadRequestException('Cannot transfer funds to your own wallet');
    }

    if (recipientWallet.currency !== senderWallet.currency) {
      throw new BadRequestException('Cross-currency transfers are not supported');
    }

    const transferAmount = BigInt(dto.amount);
    const normalizedNote = dto.note?.trim() || null;

    const requestHash = hashTransferPayload({
      senderWalletId: senderWallet.id,
      recipientWalletId: recipientWallet.id,
      amount: transferAmount,
      currency: senderWallet.currency,
      note: normalizedNote,
    });

    // Step 1: Claim the idempotency key (IN_PROGRESS) or handle replay/conflict
    const claimResult = await this.claimOrReplayIdempotencyKey(
      senderUserId,
      idempotencyKey,
      requestHash,
    );

    if (claimResult.replayed) {
      return claimResult.result;
    }

    const claimedKeyId = claimResult.claimedKeyId;

    // Step 2: Execute locked double-entry transfer + mark idempotency key COMPLETED atomically
    try {
      const responseBody = await this.prisma.$transaction(
        async (tx) => {
          // Lock BOTH wallets in deterministic ascending UUID order to eliminate A<->B deadlocks
          const lockedWallets = await tx.$queryRaw<LockedWalletRow[]>`
            SELECT id, user_id, type, currency, balance
            FROM "wallets"
            WHERE id IN (${senderWallet.id}::uuid, ${recipientWallet.id}::uuid)
            ORDER BY id ASC
            FOR UPDATE
          `;

          if (lockedWallets.length !== 2) {
            throw new NotFoundException('One or more wallets could not be found');
          }

          const lockedSender = lockedWallets.find((w) => w.id === senderWallet.id);
          const lockedRecipient = lockedWallets.find((w) => w.id === recipientWallet.id);

          if (!lockedSender || !lockedRecipient) {
            throw new NotFoundException('One or more wallets could not be found');
          }

          const senderBalance = BigInt(lockedSender.balance);
          const recipientBalance = BigInt(lockedRecipient.balance);

          if (senderBalance < transferAmount) {
            throw new UnprocessableEntityException('Insufficient funds');
          }

          const newSenderBalance = senderBalance - transferAmount;
          const newRecipientBalance = recipientBalance + transferAmount;

          await tx.wallet.update({
            where: { id: senderWallet.id },
            data: { balance: newSenderBalance },
          });

          await tx.wallet.update({
            where: { id: recipientWallet.id },
            data: { balance: newRecipientBalance },
          });

          const reference = `trf_${randomUUID()}`;
          const ledgerTx = await tx.ledgerTransaction.create({
            data: {
              type: LedgerTransactionType.TRANSFER,
              status: LedgerTransactionStatus.POSTED,
              reference,
              description: normalizedNote,
              metadata: {
                senderWalletId: senderWallet.id,
                recipientWalletId: recipientWallet.id,
                idempotencyKey,
              },
            },
          });

          // Double-entry posting: -amount on sender, +amount on recipient (sum === 0)
          await tx.ledgerEntry.createMany({
            data: [
              {
                transactionId: ledgerTx.id,
                walletId: senderWallet.id,
                amount: -transferAmount,
                balanceAfter: newSenderBalance,
              },
              {
                transactionId: ledgerTx.id,
                walletId: recipientWallet.id,
                amount: transferAmount,
                balanceAfter: newRecipientBalance,
              },
            ],
          });

          const body: TransferResponseBody = {
            transactionId: ledgerTx.id,
            reference: ledgerTx.reference,
            type: ledgerTx.type,
            status: ledgerTx.status,
            currency: senderWallet.currency,
            amount: minorUnitsToString(transferAmount),
            formattedAmount: formatMinorUnits(transferAmount),
            senderWalletId: senderWallet.id,
            recipientWalletId: recipientWallet.id,
            senderBalanceAfter: minorUnitsToString(newSenderBalance),
            formattedSenderBalanceAfter: formatMinorUnits(newSenderBalance),
            note: normalizedNote,
            createdAt: ledgerTx.createdAt.toISOString(),
          };

          // Persist idempotency completion in the EXACT same DB transaction as the transfer
          await tx.idempotencyKey.update({
            where: { id: claimedKeyId },
            data: {
              status: IdempotencyStatus.COMPLETED,
              statusCode: HttpStatus.CREATED,
              responseBody: body as unknown as Prisma.InputJsonValue,
            },
          });

          return body;
        },
        { timeout: 10_000 },
      );

      // Post-commit async receipt notification via BullMQ (never enqueued on rollback or replay)
      if (senderWallet.user && recipientWallet.user) {
        await this.notificationsService.enqueueTransferReceipt({
          transactionId: responseBody.transactionId,
          reference: responseBody.reference,
          amount: responseBody.amount,
          formattedAmount: responseBody.formattedAmount,
          currency: responseBody.currency,
          senderEmail: senderWallet.user.email,
          senderName: senderWallet.user.fullName,
          recipientEmail: recipientWallet.user.email,
          recipientName: recipientWallet.user.fullName,
          note: responseBody.note,
          createdAt: responseBody.createdAt,
        });
      }

      return {
        statusCode: HttpStatus.CREATED,
        body: responseBody,
        replayed: false,
      };
    } catch (error) {
      // Release IN_PROGRESS lock if transaction rolled back so caller can retry cleanly
      await this.prisma.idempotencyKey
        .deleteMany({
          where: {
            id: claimedKeyId,
            status: IdempotencyStatus.IN_PROGRESS,
          },
        })
        .catch(() => undefined);

      throw error;
    }
  }

  private async resolveRecipientWallet(dto: CreateTransferDto) {
    type ResolvedWallet = {
      id: string;
      type: WalletType;
      currency: Currency;
      user: { email: string; fullName: string } | null;
    };
    let byId: ResolvedWallet | null = null;
    let byEmail: ResolvedWallet | null = null;

    if (dto.recipientWalletId) {
      byId = await this.prisma.wallet.findUnique({
        where: { id: dto.recipientWalletId },
        select: {
          id: true,
          type: true,
          currency: true,
          user: { select: { email: true, fullName: true } },
        },
      });
      if (!byId) {
        throw new NotFoundException('Recipient wallet not found');
      }
    }

    if (dto.recipientEmail) {
      const normalizedEmail = dto.recipientEmail.trim().toLowerCase();
      const recipientUser = await this.prisma.user.findUnique({
        where: { email: normalizedEmail },
        include: {
          wallets: {
            where: { currency: Currency.EGP },
            select: {
              id: true,
              type: true,
              currency: true,
              user: { select: { email: true, fullName: true } },
            },
            take: 1,
          },
        },
      });

      byEmail = recipientUser?.wallets[0] ?? null;
      if (!byEmail) {
        throw new NotFoundException('Recipient wallet not found');
      }
    }

    if (byId && byEmail && byId.id !== byEmail.id) {
      throw new BadRequestException(
        'recipientWalletId and recipientEmail refer to different wallets',
      );
    }

    const resolved = byId ?? byEmail;
    if (!resolved) {
      throw new NotFoundException('Recipient wallet not found');
    }

    return resolved;
  }

  private async claimOrReplayIdempotencyKey(
    userId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { replayed: true; result: TransferExecutionResult }
    | { replayed: false; claimedKeyId: string }
  > {
    const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS);

    try {
      const created = await this.prisma.idempotencyKey.create({
        data: {
          userId,
          key,
          requestHash,
          status: IdempotencyStatus.IN_PROGRESS,
          expiresAt,
        },
        select: { id: true },
      });

      return { replayed: false, claimedKeyId: created.id };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
    }

    const existing = await this.prisma.idempotencyKey.findUnique({
      where: {
        userId_key: { userId, key },
      },
    });

    if (!existing) {
      // Rare race: previous failed attempt just deleted its IN_PROGRESS row
      throw new ConflictException('Transfer request conflict; please retry');
    }

    if (existing.requestHash !== requestHash) {
      throw new ConflictException(
        'Idempotency-Key was already used with a different transfer payload',
      );
    }

    if (existing.status === IdempotencyStatus.IN_PROGRESS) {
      throw new ConflictException(
        'A transfer with this Idempotency-Key is currently in progress',
      );
    }

    return {
      replayed: true,
      result: {
        statusCode: existing.statusCode ?? HttpStatus.CREATED,
        body: existing.responseBody as unknown as TransferResponseBody,
        replayed: true,
      },
    };
  }
}
