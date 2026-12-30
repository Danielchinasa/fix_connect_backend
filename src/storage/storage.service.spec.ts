import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import {
  CLOUDINARY_PRIVATE_PREFIX,
  StorageService,
} from './storage.service';

describe('StorageService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const makeCloudinaryService = () => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'CLOUDINARY_CLOUD_NAME') return 'demo-cloud';
        if (key === 'CLOUDINARY_API_KEY') return 'api-key-123';
        if (key === 'CLOUDINARY_API_SECRET') return 'super-secret';
        return undefined;
      }),
    };
    return new StorageService(configService as unknown as ConfigService);
  };

  it('computes standard Cloudinary SHA-1 signature with sorted non-empty params', () => {
    const service = makeCloudinaryService();
    const sig = service.signCloudinaryParams(
      {
        timestamp: 1700000000,
        folder: 'fixconnect/kyc',
        public_id: 'kyc-1',
        type: 'authenticated',
        ignored: undefined,
      },
      'super-secret',
    );

    const expected = crypto
      .createHash('sha1')
      .update(
        'folder=fixconnect/kyc&public_id=kyc-1&timestamp=1700000000&type=authenticatedsuper-secret',
      )
      .digest('hex');

    expect(sig).toBe(expected);
  });

  it('uploads public images to Cloudinary and returns secure_url', async () => {
    const service = makeCloudinaryService();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        public_id: 'fixconnect/avatars/avatar-1',
        secure_url:
          'https://res.cloudinary.com/demo-cloud/image/upload/v1/fixconnect/avatars/avatar-1.jpg',
        format: 'jpg',
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const fakeFile = {
      buffer: Buffer.from('fake-jpeg-bytes'),
      mimetype: 'image/jpeg',
      originalname: 'photo.jpg',
    } as Express.Multer.File;

    const url = await service.uploadImage(fakeFile, {
      folder: 'avatars',
      prefix: 'avatar',
      access: 'public',
    });

    expect(url).toBe(
      'https://res.cloudinary.com/demo-cloud/image/upload/v1/fixconnect/avatars/avatar-1.jpg',
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.cloudinary.com/v1_1/demo-cloud/image/upload',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('uploads private KYC images with type=authenticated and returns private URI', async () => {
    const service = makeCloudinaryService();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        public_id: 'fixconnect/kyc/kyc-123',
        secure_url:
          'https://res.cloudinary.com/demo-cloud/image/authenticated/v1/fixconnect/kyc/kyc-123.jpg',
        format: 'jpg',
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const fakeFile = {
      buffer: Buffer.from('fake-id-bytes'),
      mimetype: 'image/jpeg',
      originalname: 'nin.jpg',
    } as Express.Multer.File;

    const stored = await service.uploadImage(fakeFile, {
      folder: 'kyc',
      prefix: 'kyc',
      access: 'private',
    });

    expect(stored).toBe(`${CLOUDINARY_PRIVATE_PREFIX}fixconnect/kyc/kyc-123.jpg`);
    const body = fetchMock.mock.calls[0][1].body as FormData;
    expect(body.get('type')).toBe('authenticated');
    expect(body.get('folder')).toBe('fixconnect/kyc');
  });

  it('fetches private KYC files via Cloudinary signed download API', async () => {
    const service = makeCloudinaryService();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => bytes.buffer,
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await service.getPrivateKycFile(
      `${CLOUDINARY_PRIVATE_PREFIX}fixconnect/kyc/kyc-123.jpg`,
    );

    expect(result.contentType).toBe('image/jpeg');
    expect(result.buffer).toEqual(Buffer.from(bytes));

    const requestedUrl = new URL(fetchMock.mock.calls[0][0]);
    expect(requestedUrl.origin + requestedUrl.pathname).toBe(
      'https://api.cloudinary.com/v1_1/demo-cloud/image/download',
    );
    expect(requestedUrl.searchParams.get('public_id')).toBe(
      'fixconnect/kyc/kyc-123',
    );
    expect(requestedUrl.searchParams.get('format')).toBe('jpg');
    expect(requestedUrl.searchParams.get('type')).toBe('authenticated');
    expect(requestedUrl.searchParams.get('signature')).toBeTruthy();
  });

  it('throws NotFoundException when Cloudinary returns 404 for private KYC file', async () => {
    const service = makeCloudinaryService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
    }) as unknown as typeof fetch;

    await expect(
      service.getPrivateKycFile(
        `${CLOUDINARY_PRIVATE_PREFIX}fixconnect/kyc/missing.jpg`,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('destroys both private and public Cloudinary assets via deleteFileBestEffort', async () => {
    const service = makeCloudinaryService();
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;

    await service.deleteFileBestEffort(
      `${CLOUDINARY_PRIVATE_PREFIX}fixconnect/kyc/kyc-123.jpg`,
    );
    await service.deleteFileBestEffort(
      'https://res.cloudinary.com/demo-cloud/image/upload/v1700000/fixconnect/work-samples/sample-1.webp',
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = fetchMock.mock.calls[0][1].body as FormData;
    expect(firstBody.get('public_id')).toBe('fixconnect/kyc/kyc-123');
    expect(firstBody.get('type')).toBe('authenticated');

    const secondBody = fetchMock.mock.calls[1][1].body as FormData;
    expect(secondBody.get('public_id')).toBe('fixconnect/work-samples/sample-1');
    expect(secondBody.get('type')).toBe('upload');
  });
});
