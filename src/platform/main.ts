// npm run plataforma -- <orden>. Whoever can run it already has the server and its database: --por says who it was.
import { createInterface } from 'node:readline/promises';
import { parseSupportEmail } from '../config.js';
import { createPool } from '../db.js';
import { runPlatformCommand } from './cli.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL must be set (see .env.example).');
const supportEmail = parseSupportEmail(process.env);

async function ask(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl+D closes it without an answer.
  const closed = new Promise<string>((resolve) => terminal.once('close', () => resolve('')));
  try {
    return await Promise.race([terminal.question(question), closed]);
  } finally {
    terminal.close();
  }
}

const pool = createPool(databaseUrl);
try {
  process.exitCode = await runPlatformCommand(
    process.argv.slice(2),
    pool,
    { print: (line) => console.log(line), ask: process.stdin.isTTY ? ask : null },
    supportEmail,
  );
} catch (err) {
  // Only the code: the errors of pg carry the credentials of the connection.
  console.error(`No se pudo completar la orden (${(err as { code?: string }).code ?? (err as Error).name}). Puedes repetirla.`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
