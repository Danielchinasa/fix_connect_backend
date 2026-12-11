import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { KycStatus, Role } from '@prisma/client';
import type { Response } from 'express';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AdminService } from './admin.service';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';

@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('kyc')
  listKyc(@Query('status') status?: KycStatus) {
    return this.adminService.listKyc(status);
  }

  @Get('kyc/:artisanProfileId/files/:type')
  async getKycFile(
    @Param('artisanProfileId') artisanProfileId: string,
    @Param('type') type: string,
    @Res() res: Response,
  ) {
    if (type !== 'idPhoto' && type !== 'selfiePhoto') {
      throw new BadRequestException('type must be idPhoto or selfiePhoto');
    }
    const filePath = await this.adminService.getKycFilePath(
      artisanProfileId,
      type,
    );
    return res.sendFile(filePath);
  }

  @Patch('kyc/:artisanProfileId')
  reviewKyc(
    @Param('artisanProfileId') artisanProfileId: string,
    @Body() dto: ReviewKycDto,
  ) {
    return this.adminService.reviewKyc(artisanProfileId, dto);
  }

  @Get('bookings/disputed')
  listDisputedBookings() {
    return this.adminService.listDisputedBookings();
  }

  @Patch('bookings/:id/resolve')
  resolveDispute(
    @Param('id') id: string,
    @Body() dto: ResolveDisputeDto,
  ) {
    return this.adminService.resolveDispute(id, dto);
  }

  @Patch('users/:id/status')
  updateUserStatus(
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusDto,
  ) {
    return this.adminService.updateUserStatus(id, dto.isActive);
  }
}
