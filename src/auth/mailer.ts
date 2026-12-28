import { createTransport } from 'nodemailer';
import { CODE_TTL_MINUTES } from './email-codes.js';
import { isProduction, type MailConfig } from './mail-config.js';

/** Port for the emails Memora sends. Tests inject a fake that captures the codes. */
export interface Mailer {
  sendVerificationCode(email: string, code: string): Promise<void>;
  /** Code to choose a new password, asked by the person or by an institution admin. */
  sendPasswordResetCode(email: string, code: string): Promise<void>;
}

/** DEVELOPMENT ONLY: writes the codes to the API console instead of sending an email. */
export class ConsoleMailer implements Mailer {
  constructor() {
    // loadConfig already refuses to start; this covers an app created without it.
    if (isProduction(process.env)) throw new Error('The console mailer is not allowed in production.');
  }

  async sendVerificationCode(email: string, code: string): Promise<void> {
    console.log(`[dev mailer] Código de verificación para ${email}: ${code}`);
  }

  async sendPasswordResetCode(email: string, code: string): Promise<void> {
    console.log(`[dev mailer] Código para cambiar la contraseña de ${email}: ${code}`);
  }
}

/**
 * The only error that leaves SmtpMailer. It keeps nodemailer's error code and the SMTP status, not its message
 * nor the server's answer: a server may quote the email it rejected, with the code in it.
 */
export class EmailNotSentError extends Error {
  constructor(err: unknown) {
    const { code, responseCode } = (err ?? {}) as { code?: unknown; responseCode?: unknown };
    super([code, responseCode].filter((part) => part !== undefined).join(' ') || 'unknown reason');
    this.name = 'EmailNotSentError';
  }
}

/** Milliseconds: `step` for the connection, the greeting and each silence of the server; `total` for the whole email. */
const TIMEOUTS = { step: 10_000, total: 30_000 };

const NOT_SHARED = 'No compartas este código con nadie: el equipo de Memora y tu institución nunca te lo pedirán.';

export class SmtpMailer implements Mailer {
  private readonly transport;

  constructor(
    private readonly config: MailConfig,
    private readonly timeouts = TIMEOUTS,
  ) {
    this.transport = createTransport({
      host: config.host,
      port: config.port,
      secure: config.security === 'tls',
      requireTLS: config.security === 'starttls',
      ignoreTLS: config.security === 'none',
      auth: config.auth,
      connectionTimeout: timeouts.step,
      greetingTimeout: timeouts.step,
      socketTimeout: timeouts.step,
    });
  }

  sendVerificationCode(email: string, code: string): Promise<void> {
    return this.send(email, 'Tu código para verificar tu correo en Memora', [
      'Hola:',
      `Tu código para verificar tu correo en Memora es: ${code}`,
      `Escríbelo en la aplicación. Vence en ${CODE_TTL_MINUTES} minutos y, si pides otro, este deja de servir.`,
      NOT_SHARED,
      'Si no creaste una cuenta en Memora, ignora este mensaje.',
    ]);
  }

  sendPasswordResetCode(email: string, code: string): Promise<void> {
    return this.send(email, 'Tu código para cambiar la contraseña de Memora', [
      'Hola:',
      'Tú o el administrador de tu institución pidieron cambiar la contraseña de tu cuenta de Memora.',
      `Tu código para elegir una contraseña nueva es: ${code}`,
      `Escríbelo en la aplicación. Vence en ${CODE_TTL_MINUTES} minutos y, si pides otro, este deja de servir.`,
      NOT_SHARED,
      'Si no lo esperabas, ignora este mensaje: tu contraseña sigue siendo la misma.',
    ]);
  }

  private async send(email: string, subject: string, paragraphs: string[]): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.config.from,
        to: { name: '', address: email },
        subject,
        text: `${paragraphs.join('\n\n')}\n`,
        headers: { 'Auto-Submitted': 'auto-generated' },
        signal: AbortSignal.timeout(this.timeouts.total),
      });
    } catch (err) {
      throw new EmailNotSentError(err);
    }
  }
}

/**
 * Sends an email after its transaction committed. It never rejects: a failure is only logged, without the address
 * or the code. The routes answer without waiting for it, so neither the answer nor its time depends on the mail
 * server; the person can ask for another code after the cooldown.
 */
export async function deliver(what: string, userId: number, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (err) {
    const reason = err instanceof EmailNotSentError ? err.message : 'unexpected error';
    console.error(`Email not sent (${what}, user ${userId}): ${reason}`);
  }
}
