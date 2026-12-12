import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

describe('EmailService', () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.RESEND_API_KEY;
    delete process.env.BREVO_API_KEY;
    delete process.env.EMAIL_FROM;
    delete process.env.NODE_ENV;
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  function makeConfig(values: Record<string, string | undefined>): ConfigService {
    return {
      get: jest.fn((key: string) => values[key]),
    } as unknown as ConfigService;
  }

  it('logs to console in non-production when no transport is configured', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const service = new EmailService(makeConfig({ NODE_ENV: 'development' }));
    const logSpy = jest
      .spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log')
      .mockImplementation(() => undefined);

    await service.sendEmail({
      to: 'user@example.com',
      subject: 'Test',
      text: 'Hello',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(3);
  });

  it('throws in production when no transport is configured', async () => {
    const service = new EmailService(makeConfig({ NODE_ENV: 'production' }));

    await expect(
      service.sendEmail({
        to: 'user@example.com',
        subject: 'Test',
        text: 'Hello',
      }),
    ).rejects.toThrow('BREVO_API_KEY, SMTP_USER/SMTP_PASS or RESEND_API_KEY in production');
  });

  it('sends email via SMTP (Gmail default) when SMTP_USER and SMTP_PASS are set', async () => {
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: 'smtp_123' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: sendMailMock,
    });

    const service = new EmailService(
      makeConfig({
        SMTP_USER: 'cornerpisltd@gmail.com',
        SMTP_PASS: 'app-password-1234',
        RESEND_API_KEY: 're_ignored',
        EMAIL_FROM: 'FixConnect <onboarding@resend.dev>',
      }),
    );

    await service.sendEmail({
      to: 'danielchinasa.dev@gmail.com',
      subject: 'OTP Code',
      text: 'Your code is 123456',
    });

    expect(nodemailer.createTransport).toHaveBeenCalledWith({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: 'cornerpisltd@gmail.com',
        pass: 'app-password-1234',
      },
    });
    expect(sendMailMock).toHaveBeenCalledWith({
      from: 'FixConnect <cornerpisltd@gmail.com>',
      to: 'danielchinasa.dev@gmail.com',
      subject: 'OTP Code',
      text: 'Your code is 123456',
    });
  });

  it('sends email via Brevo API when BREVO_API_KEY is configured (takes priority over SMTP)', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      text: jest.fn().mockResolvedValue('{"messageId":"x"}'),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new EmailService(
      makeConfig({
        BREVO_API_KEY: 'xkeysib-test',
        SMTP_USER: 'cornerpisltd@gmail.com',
        SMTP_PASS: 'ignored',
        EMAIL_FROM: 'FixConnect <cornerpisltd@gmail.com>',
      }),
    );

    await service.sendEmail({
      to: 'user@example.com',
      subject: 'OTP',
      text: 'Code 123456',
    });

    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': 'xkeysib-test',
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: 'FixConnect', email: 'cornerpisltd@gmail.com' },
        to: [{ email: 'user@example.com' }],
        subject: 'OTP',
        textContent: 'Code 123456',
      }),
    });
  });

  it('sends email via Resend API when RESEND_API_KEY is configured', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: jest.fn().mockResolvedValue('{"id":"email_123"}'),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new EmailService(
      makeConfig({
        RESEND_API_KEY: 're_test_123',
        EMAIL_FROM: 'FixConnect <noreply@fixconnect.app>',
      }),
    );

    await service.sendEmail({
      to: 'user@example.com',
      subject: 'Welcome',
      text: 'Hi there',
    });

    expect(fetchMock).toHaveBeenCalledWith('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer re_test_123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'FixConnect <noreply@fixconnect.app>',
        to: ['user@example.com'],
        subject: 'Welcome',
        text: 'Hi there',
      }),
    });
  });

  it('throws when Resend API returns a non-OK response in production', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: jest.fn().mockResolvedValue('{"message":"Invalid API key"}'),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new EmailService(
      makeConfig({ RESEND_API_KEY: 're_bad_key', NODE_ENV: 'production' }),
    );
    jest
      .spyOn(
        (service as unknown as { logger: { error: jest.Mock } }).logger,
        'error',
      )
      .mockImplementation(() => undefined);

    await expect(
      service.sendEmail({
        to: 'user@example.com',
        subject: 'Welcome',
        text: 'Hi there',
      }),
    ).rejects.toThrow('Failed to send email via Resend (403)');
  });

  it('falls back to console log in dev when Resend returns 403 for unverified domain', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: jest
        .fn()
        .mockResolvedValue(
          '{"message":"You can only send testing emails to your own email address. To send emails to other recipients, please verify a domain at resend.com/domains."}',
        ),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new EmailService(
      makeConfig({ RESEND_API_KEY: 're_test_key', NODE_ENV: 'development' }),
    );
    const warnSpy = jest
      .spyOn(
        (service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    const logSpy = jest
      .spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log')
      .mockImplementation(() => undefined);

    await expect(
      service.sendEmail({
        to: 'other@example.com',
        subject: 'OTP',
        text: '123456',
      }),
    ).resolves.not.toThrow();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledTimes(3);
  });

  it('formats verification and password-reset OTP emails', async () => {
    const service = new EmailService(makeConfig({}));
    const sendSpy = jest
      .spyOn(service, 'sendEmail')
      .mockResolvedValue(undefined);

    await service.sendOtp('a@b.com', '123456', 'VERIFY_EMAIL');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'a@b.com',
        subject: 'FixConnect – Email Verification Code',
        text: expect.stringContaining('123456'),
      }),
    );

    await service.sendOtp('a@b.com', '654321', 'FORGOT_PASSWORD');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'a@b.com',
        subject: 'FixConnect – Password Reset Code',
        text: expect.stringContaining('654321'),
      }),
    );
  });

  it('logs OTP code to console in non-production and hides it in production', async () => {
    const devService = new EmailService(makeConfig({ NODE_ENV: 'staging' }));
    jest.spyOn(devService, 'sendEmail').mockResolvedValue(undefined);
    const devLogSpy = jest
      .spyOn(
        (devService as unknown as { logger: { log: jest.Mock } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);

    await devService.sendOtp('daniel@example.com', '4821', 'FORGOT_PASSWORD');
    expect(devLogSpy).toHaveBeenCalledWith(
      'OTP code for daniel@example.com (FORGOT_PASSWORD): 4821',
    );

    const prodService = new EmailService(
      makeConfig({ NODE_ENV: 'production' }),
    );
    jest.spyOn(prodService, 'sendEmail').mockResolvedValue(undefined);
    const prodLogSpy = jest
      .spyOn(
        (prodService as unknown as { logger: { log: jest.Mock } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);

    await prodService.sendOtp('daniel@example.com', '4821', 'FORGOT_PASSWORD');
    expect(prodLogSpy).not.toHaveBeenCalled();
  });
});
