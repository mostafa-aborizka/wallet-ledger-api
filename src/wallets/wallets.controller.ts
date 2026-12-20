import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthUser } from '../auth/interfaces/auth-user.interface';
import { ListTransactionsQueryDto } from './dto/list-transactions.query.dto';
import {
  PaginatedWalletTransactionsResponse,
  WalletsService,
  WalletSummaryResponse,
} from './wallets.service';

@ApiTags('Wallets')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('wallets')
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get('me')
  @ApiOperation({ summary: 'Get authenticated user wallet balance and metadata' })
  @ApiResponse({ status: 200, description: 'Wallet summary returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getMyWallet(@CurrentUser() user: AuthUser): Promise<WalletSummaryResponse> {
    return this.walletsService.getMyWallet(user.userId);
  }

  @Get('me/transactions')
  @ApiOperation({
    summary: 'List cursor-paginated ledger entries for the authenticated user wallet',
  })
  @ApiResponse({ status: 200, description: 'Cursor-paginated ledger history' })
  @ApiResponse({ status: 400, description: 'Invalid cursor or date filter' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  listMyTransactions(
    @CurrentUser() user: AuthUser,
    @Query() query: ListTransactionsQueryDto,
  ): Promise<PaginatedWalletTransactionsResponse> {
    return this.walletsService.listMyTransactions(user.userId, query);
  }
}
