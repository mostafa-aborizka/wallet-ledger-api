import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { signWebhookPayload } from '../src/webhooks/webhook-signature.util';

type SimulationMode = 'ok' | 'duplicate' | 'tampered' | 'expired' | 'failed';

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith('--')) {
        args[key] = val;
        i += 1;
      }
    }
  }
  return args;
}

async function sendWebhook(params: {
  url: string;
  rawBody: string;
  timestamp: number;
  signature: string;
  label: string;
}) {
  const res = await fetch(params.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Timestamp': String(params.timestamp),
      'X-Webhook-Signature': params.signature,
    },
    body: params.rawBody,
  });

  const text = await res.text();
  console.log(`\n[${params.label}] HTTP ${res.status}`);
  console.log(text);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const depositReference = args['ref'];
  const amount = Number.parseInt(args['amount'] ?? '', 10);
  const mode = (args['mode'] ?? 'ok') as SimulationMode;
  const baseUrl = args['url'] ?? `http://localhost:${process.env['PORT'] ?? '3000'}`;
  const secret = process.env['WEBHOOK_SIGNING_SECRET'];

  if (!depositReference || !Number.isInteger(amount) || amount < 1) {
    console.error(
      'Usage: npx tsx scripts/simulate-payment.ts --ref <depositReference> --amount <piasters> [--mode ok|duplicate|tampered|expired|failed] [--url http://localhost:3000]',
    );
    process.exit(1);
  }

  if (!secret) {
    console.error('WEBHOOK_SIGNING_SECRET must be set in .env');
    process.exit(1);
  }

  const endpoint = `${baseUrl}/api/v1/webhooks/payments`;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const externalEventId = `evt_sim_${randomUUID()}`;

  const payload = {
    externalEventId,
    provider: 'mock_paymob',
    eventType: mode === 'failed' ? 'payment.failed' : 'payment.succeeded',
    depositReference,
    amount,
    currency: 'EGP',
  };

  const rawBody = JSON.stringify(payload);

  if (mode === 'expired') {
    const expiredTs = nowSeconds - 600; // 10 minutes old (> 5 min window)
    const sig = signWebhookPayload(rawBody, expiredTs, secret);
    await sendWebhook({
      url: endpoint,
      rawBody,
      timestamp: expiredTs,
      signature: sig,
      label: 'EXPIRED_WEBHOOK (expect 401)',
    });
    return;
  }

  if (mode === 'tampered') {
    const sig = signWebhookPayload(rawBody, nowSeconds, secret);
    const tamperedBody = JSON.stringify({ ...payload, amount: amount + 99_999 });
    await sendWebhook({
      url: endpoint,
      rawBody: tamperedBody,
      timestamp: nowSeconds,
      signature: sig,
      label: 'TAMPERED_BODY (expect 401)',
    });
    return;
  }

  const sig = signWebhookPayload(rawBody, nowSeconds, secret);

  await sendWebhook({
    url: endpoint,
    rawBody,
    timestamp: nowSeconds,
    signature: sig,
    label: mode === 'failed' ? 'PAYMENT_FAILED (expect 200)' : 'PAYMENT_SUCCEEDED (expect 200)',
  });

  if (mode === 'duplicate') {
    await sendWebhook({
      url: endpoint,
      rawBody,
      timestamp: nowSeconds,
      signature: sig,
      label: 'DUPLICATE_DELIVERY (expect 200 deduplicated=true)',
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
