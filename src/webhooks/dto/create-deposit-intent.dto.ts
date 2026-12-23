import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';

export class CreateDepositIntentDto {
  @ApiProperty({
    description: 'Deposit amount in integer minor units (piasters: 500 EGP = 50000, min 1 EGP)',
    example: 50000,
    minimum: 100,
    maximum: 10000000000,
  })
  @IsInt()
  @Min(100)
  @Max(10_000_000_000)
  amount!: number;
}
