/** Port for the emails Memora sends. Tests inject a fake that captures the codes. */
export interface Mailer {
  sendVerificationCode(email: string, code: string): Promise<void>;
}

/**
 * DEVELOPMENT ONLY: writes the code to the API console instead of sending an email.
 * Replace with an SMTP implementation before going to production.
 */
export class ConsoleMailer implements Mailer {
  async sendVerificationCode(email: string, code: string): Promise<void> {
    console.log(`[dev mailer] Código de verificación para ${email}: ${code}`);
  }
}
