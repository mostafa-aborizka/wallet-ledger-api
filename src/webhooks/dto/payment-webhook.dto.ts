import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '@prisma/client';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const SUPPORTED_WEBHOOK_EVENT_TYPES = ['payment.succeeded', 'payment.failed'] as const;
export type SupportedWebhookEventType = (typeof SUPPORTED_WEBHOOK_EVENT_TYPES)[number];

export class PaymentWebhookDto {
  @ApiProperty({ example: 'evt_paymob_9f1b2c3d4e' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  externalEventId!: string;

  @ApiProperty({ example: 'mock_paymob' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  provider!: string;

  @ApiProperty({ enum: SUPPORTED_WEBHOOK_EVENT_TYPES, example: 'payment.succeeded' })
  @IsIn(SUPPORTED_WEBHOOK_EVENT_TYPES)
  eventType!: SupportedWebhookEventType;

  @ApiProperty({ example: 'dep_550e8400-e29b-41d4-a716-446655440000' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  depositReference!: string;

  @ApiProperty({ example: 50000, description: 'Integer minor units (piasters)' })
  @IsInt()
  @Min(1)
  @Max(10_000_000_000)
  amount!: number;

  @ApiProperty({ enum: Currency, example: Currency.EGP })
  @IsEnum(Currency)
  currency!: Currency;
}
