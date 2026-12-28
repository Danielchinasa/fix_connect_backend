import * as fs from 'fs';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  FileFieldsInterceptor,
  FilesInterceptor,
} from '@nestjs/platform-express';
import { BookingStatus, Role } from '@prisma/client';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { BookingsService } from './bookings.service';
import { AcceptQuoteDto } from './dto/accept-quote.dto';
import { CompleteBookingDto } from './dto/complete-booking.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CreateProtectionClaimDto } from './dto/create-protection-claim.dto';
import { SubmitQuoteDto } from './dto/submit-quote.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';
import { UploadMaterialProofDto } from './dto/upload-material-proof.dto';

function createBookingUploadConfig(destination: string, prefix: string) {
  return {
    storage: diskStorage({
      destination: (
        _req: Express.Request,
        _file: Express.Multer.File,
        cb: (error: Error | null, destination: string) => void,
      ) => {
        fs.mkdirSync(destination, { recursive: true });
        cb(null, destination);
      },
      filename: (
        _req: Express.Request,
        file: Express.Multer.File,
        cb: (error: Error | null, filename: string) => void,
      ) => {
        const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
        cb(
          null,
          `${prefix}-${unique}${extname(file.originalname).toLowerCase()}`,
        );
      },
    }),
    fileFilter: (
      _req: Express.Request,
      file: Express.Multer.File,
      cb: (error: Error | null, acceptFile: boolean) => void,
    ) => {
      const allowed = ['image/jpeg', 'image/png', 'image/webp'];
      if (allowed.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(
          new BadRequestException(
            'Only JPEG, PNG, and WebP images are accepted',
          ),
          false,
        );
      }
    },
    limits: { fileSize: 5 * 1024 * 1024 },
  };
}

const bookingPhotoUploadConfig = createBookingUploadConfig(
  './uploads/bookings',
  'booking',
);

const bookingProofUploadConfig = createBookingUploadConfig(
  './uploads/bookings/proof',
  'proof',
);

const materialProofUploadConfig = createBookingUploadConfig(
  './uploads/bookings/materials',
  'material',
);

// ─── Access control summary ───────────────────────────────────────────────────
//  POST   /bookings                      → CUSTOMER only (create a booking request)
//  GET    /bookings/my                   → CUSTOMER — their own bookings
//  GET    /bookings/artisan              → ARTISAN  — bookings assigned to them
//  GET    /bookings/:id                  → any authenticated party to the booking
//  PATCH  /bookings/:id/quote            → ARTISAN  — submit itemized quote + materials deposit
//  PATCH  /bookings/:id/accept-quote     → CUSTOMER — accept quote (optionally provide own materials)
//  POST   /bookings/:id/material-proof   → ARTISAN  — upload 1–3 material receipt/photo proofs
//  POST   /bookings/:id/protection-claim → CUSTOMER — file deposit protection claim
//  PATCH  /bookings/:id/status           → any authenticated party (rules enforced in service)
//  POST   /bookings/:id/complete         → ARTISAN  — mark work complete with proof photos
@Controller('bookings')
@UseGuards(JwtAuthGuard, RolesGuard)
export class BookingsController {
  constructor(private readonly service: BookingsService) {}

  @Post()
  @Roles(Role.CUSTOMER)
  @UseInterceptors(FilesInterceptor('images', 3, bookingPhotoUploadConfig))
  create(
    @CurrentUser('sub') customerId: string,
    @Body() dto: CreateBookingDto,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const imageUrls = (files ?? []).map(
      (f) => `/uploads/bookings/${f.filename}`,
    );
    return this.service.create(customerId, dto, imageUrls);
  }

  // "my" must be declared before ":id" — same ordering rule as artisans/me
  @Get('my')
  @Roles(Role.CUSTOMER)
  findMine(@CurrentUser('sub') customerId: string) {
    return this.service.findAllForCustomer(customerId);
  }

