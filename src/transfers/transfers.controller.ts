import {
  Body,
  Controller,
  Headers,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthUser } from '../auth/interfaces/auth-user.interface';
import { RateLimit } from '../common/decorators/rate-limit.decorator';
import { RateLimitGuard } from '../common/guards/rate-limit.guard';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { TransfersService } from './transfers.service';

@ApiTags('Transfers')
@ApiBearerAuth()
@Controller('transfers')
export class TransfersController {
  constructor(private readonly transfersService: TransfersService) {}

  @Post()
  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ limit: 20, windowSeconds: 60, keyPrefix: 'transfers:create', scope: 'user' })
  @ApiOperation({
    summary: 'Execute an atomic, idempotent, deadlock-free P2P wallet transfer',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique 16-128 char client key (e.g. UUIDv4) preventing duplicate transfers',
  })
  @ApiResponse({ status: 201, description: 'Transfer posted (or replayed idempotently)' })
  @ApiResponse({ status: 400, description: 'Invalid input, missing key, or self-transfer' })
  @ApiResponse({ status: 404, description: 'Recipient wallet not found' })
  @ApiResponse({
    status: 409,
    description: 'Idempotency key reused with different payload or request still in progress',
  })
  @ApiResponse({ status: 422, description: 'Insufficient funds' })
  @ApiResponse({ status: 429, description: 'Per-user transfer rate limit exceeded' })
  async createTransfer(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateTransferDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.transfersService.createTransfer(
      user.userId,
      idempotencyKey,
      dto,
    );

    if (result.replayed) {
      res.setHeader('Idempotency-Replayed', 'true');
    }

    res.status(result.statusCode);
    return result.body;
  }
}
