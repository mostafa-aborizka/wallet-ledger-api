import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateTransferDto {
  @ApiPropertyOptional({
    description: 'Recipient wallet UUID (provide either recipientWalletId or recipientEmail)',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  @IsOptional()
  @IsUUID()
  recipientWalletId?: string;

  @ApiPropertyOptional({
    description: 'Recipient email address (alternative to recipientWalletId)',
    example: 'bob@example.com',
  })
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  recipientEmail?: string;

  @ApiProperty({
    description: 'Transfer amount in integer minor units (piasters: 250 EGP = 25000)',
    example: 25000,
    minimum: 1,
    maximum: 10000000000,
  })
  @IsInt()
  @Min(1)
  @Max(10_000_000_000)
  amount!: number;

  @ApiPropertyOptional({
    description: 'Optional human-readable transfer note',
    example: 'Dinner split',
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}
