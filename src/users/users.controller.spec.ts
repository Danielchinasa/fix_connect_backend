import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

describe('UsersController', () => {
  let controller: UsersController;
  let usersService: {
    getUsers: jest.Mock;
    updateMe: jest.Mock;
    updateAvatar: jest.Mock;
    getMyStats: jest.Mock;
    deleteAccount: jest.Mock;
  };

  beforeEach(async () => {
    usersService = {
      getUsers: jest.fn(),
      updateMe: jest.fn(),
      updateAvatar: jest.fn(),
      getMyStats: jest.fn(),
      deleteAccount: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [{ provide: UsersService, useValue: usersService }],
    }).compile();

    controller = module.get<UsersController>(UsersController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('getAllUsers requires ADMIN role metadata', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.getAllUsers);
    expect(roles).toEqual([Role.ADMIN]);
  });

  it('getAllUsers delegates query to service', async () => {
    const paginated = {
      data: [{ id: 'u_1' }],
      meta: {
        total: 1,
        page: 1,
        limit: 20,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    };
    const query = { page: 1, limit: 20 };
    usersService.getUsers.mockResolvedValueOnce(paginated);
    await expect(controller.getAllUsers(query)).resolves.toEqual(paginated);
    expect(usersService.getUsers).toHaveBeenCalledWith(query);
  });

  it('updateMe passes userId and dto to service', async () => {
    const dto = { firstName: 'Updated' };
    const user = { id: 'user-1', firstName: 'Updated' };
    usersService.updateMe.mockResolvedValueOnce(user);

    await expect(controller.updateMe('user-1', dto)).resolves.toBe(user);
    expect(usersService.updateMe).toHaveBeenCalledWith('user-1', dto);
  });

  it('getMyStats passes userId and role from JWT payload', async () => {
    const payload = { sub: 'user-1', email: 'a@b.com', role: Role.CUSTOMER };
    usersService.getMyStats.mockResolvedValueOnce({ totalBookings: 3 });

    await controller.getMyStats(payload);
    expect(usersService.getMyStats).toHaveBeenCalledWith(
      'user-1',
      Role.CUSTOMER,
    );
  });

  it('uploadAvatar saves file and delegates URL to service', async () => {
    const file = { filename: 'avatar-123.jpg' } as Express.Multer.File;
    const user = { id: 'user-1', avatarUrl: '/uploads/avatars/avatar-123.jpg' };
    usersService.updateAvatar.mockResolvedValueOnce(user);

    await expect(controller.uploadAvatar('user-1', file)).resolves.toBe(user);
    expect(usersService.updateAvatar).toHaveBeenCalledWith(
      'user-1',
      '/uploads/avatars/avatar-123.jpg',
    );
  });

  it('uploadAvatar throws BadRequestException when no file is provided', () => {
    // uploadAvatar throws synchronously before any async work, so we use
    // toThrow (not rejects) — there is no Promise to reject here.
    expect(() => controller.uploadAvatar('user-1', undefined as any)).toThrow(
      BadRequestException,
    );
  });

  it('deleteAccount delegates userId and dto to service and clears refresh cookie', async () => {
    const dto = { password: 'Password123!', reason: 'No longer needed' };
    const response = { message: 'Account deleted successfully.' };
    const res = { clearCookie: jest.fn() } as any;
    usersService.deleteAccount.mockResolvedValueOnce(response);

    await expect(
      controller.deleteAccount('user-1', dto, res),
    ).resolves.toEqual(response);
    expect(usersService.deleteAccount).toHaveBeenCalledWith('user-1', dto);
    expect(res.clearCookie).toHaveBeenCalledWith(
      'fixconnect_rt',
      expect.objectContaining({ httpOnly: true, path: '/api/v1/auth' }),
    );
  });
});
