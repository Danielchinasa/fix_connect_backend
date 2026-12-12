import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

export interface SendEmailOptions {
  to: string;
  subject: string;
  text: string;
}

// ─── EmailService ──────────────────────────────────────────────────────────────
// Transport priority:
//  0. Brevo HTTPS API (BREVO_API_KEY) — free 300/day, works on hosts that block
//     outbound SMTP (e.g. Render free tier). Needs a verified sender address.
//  1. SMTP / Gmail (SMTP_USER + SMTP_PASS) — 100% free with Gmail App Password
//     (500 emails/day), sends to any recipient with no custom domain needed.
//  2. Resend (RESEND_API_KEY) — free 3,000/month, requires a verified domain
//     in production to send to external recipients.
//  3. Dev fallback — logs emails/OTPs to the console when neither is configured
//     (throws in production).
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private static readonly RESEND_ENDPOINT = 'https://api.resend.com/emails';
  private static readonly BREVO_ENDPOINT =
    'https://api.brevo.com/v3/smtp/email';
  private static readonly DEFAULT_FROM = 'FixConnect <onboarding@resend.dev>';
  private smtpTransporter: nodemailer.Transporter | null = null;

  constructor(@Optional() private readonly configService?: ConfigService) {}

  async sendEmail(options: SendEmailOptions): Promise<void> {
    const smtpUser =
      this.configService?.get<string>('SMTP_USER') ?? process.env.SMTP_USER;
    const smtpPass =
      this.configService?.get<string>('SMTP_PASS') ?? process.env.SMTP_PASS;
    const resendApiKey =
      this.configService?.get<string>('RESEND_API_KEY') ??
      process.env.RESEND_API_KEY;
    const brevoApiKey = (
      this.configService?.get<string>('BREVO_API_KEY') ??
      process.env.BREVO_API_KEY
    )?.trim();
    const configuredFrom =
      this.configService?.get<string>('EMAIL_FROM') ?? process.env.EMAIL_FROM;
    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV;

    if (brevoApiKey) {
      await this.sendViaBrevo(brevoApiKey, configuredFrom, smtpUser, options);
      return;
    }

    if (smtpUser && smtpPass) {
      await this.sendViaSmtp(
        smtpUser.trim(),
        smtpPass.replace(/\s+/g, ''),
        configuredFrom,
        options,
      );
      return;
    }

    if (resendApiKey) {
      const from = configuredFrom ?? EmailService.DEFAULT_FROM;
      await this.sendViaResend(resendApiKey, from, nodeEnv, options);
      return;
    }

    if (nodeEnv === 'production') {
      throw new Error(
        'Email transport is not configured: set BREVO_API_KEY, SMTP_USER/SMTP_PASS or RESEND_API_KEY in production.',
      );
    }

    this.logToConsole(options);
  }

  private async sendViaBrevo(
    apiKey: string,
    configuredFrom: string | undefined,
    smtpUser: string | undefined,
    options: SendEmailOptions,
  ): Promise<void> {
    // EMAIL_FROM format: "Name <address@domain>" or a bare address. The sender
    // address must be verified in the Brevo dashboard.
    const raw = configuredFrom?.includes('resend.dev')
      ? undefined
      : configuredFrom;
    const match = raw?.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/);
    const email = (match ? match[2] : raw ?? smtpUser)?.trim();
    const name = (match?.[1] ?? '').trim() || 'FixConnect';

    if (!email) {
      throw new Error(
        'Brevo requires EMAIL_FROM set to a sender address verified in Brevo.',
      );
    }

    const response = await fetch(EmailService.BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name, email },
        to: [{ email: options.to }],
        subject: options.subject,
        textContent: options.text,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error(
        `Failed to send email to ${options.to} via Brevo (${response.status}): ${errorBody}`,
      );
      throw new Error(
        `Failed to send email via Brevo (${response.status}): ${errorBody}`,
      );
    }

    this.logger.log(
      `Email sent to ${options.to} via Brevo | subject="${options.subject}"`,
    );
  }

  private async sendViaSmtp(
    user: string,
    pass: string,
    configuredFrom: string | undefined,
    options: SendEmailOptions,
  ): Promise<void> {
    if (!this.smtpTransporter) {
      const host =
        this.configService?.get<string>('SMTP_HOST') ??
        process.env.SMTP_HOST ??
        'smtp.gmail.com';
      const rawPort =
        this.configService?.get<string>('SMTP_PORT') ?? process.env.SMTP_PORT;
      const port = rawPort ? Number(rawPort) : 465;

      this.smtpTransporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
    }

    const from =
      configuredFrom && !configuredFrom.includes('onboarding@resend.dev')
        ? configuredFrom
        : `FixConnect <${user}>`;

    await this.smtpTransporter.sendMail({
      from,
      to: options.to,
      subject: options.subject,
      text: options.text,
    });

    this.logger.log(
      `Email sent to ${options.to} via SMTP | subject="${options.subject}"`,
    );
  }

  private async sendViaResend(
    apiKey: string,
    from: string,
    nodeEnv: string | undefined,
    options: SendEmailOptions,
  ): Promise<void> {
    const response = await fetch(EmailService.RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [options.to],
        subject: options.subject,
        text: options.text,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      if (
        response.status === 403 &&
        nodeEnv !== 'production' &&
        errorBody.includes('verify a domain')
      ) {
        this.logger.warn(
          `Resend blocked sending to ${options.to} (unverified domain in dev). Falling back to console log. Verify a domain at resend.com/domains to send to any recipient.`,
        );
        this.logToConsole(options);
        return;
      }

      this.logger.error(
        `Failed to send email to ${options.to} via Resend (${response.status}): ${errorBody}`,
      );
      throw new Error(
        `Failed to send email via Resend (${response.status}): ${errorBody}`,
      );
    }

    this.logger.log(
      `Email sent to ${options.to} | subject="${options.subject}"`,
    );
  }

  private logToConsole(options: SendEmailOptions): void {
    this.logger.log(`📧  To      : ${options.to}`);
    this.logger.log(`📧  Subject : ${options.subject}`);
    this.logger.log(`📧  Body    : ${options.text}`);
  }

  async sendOtp(email: string, code: string, purpose: string): Promise<void> {
    const isVerification = purpose === 'VERIFY_EMAIL';

    const subject = isVerification
      ? 'FixConnect – Email Verification Code'
      : 'FixConnect – Password Reset Code';

    const action = isVerification
      ? 'verify your email address'
      : 'reset your password';

    const text = [
      `Your FixConnect code is: ${code}`,
      '',
      `Use this code to ${action}. It expires in 10 minutes.`,
      '',
      'If you did not request this, please ignore this message.',
    ].join('\n');

    const nodeEnv =
      this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV;
    if (nodeEnv !== 'production') {
      this.logger.log(`OTP code for ${email} (${purpose}): ${code}`);
    }

    await this.sendEmail({ to: email, subject, text });
  }
}
