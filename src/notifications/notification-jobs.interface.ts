import { Currency } from '@prisma/client';

export const RECEIPT_NOTIFICATIONS_QUEUE = 'receipt-notifications';

export const NOTIFICATION_JOB_NAMES = {
  TRANSFER_RECEIPT: 'transfer.receipt',
  DEPOSIT_RECEIPT: 'deposit.receipt',
} as const;

export interface TransferReceiptJobPayload {
  transactionId: string;
  reference: string;
  amount: string;
  formattedAmount: string;
  currency: Currency;
  senderEmail: string;
  senderName: string;
  recipientEmail: string;
  recipientName: string;
  note: string | null;
  createdAt: string;
}

export interface DepositReceiptJobPayload {
  transactionId: string;
  reference: string;
  depositReference: string;
  amount: string;
  formattedAmount: string;
  currency: Currency;
  recipientEmail: string;
  recipientName: string;
  createdAt: string;
}
