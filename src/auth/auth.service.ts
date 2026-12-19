import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Currency, Prisma, UserRole, WalletType } from '@prisma/client';
import { minorUnitsToString } from '../common/utils/money.util';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { AccessTokenPayload } from './interfaces/auth-user.interface';
import { hashPassword, verifyPassword } from './password.util';
import { RefreshTokenService } from './refresh-token.service';

export interface AuthTokensResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
}

export interface AuthResponse extends AuthTokensResponse {
  user: {
    id: string;
    email: string;
    fullName: string;
    role: UserRole;
    walletId: string;
  };
}

// Precomputed dummy scrypt hash used when email does not exist so login response timing stays uniform.
const DUMMY_PASSWORD_HASH =
  'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

@Injectable()
export class AuthService {
  private readonly accessTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly refreshTokenService: RefreshTokenService,
  ) {
    this.accessTtlSeconds = this.configService.get<number>('JWT_ACCESS_TTL_SECONDS', 900);
  }

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const fullName = dto.fullName.trim();
    const passwordHash = await hashPassword(dto.password);

    let createdUser: { id: string; email: string; fullName: string; role: UserRole };
    let createdWalletId: string;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            fullName,
            passwordHash,
            role: UserRole.USER,
          },
          select: {
            id: true,
            email: true,
            fullName: true,
            role: true,
          },
        });

        const wallet = await tx.wallet.create({
          data: {
            userId: user.id,
            type: WalletType.USER,
            currency: Currency.EGP,
            balance: 0n,
          },
          select: { id: true },
        });

        return { user, walletId: wallet.id };
      });

      createdUser = result.user;
      createdWalletId = result.walletId;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw error;
    }

    const tokens = await this.issueTokenPair(createdUser);
    return {
      ...tokens,
      user: {
        ...createdUser,
        walletId: createdWalletId,
      },
    };
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        wallets: {
          where: { currency: Currency.EGP },
          select: { id: true },
          take: 1,
        },
      },
    });

    if (!user) {
      await verifyPassword(dto.password, DUMMY_PASSWORD_HASH);
      throw new UnauthorizedException('Invalid email or password');
    }

    const passwordValid = await verifyPassword(dto.password, user.passwordHash);
    if (!passwordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const walletId = user.wallets[0]?.id;
    if (!walletId) {
      throw new UnauthorizedException('Account wallet not provisioned');
    }

    const tokens = await this.issueTokenPair(user);
    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        walletId,
      },
    };
  }

  async refresh(refreshToken: string): Promise<AuthTokensResponse> {
    const rotated = await this.refreshTokenService.rotate(refreshToken);
    const user = await this.prisma.user.findUnique({
      where: { id: rotated.userId },
      select: { id: true, email: true, role: true },
    });

    if (!user) {
      await this.refreshTokenService.revokeFamily(rotated.familyId);
      throw new UnauthorizedException('User account no longer exists');
    }

    const accessToken = await this.signAccessToken(user);
    return {
      accessToken,
      refreshToken: rotated.token,
      tokenType: 'Bearer',
      expiresInSeconds: this.accessTtlSeconds,
    };
  }

  async logout(refreshToken: string): Promise<void> {
    await this.refreshTokenService.revokeByToken(refreshToken);
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        createdAt: true,
        wallets: {
          where: { currency: Currency.EGP },
          select: {
            id: true,
            currency: true,
            balance: true,
          },
          take: 1,
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const wallet = user.wallets[0];
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      createdAt: user.createdAt,
      wallet: wallet
        ? {
            id: wallet.id,
            currency: wallet.currency,
            balance: minorUnitsToString(wallet.balance),
          }
        : null,
    };
  }

  private async issueTokenPair(user: {
    id: string;
    email: string;
    role: UserRole;
  }): Promise<AuthTokensResponse> {
    const [accessToken, refresh] = await Promise.all([
      this.signAccessToken(user),
      this.refreshTokenService.issueNewFamily(user.id),
    ]);

    return {
      accessToken,
      refreshToken: refresh.token,
      tokenType: 'Bearer',
      expiresInSeconds: this.accessTtlSeconds,
    };
  }

  private signAccessToken(user: { id: string; email: string; role: UserRole }): Promise<string> {
    const payload: AccessTokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
    };
    return this.jwtService.signAsync(payload);
  }
}
