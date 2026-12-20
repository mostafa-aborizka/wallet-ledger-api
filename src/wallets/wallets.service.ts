import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  Currency,
  LedgerTransactionStatus,
  LedgerTransactionType,
  Prisma,
} from '@prisma/client';
import { decodeLedgerCursor, encodeLedgerCursor } from '../common/utils/cursor.util';
import { formatMinorUnits, minorUnitsToString } from '../common/utils/money.util';
import { PrismaService } from '../prisma/prisma.service';
import { ListTransactionsQueryDto } from './dto/list-transactions.query.dto';

export interface WalletSummaryResponse {
  id: string;
  currency: Currency;
  balance: string;
  formattedBalance: string;
  createdAt: string;
  updatedAt: string;
}

export interface WalletTransactionItem {
  entryId: string;
  transactionId: string;
  type: LedgerTransactionType;
  status: LedgerTransactionStatus;
  reference: string;
  description: string | null;
  direction: 'CREDIT' | 'DEBIT';
  amount: string;
  formattedAmount: string;
  balanceAfter: string;
  formattedBalanceAfter: string;
  createdAt: string;
}

export interface PaginatedWalletTransactionsResponse {
  items: WalletTransactionItem[];
  pageInfo: {
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

@Injectable()
export class WalletsService {
  constructor(private readonly prisma: PrismaService) {}

  async getMyWallet(userId: string): Promise<WalletSummaryResponse> {
    const wallet = await this.findUserWalletOrThrow(userId);

    return {
      id: wallet.id,
      currency: wallet.currency,
      balance: minorUnitsToString(wallet.balance),
      formattedBalance: formatMinorUnits(wallet.balance),
      createdAt: wallet.createdAt.toISOString(),
      updatedAt: wallet.updatedAt.toISOString(),
    };
  }

  async listMyTransactions(
    userId: string,
    query: ListTransactionsQueryDto,
  ): Promise<PaginatedWalletTransactionsResponse> {
    const wallet = await this.findUserWalletOrThrow(userId);
    const limit = query.limit ?? 20;

    const fromDate = query.from ? new Date(query.from) : undefined;
    const toDate = query.to ? new Date(query.to) : undefined;

    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('Query parameter "from" must be earlier than or equal to "to"');
    }

    const andConditions: Prisma.LedgerEntryWhereInput[] = [{ walletId: wallet.id }];

    if (query.type) {
      andConditions.push({
        transaction: { type: query.type },
      });
    }

    if (fromDate || toDate) {
      andConditions.push({
        createdAt: {
          ...(fromDate ? { gte: fromDate } : {}),
          ...(toDate ? { lte: toDate } : {}),
        },
      });
    }

    if (query.cursor) {
      const decoded = decodeLedgerCursor(query.cursor);
      // Composite keyset filter matching ORDER BY created_at DESC, id DESC
      andConditions.push({
        OR: [
          { createdAt: { lt: decoded.createdAt } },
          {
            AND: [{ createdAt: decoded.createdAt }, { id: { lt: decoded.id } }],
          },
        ],
      });
    }

    const rows = await this.prisma.ledgerEntry.findMany({
      where: { AND: andConditions },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        transaction: {
          select: {
            id: true,
            type: true,
            status: true,
            reference: true,
            description: true,
          },
        },
      },
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];

    const items: WalletTransactionItem[] = pageRows.map((entry) => ({
      entryId: entry.id,
      transactionId: entry.transaction.id,
      type: entry.transaction.type,
      status: entry.transaction.status,
      reference: entry.transaction.reference,
      description: entry.transaction.description,
      direction: entry.amount >= 0n ? 'CREDIT' : 'DEBIT',
      amount: minorUnitsToString(entry.amount),
      formattedAmount: formatMinorUnits(entry.amount),
      balanceAfter: minorUnitsToString(entry.balanceAfter),
      formattedBalanceAfter: formatMinorUnits(entry.balanceAfter),
      createdAt: entry.createdAt.toISOString(),
    }));

    return {
      items,
      pageInfo: {
        limit,
        hasMore,
        nextCursor:
          hasMore && lastRow
            ? encodeLedgerCursor({ createdAt: lastRow.createdAt, id: lastRow.id })
            : null,
      },
    };
  }

  private async findUserWalletOrThrow(userId: string) {
    const wallet = await this.prisma.wallet.findUnique({
      where: {
        userId_currency: {
          userId,
          currency: Currency.EGP,
        },
      },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found for authenticated user');
    }

    return wallet;
  }
}
