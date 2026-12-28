import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LocationsService } from './locations.service';

describe('LocationsService', () => {
  let service: LocationsService;
  let prisma: {
    serviceLocation: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(() => {
    prisma = {
      serviceLocation: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
    service = new LocationsService(prisma as unknown as PrismaService);
  });

  it('findAllForAdmin returns paginated locations with isActive filter', async () => {
    const rows = [{ id: 'loc-1', name: 'Lagos', state: 'Lagos', isActive: true }];
    prisma.serviceLocation.findMany.mockResolvedValueOnce(rows);
    prisma.serviceLocation.count.mockResolvedValueOnce(1);

    const result = await service.findAllForAdmin({ isActive: true, page: 1, limit: 20 });

    expect(result.data).toEqual(rows);
    expect(result.meta.total).toBe(1);
    expect(prisma.serviceLocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isActive: true },
        skip: 0,
        take: 20,
      }),
    );
  });

  it('updateStatus toggles isActive and throws NotFoundException for unknown ID', async () => {
    prisma.serviceLocation.findUnique.mockResolvedValueOnce(null);
    await expect(service.updateStatus('missing', false)).rejects.toThrow(
      NotFoundException,
    );

    prisma.serviceLocation.findUnique.mockResolvedValueOnce({ id: 'loc-1' });
    prisma.serviceLocation.update.mockResolvedValueOnce({
      id: 'loc-1',
      isActive: false,
    });

    await expect(service.updateStatus('loc-1', false)).resolves.toEqual({
      id: 'loc-1',
      isActive: false,
    });
  });
});
