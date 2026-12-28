// ─── Payments Controller Spec ─────────────────────────────────────────────────

import { Test, TestingModule } from '@nestjs/testing';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

describe('PaymentsController', () => {
  let controller: PaymentsController;
  let service: {
    initiate: jest.Mock;
    getStatus: jest.Mock;
    handleFlutterwaveWebhook: jest.Mock;
    resolveAccount: jest.Mock;
  };

  const mockPayment = {
    id: 'pay-1',
    bookingId: 'booking-1',
    amount: 5000,
    currency: 'NGN',
    gateway: 'FLUTTERWAVE',
    paymentUrl: 'https://checkout.flutterwave.com/stub',
    status: 'PENDING',
  };

  beforeEach(async () => {
    service = {
      initiate: jest.fn().mockResolvedValue(mockPayment),
      getStatus: jest.fn().mockResolvedValue(mockPayment),
      handleFlutterwaveWebhook: jest.fn().mockResolvedValue(undefined),
      resolveAccount: jest.fn().mockResolvedValue({ accountName: 'JOHN DOE' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsController],
      providers: [{ provide: PaymentsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<PaymentsController>(PaymentsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('initiate', () => {
    it('calls service.initiate and returns result', async () => {
      const dto = { currency: 'NGN' };
      const result = await controller.initiate('user-1', 'booking-1', dto);
      expect(service.initiate).toHaveBeenCalledWith('user-1', 'booking-1', dto);
      expect(result).toBe(mockPayment);
    });
  });

  describe('getStatus', () => {
    it('calls service.getStatus and returns result', async () => {
      const result = await controller.getStatus('user-1', 'booking-1');
      expect(service.getStatus).toHaveBeenCalledWith('user-1', 'booking-1');
      expect(result).toBe(mockPayment);
    });
  });

  describe('handleWebhook', () => {
    it('routes Flutterwave webhooks via verif-hash header', async () => {
      const mockReq: any = {
        rawBody: Buffer.from('{"event":"charge.completed"}'),
        body: {},
        headers: { 'verif-hash': 'flw-secret' },
      };
      const result = await controller.handleWebhook(mockReq);
      expect(service.handleFlutterwaveWebhook).toHaveBeenCalledWith(
        '{"event":"charge.completed"}',
        'flw-secret',
      );
      expect(result).toEqual({ received: true });
    });
  });

  describe('handleFlutterwaveWebhook', () => {
    it('calls service and returns { received: true }', async () => {
      const mockReq: any = {
        rawBody: Buffer.from('{"event":"charge.completed"}'),
        body: {},
        headers: { 'verif-hash': 'flw-secret' },
      };
      const result = await controller.handleFlutterwaveWebhook(mockReq);
      expect(service.handleFlutterwaveWebhook).toHaveBeenCalled();
      expect(result).toEqual({ received: true });
    });
  });
});
