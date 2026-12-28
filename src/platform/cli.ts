// Commands of the internal tool of the Memora team (CU-36). main.ts gives it the database and the terminal.
import { parseArgs } from 'node:util';
import type { Pool } from 'pg';
import { createPlatformService, LIST_LIMIT, PlatformError, type InstitutionSummary } from './platform.service.js';

export type Terminal = {
  print: (line: string) => void;
  /** Asks and returns what was typed; null when nobody can answer (a script). */
  ask: ((question: string) => Promise<string>) | null;
};

export const USAGE = `Herramienta interna del equipo de Memora

  instituciones [texto]    Lista las instituciones, o las que tienen ese texto en el nombre
  suspender <número>       Deja una institución en solo lectura
  reactivar <número>       Quita la suspensión
  bloquear <correo>        Quita el acceso a la cuenta de una persona
  desbloquear <correo>     Devuelve el acceso

Los cambios necesitan:
  --motivo "<texto>"       Por qué se hace; queda en la bitácora
  --por <correo>           Quién lo hace: una cuenta del equipo de Memora
  --confirmar              Opcional: no pregunta antes de cambiar`;

const MAX_REASON = 500;
const TYPES = { university: 'Universidad', institute: 'Instituto', course: 'Curso' };
const STATUSES = { active: 'activa', suspended: 'suspendida' };

/** People choose these names: without control characters they cannot move the cursor or fake a line of the terminal. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

const describe = (i: InstitutionSummary) =>
  `${i.id} · ${printable(i.name)} · ${TYPES[i.type]} · ${STATUSES[i.status]} · registrada el ${i.registeredOn} · ` +
  `miembros: ${i.members} · administradores: ${i.admins}`;

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        motivo: { type: 'string' },
        por: { type: 'string' },
        confirmar: { type: 'boolean', default: false },
        ayuda: { type: 'boolean', default: false },
      },
    });
  } catch {
    throw new PlatformError('No se entiende la orden. Usa --ayuda para ver cómo se escribe.');
  }
}

async function execute(args: string[], pool: Pool, { print, ask }: Terminal, supportEmail: string | null): Promise<void> {
  const { values, positionals } = parse(args);
  const [command, ...rest] = positionals;
  if (values.ayuda || !command) return print(USAGE);
  const service = createPlatformService(pool, supportEmail);

  if (command === 'instituciones') {
    const { institutions, hasMore } = await service.listInstitutions(rest.join(' '));
    institutions.forEach((i) => print(describe(i)));
    if (!institutions.length) print('No hay instituciones con ese nombre.');
    if (hasMore) print(`Se muestran las primeras ${LIST_LIMIT}: escribe parte del nombre para encontrar otra.`);
    return;
  }

  if (!['suspender', 'reactivar', 'bloquear', 'desbloquear'].includes(command)) {
    throw new PlatformError(`No existe la orden «${printable(command)}». Usa --ayuda para ver las que hay.`);
  }
  const isInstitution = command === 'suspender' || command === 'reactivar';
  const [target] = rest;
  if (rest.length !== 1 || (isInstitution && !/^[1-9]\d{0,9}$/.test(target))) {
    throw new PlatformError(isInstitution ? 'Escribe el número de una institución.' : 'Escribe el correo de una cuenta.');
  }
  const reason = values.motivo?.trim() ?? '';
  if (!reason || reason.length > MAX_REASON) throw new PlatformError(`Escribe el motivo con --motivo (hasta ${MAX_REASON} caracteres).`);
  if (!values.por) throw new PlatformError('Escribe con --por el correo de quien hace el cambio.');
  const order = { by: values.por, reason };
  await service.assertPlatformAdmin(order.by);

  let change: () => Promise<boolean>;
  if (isInstitution) {
    const institution = await service.findInstitution(Number(target));
    print(describe(institution));
    change = () => service.setSuspended(institution.id, command === 'suspender', order);
  } else {
    const account = await service.findAccount(target);
    print(`Cuenta ${account.id} · ${printable(account.email)} · ${account.isActive ? 'activa' : 'bloqueada'} · creada el ${account.registeredOn}`);
    change = () => service.setBlocked(account.id, command === 'bloquear', order);
  }
  if (!values.confirmar) {
    if (!ask) throw new PlatformError('Falta confirmar: agrega --confirmar.');
    const answer = await ask(`¿Confirmas ${command}? Escribe «si» para continuar: `);
    if (!/^s[ií]$/i.test(answer.trim())) return print('Cancelado: no se cambió nada.');
  }
  print((await change()) ? 'Hecho. Quedó en la bitácora.' : 'Ya estaba así: no se cambió nada.');
}

/** Runs one order and returns the exit code. */
export async function runPlatformCommand(
  args: string[],
  pool: Pool,
  terminal: Terminal,
  supportEmail: string | null = null,
): Promise<number> {
  try {
    await execute(args, pool, terminal, supportEmail);
    return 0;
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    terminal.print(err.message);
    return 1;
  }
}
