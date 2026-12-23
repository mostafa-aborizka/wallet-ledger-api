import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthUser } from '../auth/interfaces/auth-user.interface';
import { RateLimit } from '../common/decorators/rate-limit.decorator';
import { RateLimitGuard } from '../common/guards/rate-limit.guard';
import { CreateDepositIntentDto } from './dto/create-deposit-intent.dto';
import { DepositIntentResponse, WebhooksService } from './webhooks.service';

@ApiTags('Deposits')
@ApiBearerAuth()
@Controller('deposits')
export class DepositsController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @Post('intent')
  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ limit: 15, windowSeconds: 60, keyPrefix: 'deposits:intent', scope: 'user' })
  @ApiOperation({
    summary: 'Create a pending deposit intent to be fulfilled by a signed payment webhook',
  })
  @ApiResponse({ status: 201, description: 'Deposit intent created' })
  @ApiResponse({ status: 400, description: 'Invalid amount' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  createDepositIntent(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateDepositIntentDto,
  ): Promise<DepositIntentResponse> {
    return this.webhooksService.createDepositIntent(user.userId, dto);
  }
}
