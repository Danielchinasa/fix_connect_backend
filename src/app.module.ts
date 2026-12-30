import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuditLogInterceptor } from './audit-logs/audit-log.interceptor';
import { AuditLogsModule } from './audit-logs/audit-logs.module';
import { PrismaModule } from './prisma/prisma.module';
import { StorageModule } from './storage/storage.module';
import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { ServiceCategoriesModule } from './service-categories/service-categories.module';
import { ArtisansModule } from './artisans/artisans.module';
import { BookingsModule } from './bookings/bookings.module';
import { ReviewsModule } from './reviews/reviews.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SavedAddressesModule } from './saved-addresses/saved-addresses.module';
import { PaymentsModule } from './payments/payments.module';
import { BankAccountsModule } from './bank-accounts/bank-accounts.module';
import { ConversationsModule } from './conversations/conversations.module';
import { LocationsModule } from './locations/locations.module';
import { AdminModule } from './admin/admin.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: process.env.NODE_ENV
        ? [`.env.${process.env.NODE_ENV}`, '.env']
        : ['.env'],
    }),
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 1000, // 1 second
        limit: 10, // max 10 requests/sec per IP
      },
      {
        name: 'medium',
        ttl: 60000, // 1 minute
        limit: 100, // max 100 requests/min per IP
      },
    ]),
    PrismaModule,
    StorageModule,
    AuditLogsModule,
    UsersModule,
    AuthModule,
    ServiceCategoriesModule,
    ArtisansModule,
    BookingsModule,
    ReviewsModule,
    NotificationsModule,
    SavedAddressesModule,
    PaymentsModule,
    BankAccountsModule,
    ConversationsModule,
    LocationsModule,
    AdminModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditLogInterceptor,
    },
  ],
})
export class AppModule {}
