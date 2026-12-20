import { ApiPropertyOptional } from '@nestjs/swagger';
import { LedgerTransactionType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class ListTransactionsQueryDto {
  @ApiPropertyOptional({
    description: 'Number of ledger entries to return per page (1-100)',
    default: 20,
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiPropertyOptional({
    description: 'Opaque base64url cursor from the previous pageInfo.nextCursor',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cursor?: string;

  @ApiPropertyOptional({
    enum: LedgerTransactionType,
    description: 'Filter by transaction type',
  })
  @IsOptional()
  @IsEnum(LedgerTransactionType)
  type?: LedgerTransactionType;

  @ApiPropertyOptional({
    description: 'Inclusive lower bound ISO-8601 timestamp (e.g. 2026-12-01T00:00:00Z)',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({
    description: 'Inclusive upper bound ISO-8601 timestamp (e.g. 2026-12-31T23:59:59Z)',
  })
  @IsOptional()
  @IsISO8601()
  to?: string;
}