  // Artisan's job inbox — their own bookings ordered by scheduled date
  @Get('artisan')
  @Roles(Role.ARTISAN)
  findArtisanBookings(@CurrentUser() user: JwtPayload) {
    // The service needs artisanProfileId, not userId.
    // We resolve userId → profileId inside the service so the controller
    // stays thin and unaware of the artisan profile structure.
    return this.service.findAllForArtisanByUserId(user.sub);
  }

  @Get(':id')
  @Roles(Role.CUSTOMER, Role.ARTISAN, Role.ADMIN)
  findOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.service.findOne(id, user);
  }

  // Artisan reviews a PENDING booking and sets their price.
  // Booking moves PENDING → QUOTE_SENT and the customer is notified.
  @Patch(':id/quote')
  @Roles(Role.ARTISAN)
  @HttpCode(HttpStatus.OK)
  submitQuote(
    @Param('id') id: string,
    @Body() dto: SubmitQuoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.submitQuote(id, dto, user);
  }

  // Customer reviews the artisan's quoted price and accepts it.
  // Booking moves QUOTE_SENT → CONFIRMED; customer can now initiate payment.
  @Patch(':id/accept-quote')
  @Roles(Role.CUSTOMER)
  @HttpCode(HttpStatus.OK)
  acceptQuote(
    @Param('id') id: string,
    @Body() dto: AcceptQuoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.acceptQuote(id, user, dto);
  }

  // Artisan uploads 1–3 material purchase receipts / material proof photos.
  @Post(':id/material-proof')
  @Roles(Role.ARTISAN)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'images', maxCount: 3 },
        { name: 'images[]', maxCount: 3 },
      ],
      materialProofUploadConfig,
    ),
  )
  uploadMaterialProof(
    @Param('id') id: string,
    @Body() dto: UploadMaterialProofDto,
    @CurrentUser() user: JwtPayload,
    @UploadedFiles()
    files?: {
      images?: Express.Multer.File[];
      'images[]'?: Express.Multer.File[];
    },
  ) {
    const allFiles = [...(files?.images ?? []), ...(files?.['images[]'] ?? [])];
    if (allFiles.length < 1) {
      throw new BadRequestException(
        'At least 1 material proof image is required',
      );
    }
    if (allFiles.length > 3) {
      throw new BadRequestException(
        'At most 3 material proof images can be uploaded at once',
      );
    }
    const imageUrls = allFiles.map(
      (f) => `/uploads/bookings/materials/${f.filename}`,
    );
    return this.service.uploadMaterialProof(id, imageUrls, dto.note, user);
  }

  // Customer files a Deposit Protection Claim if artisan vanishes / misuses released deposit.
  @Post(':id/protection-claim')
  @Roles(Role.CUSTOMER)
  @HttpCode(HttpStatus.OK)
  createProtectionClaim(
    @Param('id') id: string,
    @Body() dto: CreateProtectionClaimDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.createProtectionClaim(id, dto, user);
  }

  @Patch(':id/status')
  @Roles(Role.CUSTOMER, Role.ARTISAN, Role.ADMIN)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FilesInterceptor('images', 3, bookingProofUploadConfig))
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateBookingStatusDto,
    @CurrentUser() user: JwtPayload,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const proofImageUrls = (files ?? []).map(
      (f) => `/uploads/bookings/proof/${f.filename}`,
    );
    return this.service.updateStatus(id, dto, user, proofImageUrls);
  }

  @Post(':id/complete')
  @Roles(Role.ARTISAN)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FilesInterceptor('images', 3, bookingProofUploadConfig))
  completeBooking(
    @Param('id') id: string,
    @Body() dto: CompleteBookingDto,
    @CurrentUser() user: JwtPayload,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const proofImageUrls = (files ?? []).map(
      (f) => `/uploads/bookings/proof/${f.filename}`,
    );
    return this.service.updateStatus(
      id,
      {
        status: BookingStatus.PENDING_CONFIRMATION,
        note: dto.note ?? dto.reason,
      },
      user,
      proofImageUrls,
    );
  }
}
