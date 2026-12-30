import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleAuthRole } from './dto/google-auth.dto';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: {
    signup: jest.Mock;
    login: jest.Mock;
    googleAuth: jest.Mock;
    refresh: jest.Mock;
    logout: jest.Mock;
    getProfile: jest.Mock;
    sendOtp: jest.Mock;
    verifyEmail: jest.Mock;
    resetPassword: jest.Mock;
  };

  beforeEach(async () => {
    authService = {
      signup: jest.fn(),
      login: jest.fn(),
      googleAuth: jest.fn(),
      refresh: jest.fn(),
      logout: jest.fn(),
      getProfile: jest.fn(),
      sendOtp: jest.fn(),
      verifyEmail: jest.fn(),
      resetPassword: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: authService }],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('googleAuth delegates to authService and sets refresh cookie', async () => {
    const dto = { idToken: 'google-jwt', role: GoogleAuthRole.ARTISAN };
    const result = {
      accessToken: 'access',
      refreshToken: 'refresh',
      isNewUser: true,
      user: { id: 'u1', role: 'ARTISAN' },
    };
    const res = { cookie: jest.fn() } as any;
    authService.googleAuth.mockResolvedValueOnce(result);

    await expect(controller.googleAuth(dto, res)).resolves.toEqual(result);
    expect(authService.googleAuth).toHaveBeenCalledWith(dto);
    expect(res.cookie).toHaveBeenCalledWith(
      'fixconnect_rt',
      'refresh',
      expect.objectContaining({ httpOnly: true, path: '/api/v1/auth' }),
    );
  });
});
