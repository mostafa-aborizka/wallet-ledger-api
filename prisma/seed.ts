import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { Currency, PrismaClient, WalletType } from '@prisma/client';

const connectionString = process.env['DATABASE_URL'];
if (!connectionString) {
  throw new Error('DATABASE_URL is required to run prisma/seed.ts');
}

const adapter = new PrismaPg({ connectionString });
const prisma = new PrismaClient({ adapter });

export const TREASURY_EGP_CODE = 'TREASURY_EGP';

async function main() {
  const treasury = await prisma.wallet.upsert({
    where: { code: TREASURY_EGP_CODE },
    update: {},
    create: {
      code: TREASURY_EGP_CODE,
      type: WalletType.TREASURY,
      currency: Currency.EGP,
      balance: 0n,
    },
  });

  console.log(`Seeded system wallet: ${treasury.code} (${treasury.id})`);
}

main()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
