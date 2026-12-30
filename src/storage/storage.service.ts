import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { memoryStorage } from 'multer';

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const MAX_IMAGE_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export const CLOUDINARY_PRIVATE_PREFIX = 'cloudinary://authenticated/';

export function createImageMemoryUploadConfig() {
  return {
    storage: memoryStorage(),
    fileFilter: (
      _req: Express.Request,
      file: Express.Multer.File,
      cb: (error: Error | null, acceptFile: boolean) => void,
    ) => {
      if (
        ALLOWED_IMAGE_MIME_TYPES.includes(
          file.mimetype as (typeof ALLOWED_IMAGE_MIME_TYPES)[number],
        )
      ) {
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
    limits: { fileSize: MAX_IMAGE_FILE_SIZE_BYTES },
  };
}

export interface UploadImageOptions {
  /** Logical subfolder, e.g. "avatars", "work-samples", "kyc", "bookings/proof" */
  folder: string;
  /** Filename prefix, e.g. "avatar", "sample", "kyc", "booking" */
  prefix: string;
  /** "public" returns a CDN URL; "private" stores as Cloudinary authenticated asset */
  access?: 'public' | 'private';
}

export interface ResolvedPrivateFile {
  buffer: Buffer;
  contentType: string;
}

interface CloudinaryCredentials {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

interface CloudinaryUploadResponse {
  public_id: string;
  secure_url: string;
  format?: string;
  error?: { message?: string };
}

function extensionFromMimeOrName(file: Express.Multer.File): string {
  const fromName = path.extname(file.originalname || '').toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp'].includes(fromName)) {
    return fromName;
  }
  switch (file.mimetype) {
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    default:
      return '.jpg';
  }
}

function mimeFromExtension(extOrFormat: string): string {
  const normalized = extOrFormat.toLowerCase().replace(/^\./, '');
  switch (normalized) {
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    default:
      return 'image/jpeg';
  }
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor(@Optional() private readonly configService?: ConfigService) {}

  private getCloudinaryCredentials(): CloudinaryCredentials | null {
    const cloudName = (
      this.configService?.get<string>('CLOUDINARY_CLOUD_NAME') ??
      process.env.CLOUDINARY_CLOUD_NAME ??
      ''
    ).trim();
    const apiKey = (
      this.configService?.get<string>('CLOUDINARY_API_KEY') ??
      process.env.CLOUDINARY_API_KEY ??
      ''
    ).trim();
    const apiSecret = (
      this.configService?.get<string>('CLOUDINARY_API_SECRET') ??
      process.env.CLOUDINARY_API_SECRET ??
      ''
    ).trim();

    if (!cloudName || !apiKey || !apiSecret) {
      return null;
    }

    return { cloudName, apiKey, apiSecret };
  }

  isCloudinaryEnabled(): boolean {
    return this.getCloudinaryCredentials() !== null;
  }

  /**
   * Generates a Cloudinary SHA-1 API signature from sorted non-empty params.
   */
  signCloudinaryParams(
    params: Record<string, string | number | undefined>,
    apiSecret: string,
  ): string {
    const toSign = Object.keys(params)
      .filter((key) => {
        const val = params[key];
        return val !== undefined && val !== '';
      })
      .sort()
      .map((key) => `${key}=${params[key]}`)
      .join('&');

    return crypto
      .createHash('sha1')
      .update(`${toSign}${apiSecret}`)
      .digest('hex');
  }

  /**
   * Uploads an image to Cloudinary when configured, or falls back to local
   * `./uploads/<folder>/` in development.
   */
  async uploadImage(
    file: Express.Multer.File,
    options: UploadImageOptions,
  ): Promise<string> {
    const access = options.access ?? 'public';
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    const baseName = `${options.prefix}-${unique}`;
    const ext = extensionFromMimeOrName(file);
    const creds = this.getCloudinaryCredentials();

    if (creds) {
      return this.uploadToCloudinary(file, creds, {
        folder: `fixconnect/${options.folder}`,
        publicId: baseName,
        access,
      });
    }

    // Local disk fallback (for local development without Cloudinary env vars)
    if (file.buffer) {
      const targetDir = path.resolve(process.cwd(), 'uploads', options.folder);
      await fs.promises.mkdir(targetDir, { recursive: true });
      const filename = `${baseName}${ext}`;
      await fs.promises.writeFile(path.join(targetDir, filename), file.buffer);
      return `/uploads/${options.folder}/${filename}`;
    }

    // Backwards-compatibility fallback if file was already written by diskStorage
    if (file.filename) {
      return `/uploads/${options.folder}/${file.filename}`;
    }

    throw new BadRequestException('Invalid uploaded image file');
  }

  private async uploadToCloudinary(
    file: Express.Multer.File,
    creds: CloudinaryCredentials,
    params: {
      folder: string;
      publicId: string;
      access: 'public' | 'private';
    },
  ): Promise<string> {
    const buffer =
      file.buffer ??
      (file.path ? await fs.promises.readFile(file.path) : undefined);

    if (!buffer) {
      throw new BadRequestException('Uploaded image buffer is empty');
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const deliveryType = params.access === 'private' ? 'authenticated' : 'upload';

    const signedFields = {
      folder: params.folder,
      public_id: params.publicId,
      timestamp,
      type: deliveryType,
    };

    const signature = this.signCloudinaryParams(signedFields, creds.apiSecret);

    const formData = new FormData();
    const mime = file.mimetype || 'image/jpeg';
    const ext = extensionFromMimeOrName(file);
    formData.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: mime }),
      `${params.publicId}${ext}`,
    );
    formData.append('api_key', creds.apiKey);
    formData.append('folder', signedFields.folder);
    formData.append('public_id', signedFields.public_id);
    formData.append('timestamp', String(signedFields.timestamp));
    formData.append('type', signedFields.type);
    formData.append('signature', signature);

    const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/image/upload`;
    const response = await fetch(endpoint, {
      method: 'POST',
      body: formData,
    });

    const body = (await response.json()) as CloudinaryUploadResponse;

    if (!response.ok || !body.public_id) {
      const reason = body?.error?.message ?? `HTTP ${response.status}`;
      this.logger.error(`Cloudinary upload failed: ${reason}`);
      throw new InternalServerErrorException(
        'Failed to store uploaded image. Please try again.',
      );
    }

    if (params.access === 'private') {
      const format = (body.format ?? ext.replace(/^\./, '')).toLowerCase();
      return `${CLOUDINARY_PRIVATE_PREFIX}${body.public_id}.${format}`;
    }

    return body.secure_url;
  }

  /**
   * Retrieves a private KYC file either from Cloudinary's authenticated
   * download API or from local `./uploads/kyc/` disk storage.
   */
  async getPrivateKycFile(storedUrl: string): Promise<ResolvedPrivateFile> {
    if (storedUrl.startsWith(CLOUDINARY_PRIVATE_PREFIX)) {
      const creds = this.getCloudinaryCredentials();
      if (!creds) {
        throw new InternalServerErrorException(
          'Cloudinary credentials are not configured to fetch this KYC file',
        );
      }

      const rest = storedUrl.slice(CLOUDINARY_PRIVATE_PREFIX.length);
      const lastDot = rest.lastIndexOf('.');
      const publicId = lastDot > 0 ? rest.slice(0, lastDot) : rest;
      const format = lastDot > 0 ? rest.slice(lastDot + 1) : 'jpg';

      const timestamp = Math.floor(Date.now() / 1000);
      const expiresAt = timestamp + 60;

      const signedFields = {
        expires_at: expiresAt,
        format,
        public_id: publicId,
        timestamp,
        type: 'authenticated',
      };
      const signature = this.signCloudinaryParams(signedFields, creds.apiSecret);

      const query = new URLSearchParams({
        api_key: creds.apiKey,
        expires_at: String(expiresAt),
        format,
        public_id: publicId,
        signature,
        timestamp: String(timestamp),
        type: 'authenticated',
      });

      const downloadUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/image/download?${query.toString()}`;
      const response = await fetch(downloadUrl);

      if (response.status === 404) {
        throw new NotFoundException('KYC file not found in cloud storage');
      }
      if (!response.ok) {
        this.logger.error(
          `Cloudinary private download failed (HTTP ${response.status}) for ${publicId}`,
        );
        throw new InternalServerErrorException('Failed to fetch KYC file');
      }

      const arrayBuffer = await response.arrayBuffer();
      const contentType =
        response.headers.get('content-type') || mimeFromExtension(format);

      return {
        buffer: Buffer.from(arrayBuffer),
        contentType,
      };
    }

    // Legacy / local disk path (e.g. /uploads/kyc/kyc-xxx.jpg)
    const filename = path.basename(storedUrl);
    const kycDir = path.resolve(process.cwd(), 'uploads', 'kyc');
    const resolved = path.resolve(kycDir, filename);

    if (
      !resolved.startsWith(`${kycDir}${path.sep}`) ||
      !fs.existsSync(resolved)
    ) {
      throw new NotFoundException('KYC file not found on disk');
    }

    const buffer = await fs.promises.readFile(resolved);
    return {
      buffer,
      contentType: mimeFromExtension(path.extname(resolved)),
    };
  }

  /**
   * Best-effort deletion of a stored image (Cloudinary private/public asset
   * or local `./uploads/` file). Never throws on missing assets.
   */
  async deleteFileBestEffort(storedUrl: string | null | undefined): Promise<void> {
    if (!storedUrl) return;

    try {
      if (storedUrl.startsWith(CLOUDINARY_PRIVATE_PREFIX)) {
        const rest = storedUrl.slice(CLOUDINARY_PRIVATE_PREFIX.length);
        const lastDot = rest.lastIndexOf('.');
        const publicId = lastDot > 0 ? rest.slice(0, lastDot) : rest;
        await this.destroyCloudinaryAsset(publicId, 'authenticated');
        return;
      }

      const cloudinaryPublic = this.extractCloudinaryPublicId(storedUrl);
      if (cloudinaryPublic) {
        await this.destroyCloudinaryAsset(
          cloudinaryPublic.publicId,
          cloudinaryPublic.type,
        );
        return;
      }

      // Local disk file
      const cleaned = storedUrl.replace(/^\/+/, '');
      if (!cleaned.startsWith('uploads/')) return;
      const uploadsRoot = path.resolve(process.cwd(), 'uploads');
      const resolvedPath = path.resolve(process.cwd(), cleaned);
      if (!resolvedPath.startsWith(`${uploadsRoot}${path.sep}`)) return;

      await fs.promises.unlink(resolvedPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        this.logger.warn(
          `Could not delete stored file '${storedUrl}': ${(err as Error).message}`,
        );
      }
    }
  }

  private extractCloudinaryPublicId(
    url: string,
  ): { publicId: string; type: 'upload' | 'authenticated' } | null {
    if (!url.startsWith('https://res.cloudinary.com/')) {
      return null;
    }

    const match =
      /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/(upload|authenticated)\/(?:v\d+\/)?(.+)\.[a-zA-Z0-9]+(?:\?.*)?$/.exec(
        url,
      );
    if (!match) return null;

    return {
      type: match[1] as 'upload' | 'authenticated',
      publicId: match[2],
    };
  }

  private async destroyCloudinaryAsset(
    publicId: string,
    type: 'upload' | 'authenticated',
  ): Promise<void> {
    const creds = this.getCloudinaryCredentials();
    if (!creds) return;

    const timestamp = Math.floor(Date.now() / 1000);
    const signedFields = {
      invalidate: 'true',
      public_id: publicId,
      timestamp,
      type,
    };
    const signature = this.signCloudinaryParams(signedFields, creds.apiSecret);

    const formData = new FormData();
    formData.append('api_key', creds.apiKey);
    formData.append('invalidate', 'true');
    formData.append('public_id', publicId);
    formData.append('timestamp', String(timestamp));
    formData.append('type', type);
    formData.append('signature', signature);

    const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/image/destroy`;
    const response = await fetch(endpoint, {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      this.logger.warn(
        `Cloudinary destroy returned HTTP ${response.status} for ${publicId}`,
      );
    }
  }
}
