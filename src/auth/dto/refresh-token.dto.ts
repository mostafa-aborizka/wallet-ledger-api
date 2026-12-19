import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class RefreshTokenDto {
  @ApiProperty({
    description: 'Opaque rotating refresh token issued on login/register/refresh',
  })
  @IsString()
  @IsNotEmpty()
  refreshToken!: string;
}
