import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import {
  createImageMemoryUploadConfig,
  StorageService,
} from '../storage/storage.service';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { GetUsersQueryDto } from './dto/get-users-query.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UsersService } from './users.service';

const avatarUploadConfig = createImageMemoryUploadConfig();

// ─── Access control summary ───────────────────────────────────────────────────
//  GET    /users            → ADMIN only  (list all users)
//  PATCH  /users/me         → any auth'd user  (edit own profile)
//  DELETE /users/me         → any auth'd user  (permanently delete own account)
//  GET    /users/me/stats   → any auth'd user  (own booking/review counts)
//  POST   /users/me/avatar  → any auth'd user  (upload profile photo)
//
// "me" must be declared BEFORE any ":id" route that might be added later.
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    @Optional() private readonly storageService?: StorageService,
  ) {}

  // ─── Admin: list all users (paginated) ──────────────────────────────────────
  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  getAllUsers(@Query() query: GetUsersQueryDto) {
    return this.usersService.getUsers(query);
  }

  // ─── Self: update profile ───────────────────────────────────────────────────
  // No RolesGuard here — any authenticated user (customer, artisan, admin)
  // can update their own profile. We only need the identity from the JWT.
  @Patch('me')
  @UseGuards(JwtAuthGuard)
  updateMe(@CurrentUser('sub') userId: string, @Body() dto: UpdateProfileDto) {
    return this.usersService.updateMe(userId, dto);
  }

  // ─── Self: profile stats ────────────────────────────────────────────────────
  // "me/stats" must come before any future "/:id" route to avoid
  // NestJS matching the literal string "me" as an ID parameter.
  @Get('me/stats')
  @UseGuards(JwtAuthGuard)
  getMyStats(@CurrentUser() user: JwtPayload) {
    // We pass the role so the service can conditionally fetch artisan data.
    return this.usersService.getMyStats(user.sub, user.role);
  }

  // ─── Self: upload avatar ────────────────────────────────────────────────────
  // FileInterceptor('avatar') tells multer to look for a field named "avatar"
  // in the incoming multipart/form-data request. The uploaded file is injected
  // via @UploadedFile() and saved to disk by the diskStorage config above.
  @Post('me/avatar')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor('avatar', avatarUploadConfig))
  uploadAvatar(
    @CurrentUser('sub') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException(
        'No file received. Send the image as multipart/form-data with field name "avatar".',
      );
    }

    if (this.storageService) {
      return this.storageService
        .uploadImage(file, {
          folder: 'avatars',
          prefix: 'avatar',
          access: 'public',
        })
        .then((avatarUrl) => this.usersService.updateAvatar(userId, avatarUrl));
    }

    const avatarUrl = `/uploads/avatars/${file.filename}`;
    return this.usersService.updateAvatar(userId, avatarUrl);
  }

  // ─── Self: permanently delete account (App Store / Google Play compliance) ──
  // Rate-limited because it verifies the user's current password.
  @Throttle({ short: { limit: 2, ttl: 5000 }, medium: { limit: 5, ttl: 60000 } })
  @Delete('me')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async deleteAccount(
    @CurrentUser('sub') userId: string,
    @Body() dto: DeleteAccountDto,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const result = await this.usersService.deleteAccount(userId, dto);
    if (res) {
      const isProd = process.env.NODE_ENV === 'production';
      res.clearCookie('fixconnect_rt', {
        httpOnly: true,
        secure: isProd,
        sameSite: isProd ? 'strict' : 'lax',
        path: '/api/v1/auth',
      });
    }
    return result;
  }
}
