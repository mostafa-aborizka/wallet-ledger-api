import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import { WebhookProcessingResponse, WebhooksService } from './webhooks.service';

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @Post('payments')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Ingest HMAC-SHA256 signed payment gateway webhooks with replay protection and deduplication',
  })
  @ApiHeader({
    name: 'X-Webhook-Timestamp',
    required: true,
    description: 'Unix timestamp in seconds (must be within ±5 minutes)',
  })
  @ApiHeader({
    name: 'X-Webhook-Signature',
    required: true,
    description: 'sha256=<hex> HMAC-SHA256 over "${timestamp}.${rawBody}"',
  })
  @ApiResponse({ status: 200, description: 'Webhook processed or deduplicated idempotently' })
  @ApiResponse({ status: 400, description: 'Payload validation or amount mismatch' })
  @ApiResponse({ status: 401, description: 'Missing, expired, or invalid HMAC signature' })
  @ApiResponse({ status: 404, description: 'Deposit intent not found' })
  handlePaymentWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-webhook-timestamp') timestampHeader: string | undefined,
    @Headers('x-webhook-signature') signatureHeader: string | undefined,
    @Body() dto: PaymentWebhookDto,
  ): Promise<WebhookProcessingResponse> {
    return this.webhooksService.handlePaymentWebhook({
      rawBody: req.rawBody,
      timestampHeader,
      signatureHeader,
      dto,
    });
  }
}
