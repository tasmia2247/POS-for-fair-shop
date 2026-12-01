import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';
import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import { AuthUser, CurrentUser, Public } from './auth-user.js';
import { ACCESS_COOKIE, CSRF_COOKIE, REFRESH_COOKIE } from './auth.guard.js';
import { AuthService, TokenPair } from './auth.service.js';

class LoginDto {
  @IsString() @MinLength(1) @MaxLength(60) username: string;
  @IsString() @MinLength(1) @MaxLength(200) password: string;
}
class ChangePasswordDto {
  @IsString() @MinLength(1) @MaxLength(200) currentPassword: string;
  @IsString() @MinLength(8) @MaxLength(200) newPassword: string;
}

const REFRESH_PATH = '/api/v1/auth';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  private setCookies(res: Response, tokens: TokenPair) {
    const cfg = env();
    const base = { secure: cfg.cookieSecure, sameSite: 'lax' as const };
    res.cookie(ACCESS_COOKIE, tokens.accessToken, {
      ...base,
      httpOnly: true,
      path: '/',
      maxAge: cfg.accessTokenTtlSeconds * 1000,
    });
    res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
      ...base,
      httpOnly: true,
      path: REFRESH_PATH,
      maxAge: cfg.refreshTokenTtlDays * 86_400_000,
    });
    // Readable by the web app so it can echo it in the X-CSRF-Token header.
    res.cookie(CSRF_COOKIE, tokens.csrfToken, {
      ...base,
      httpOnly: false,
      path: '/',
      maxAge: cfg.refreshTokenTtlDays * 86_400_000,
    });
  }

  private clearCookies(res: Response) {
    res.clearCookie(ACCESS_COOKIE, { path: '/' });
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_PATH });
    res.clearCookie(CSRF_COOKIE, { path: '/' });
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto, @Req() req: Request & { requestId?: string }, @Res({ passthrough: true }) res: Response) {
    const { tokens, profile } = await this.auth.login(dto.username, dto.password, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      requestId: req.requestId,
    });
    this.setCookies(res, tokens);
    // accessToken is also returned for non-browser API clients (Authorization: Bearer).
    return { ...profile, accessToken: tokens.accessToken, expiresIn: env().accessTokenTtlSeconds };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // On failure the cookies are deliberately left alone: a stale token arriving late from
    // another browser tab must not wipe the cookies that tab's successful refresh just set.
    const { tokens, profile } = await this.auth.refresh(req.cookies?.[REFRESH_COOKIE]);
    this.setCookies(res, tokens);
    return { ...profile, accessToken: tokens.accessToken, expiresIn: env().accessTokenTtlSeconds };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(user);
    this.clearCookies(res);
    return { success: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.profile(user);
  }

  @Post('change-password')
  @HttpCode(200)
  async changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto) {
    await this.auth.changePassword(user, dto.currentPassword, dto.newPassword);
    return { success: true };
  }
}
