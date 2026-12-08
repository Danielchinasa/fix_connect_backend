import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging, Messaging } from 'firebase-admin/messaging';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDeviceTokenDto } from './dto/register-device-token.dto';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private firebaseApp: App | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getMessaging(): Messaging | null {
    if (this.firebaseApp) return getMessaging(this.firebaseApp);

    const projectId =
      this.configService?.get<string>('FIREBASE_PROJECT_ID') ??
      process.env.FIREBASE_PROJECT_ID;
    const clientEmail =
      this.configService?.get<string>('FIREBASE_CLIENT_EMAIL') ??
      process.env.FIREBASE_CLIENT_EMAIL;
    const rawKey =
      this.configService?.get<string>('FIREBASE_PRIVATE_KEY') ??
      process.env.FIREBASE_PRIVATE_KEY;

    if (!projectId || !clientEmail || !rawKey) {
      return null;
    }

    const privateKey = rawKey.replace(/\\n/g, '\n');

    const apps = getApps();
    if (apps.length > 0) {
      this.firebaseApp = apps[0];
    } else {
      this.firebaseApp = initializeApp({
        credential: cert({
          projectId,
          clientEmail,
          privateKey,
        }),
      });
    }

    return getMessaging(this.firebaseApp);
  }

  // ─── Get my notifications ─────────────────────────────────────────────────────
  // Returns all notifications for the authenticated user, ordered newest first.
  async findMine(userId: string) {
    const notifications = await this.prisma.notification.findMany({
      where: { userId },
      orderBy: { sentAt: 'desc' },
    });

    return notifications.map((n) => ({
      ...n,
      createdAt: n.sentAt,
    }));
  }

  // ─── Mark a single notification as read ───────────────────────────────────────
  // Two-step process:
  //   1. Fetch the notification so we can check ownership.
  //   2. Update it only if it belongs to the caller.
  //
  // Why not just `updateMany({ where: { id, userId } })`?
  // Because updateMany doesn't tell us whether 0 rows were updated because the
  // record didn't exist OR because the userId didn't match — we'd lose the ability
  // to return a clear 404 vs 403. The two-step approach gives precise errors.
  async markOneRead(userId: string, notificationId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });

    if (!notification) {
      throw new NotFoundException(`Notification '${notificationId}' not found`);
    }

    // Ownership check — prevent users from marking each other's notifications
    if (notification.userId !== userId) {
      throw new ForbiddenException(
        'You do not have access to this notification',
      );
    }

    return this.prisma.notification.update({
      where: { id: notificationId },
      data: { isRead: true },
    });
  }

  // ─── Mark all notifications as read ──────────────────────────────────────────
  // Uses `updateMany` — a single SQL UPDATE ... WHERE userId = ? AND isRead = false.
  // Much more efficient than fetching all records and updating them one by one.
  // We filter by `isRead: false` to avoid touching rows that are already read.
  //
  // Returns a count of how many rows were updated — the mobile app can use this
  // to clear its unread badge without needing a separate fetch.
  async markAllRead(userId: string) {
    const result = await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    return { updated: result.count };
  }

  // ─── Register FCM device token ────────────────────────────────────────────────
  async registerDeviceToken(userId: string, dto: RegisterDeviceTokenDto) {
    return this.prisma.deviceToken.upsert({
      where: { token: dto.token },
      create: {
        userId,
        token: dto.token,
        platform: dto.platform,
      },
      update: {
        userId,
        platform: dto.platform,
      },
    });
  }

  // ─── Send FCM push notification to all registered devices of a user ──────────
  async sendPushToUser(
    userId: string,
    payload: {
      title: string;
      body: string;
      data?: Record<string, string>;
    },
  ): Promise<void> {
    const messaging = this.getMessaging();
    if (!messaging) {
      this.logger.debug('Firebase credentials not configured — skipping push');
      return;
    }

    const devices = await this.prisma.deviceToken.findMany({
      where: { userId },
      select: { token: true },
    });
    if (devices.length === 0) {
      this.logger.warn(`No FCM device tokens registered for user=${userId}`);
      return;
    }

    const tokens = devices.map((d) => d.token);
    const response = await messaging.sendEachForMulticast({
      tokens,
      notification: {
        title: payload.title,
        body: payload.body,
      },
      data: payload.data,
      android: {
        priority: 'high',
        notification: {
          sound: 'default',
        },
      },
      apns: {
        payload: {
          aps: { sound: 'default' },
        },
      },
    });
    this.logger.log(
      `FCM push user=${userId} | success=${response.successCount} failure=${response.failureCount}`,
    );

    const staleTokens: string[] = [];
    response.responses.forEach((res, idx) => {
      if (!res.success) {
        const code = res.error?.code;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          staleTokens.push(tokens[idx]);
        } else {
          this.logger.warn(
            `FCM send error for user=${userId}: ${res.error?.message}`,
          );
        }
      }
    });

    if (staleTokens.length > 0) {
      await this.prisma.deviceToken.deleteMany({
        where: { token: { in: staleTokens } },
      });
    }
  }
}
