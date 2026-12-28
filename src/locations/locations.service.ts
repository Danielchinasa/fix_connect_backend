import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  buildPaginatedResponse,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
} from '../common/dto/pagination-query.dto';
import { PrismaService } from '../prisma/prisma.service';
import { CreateLocationDto } from './dto/create-location.dto';
import { GetLocationsQueryDto } from './dto/get-locations-query.dto';
import { UpdateLocationDto } from './dto/update-location.dto';

@Injectable()
export class LocationsService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── Public: active service locations for mobile/web clients ────────────────
  findActive() {
    return this.prisma.serviceLocation.findMany({
      where: { isActive: true },
      orderBy: [{ state: 'asc' }, { name: 'asc' }],
    });
  }

  // ─── Admin: paginated list of all locations (active & inactive) ─────────────
  async findAllForAdmin(query: GetLocationsQueryDto = {}) {
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT));
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const where: Prisma.ServiceLocationWhereInput = {
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { state: { contains: search, mode: 'insensitive' } },
              { country: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.serviceLocation.findMany({
        where,
        orderBy: [{ isActive: 'desc' }, { state: 'asc' }, { name: 'asc' }],
        skip,
        take: limit,
      }),
      this.prisma.serviceLocation.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async create(dto: CreateLocationDto) {
    const name = dto.name.trim();
    const state = dto.state.trim();
    const country = (dto.country ?? 'Nigeria').trim();

    try {
      return await this.prisma.serviceLocation.create({
        data: {
          name,
          state,
          country,
          isActive: dto.isActive ?? true,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          `Location "${name}, ${state}" already exists`,
        );
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateLocationDto) {
    const existing = await this.prisma.serviceLocation.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Location '${id}' not found`);
    }

    try {
      return await this.prisma.serviceLocation.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.state !== undefined ? { state: dto.state.trim() } : {}),
          ...(dto.country !== undefined ? { country: dto.country.trim() } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'A location with that name, state, and country already exists',
        );
      }
      throw err;
    }
  }

  async updateStatus(id: string, isActive: boolean) {
    const existing = await this.prisma.serviceLocation.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException(`Location '${id}' not found`);
    }

    return this.prisma.serviceLocation.update({
      where: { id },
      data: { isActive },
    });
  }
}
