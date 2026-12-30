import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { KycStatus, Role } from '@prisma/client';
import type { Response } from 'express';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { GetAuditLogsQueryDto } from '../audit-logs/dto/get-audit-logs-query.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { UpsertPayoutAccountDto } from '../artisans/dto/upsert-payout-account.dto';
import { AdminService } from './admin.service';
import { CreateAdminUserDto } from './dto/create-admin-user.dto';
import { CreateDisputeNoteDto } from './dto/create-dispute-note.dto';
import { GetAdminBookingsQueryDto } from './dto/get-admin-bookings-query.dto';
import { GetAdminPaymentsQueryDto } from './dto/get-admin-payments-query.dto';
import { GetAdminWithdrawalsQueryDto } from './dto/get-admin-withdrawals-query.dto';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { ResolveProtectionClaimDto } from './dto/resolve-protection-claim.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';
import { UpdatePlatformSettingsDto } from './dto/update-platform-settings.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';
import { UpdateWithdrawalStatusDto } from './dto/update-withdrawal-status.dto';

@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly auditLogsService: AuditLogsService,
  ) {}

  @Get('audit-logs')
  listAuditLogs(@Query() query: GetAuditLogsQueryDto) {
    return this.auditLogsService.findAll(query);
  }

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
    const { buffer, contentType } = await this.adminService.getKycFile(
      artisanProfileId,
      type,
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.send(buffer);
  }

  @Patch('kyc/:artisanProfileId')
  reviewKyc(
    @Param('artisanProfileId') artisanProfileId: string,
    @Body() dto: ReviewKycDto,
  ) {
    return this.adminService.reviewKyc(artisanProfileId, dto);
  }

  @Put('artisans/:artisanProfileId/payout-account')
  updateArtisanPayoutAccount(
    @Param('artisanProfileId') artisanProfileId: string,
    @Body() dto: UpsertPayoutAccountDto,
  ) {
    return this.adminService.updateArtisanPayoutAccount(artisanProfileId, dto);
  }

  @Delete('artisans/:artisanProfileId/payout-account')
  @HttpCode(HttpStatus.NO_CONTENT)
  resetArtisanPayoutAccount(
    @Param('artisanProfileId') artisanProfileId: string,
  ) {
    return this.adminService.resetArtisanPayoutAccount(artisanProfileId);
  }

  @Get('bookings')
  listBookings(@Query() query: GetAdminBookingsQueryDto) {
    return this.adminService.listBookings(query);
  }

  @Get('bookings/disputed')
  listDisputedBookings() {
    return this.adminService.listDisputedBookings();
  }

  @Post('bookings/:id/notes')
  addDisputeNote(
    @Param('id') id: string,
    @Body() dto: CreateDisputeNoteDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.adminService.addDisputeNote(id, adminId, dto.note);
  }

  @Patch('bookings/:id/resolve')
  resolveDispute(
    @Param('id') id: string,
    @Body() dto: ResolveDisputeDto,
  ) {
    return this.adminService.resolveDispute(id, dto);
  }

  @Patch('bookings/:id/protection-claim')
  resolveProtectionClaim(
    @Param('id') id: string,
    @Body() dto: ResolveProtectionClaimDto,
  ) {
    return this.adminService.resolveProtectionClaim(id, dto);
  }

  @Get('users/:id')
  getUserDetail(@Param('id') id: string) {
    return this.adminService.getUserDetail(id);
  }

  @Patch('users/:id/status')
  updateUserStatus(
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusDto,
  ) {
    return this.adminService.updateUserStatus(id, dto.isActive);
  }

  // ─── Finance & Payouts ──────────────────────────────────────────────────────

  @Get('finance/summary')
  getFinanceSummary() {
    return this.adminService.getFinanceSummary();
  }

  @Get('payments')
  listPayments(@Query() query: GetAdminPaymentsQueryDto) {
    return this.adminService.listPayments(query);
  }

  @Get('withdrawals')
  listWithdrawals(@Query() query: GetAdminWithdrawalsQueryDto) {
    return this.adminService.listWithdrawals(query);
  }

  @Patch('withdrawals/:id/status')
  updateWithdrawalStatus(
    @Param('id') id: string,
    @Body() dto: UpdateWithdrawalStatusDto,
  ) {
    return this.adminService.updateWithdrawalStatus(id, dto);
  }

  // ─── Admin Team & Platform Settings ─────────────────────────────────────────

  @Post('team')
  createAdminUser(@Body() dto: CreateAdminUserDto) {
    return this.adminService.createAdminUser(dto);
  }

  @Get('settings')
  getPlatformSettings() {
    return this.adminService.getPlatformSettings();
  }

  @Patch('settings')
  updatePlatformSettings(
    @Body() dto: UpdatePlatformSettingsDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.adminService.updatePlatformSettings(dto, adminId);
  }
}
