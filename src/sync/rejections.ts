// Why a change of the phone is refused. The person reads these texts, so they never carry data of the change.
export const REASONS = {
  downloadOnly: 'Esta información solo la cambia el servidor o un administrador.',
  onlineOnly: 'Los mazos y tarjetas se publican con conexión desde el editor.',
  unknownTable: 'Esta información no se sincroniza.',
  notAllowed: 'Esta operación no está permitida.',
  appendOnly: 'El historial de repasos solo agrega filas.',
  otherPerson: 'No puedes enviar datos de otra persona.',
  notFound: 'No encontramos el registro relacionado con este cambio.',
  noAccess: 'No tienes acceso a esa evaluación.',
  deckNotVisible: 'Ese mazo ya no está disponible para ti.',
  personalDeck: 'Este mazo es solo tuyo: corrige la tarjeta en el editor.',
  cardGone: 'Esa tarjeta ya no está en el mazo.',
  suspended: 'La institución está suspendida: no acepta cambios.',
  early: 'La evaluación todavía no había abierto cuando empezaste el intento.',
  late: 'La evaluación ya había cerrado cuando empezaste el intento.',
  noRetake: 'Todavía no tienes un segundo intento en esta evaluación.',
  answersSeen: 'Llegó después de que viste las respuestas correctas del primero.',
  attemptTaken: 'Ese intento ya se había registrado.',
  attemptFinished: 'Ese intento ya había terminado: no admite más respuestas.',
  attemptVoided: 'Este intento se anuló en tu sección y ya no cuenta. Mira en Evaluar si puedes presentar la evaluación otra vez.',
  invalid: 'Los datos de este cambio no son válidos.',
} as const;

export class Rejected extends Error {}
export const reject = (reason: string): never => {
  throw new Rejected(reason);
};

/** An ISO date in UTC of this or the last century, as the phone writes them. */
export const PHONE_DATE = /^(19|20)\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;
