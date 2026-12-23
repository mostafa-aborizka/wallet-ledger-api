import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule } from './auth/auth.module';
import { NodeEnv, validateEnv } from './config/env.validation';
import { HealthModule } from './health/health.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { TransfersModule } from './transfers/transfers.module';
import { WalletsModule } from './wallets/wallets.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const nodeEnv = configService.get<NodeEnv>('NODE_ENV', NodeEnv.Development);
        return {
          pinoHttp: {
            level:
              nodeEnv === NodeEnv.Test
                ? 'silent'
                : nodeEnv === NodeEnv.Production
                  ? 'info'
                  : 'debug',
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie'],
              censor: '[REDACTED]',
            },
            transport:
              nodeEnv === NodeEnv.Development
                ? {
                    target: 'pino-pretty',
                    options: {
                      colorize: true,
                      singleLine: true,
                    },
                  }
                : undefined,
          },
        };
      },
    }),
    PrismaModule,
    RedisModule,
    NotificationsModule,
    HealthModule,
    AuthModule,
    WalletsModule,
    TransfersModule,
    WebhooksModule,
  ],
})
export class AppModule {}
