// The four options of a card (docs/06_importacion_csv.md): when wrong ones are missing, they are taken from the answers
// of the other cards of its deck. Ordering and image cards have none.
import type { PoolClient } from 'pg';

export type Option = { text: string; isCorrect: boolean };
type OptionCard = { type: string; unitId: number | null; front: string; back: string; options: Option[] };

const OPTIONS_PER_CARD = 4;
/** card_option.text is VARCHAR(255): a longer answer cannot be an option. */
const MAX_LENGTH = 255;

/** Two options with the same key are the same answer: letter case and spaces do not count. */
const optionKey = (text: string) => text.normalize('NFC').toLowerCase().replace(/\s+/g, '');
/** PostgreSQL counts characters, not UTF-16 units. */
const fits = (text: string) => [...text].length <= MAX_LENGTH;
const correctOf = (options: Option[]) => options.find((o) => o.isCorrect);

/** SQL condition over a card alias: it can be a question, with its four options and a single correct one. */
export const isAnswerable = (alias: string) => `(${alias}.is_active AND ${alias}.type IN ('basic', 'cloze')
  AND (SELECT count(*) = ${OPTIONS_PER_CARD} AND count(*) FILTER (WHERE o.is_correct) = 1
         FROM card_option o WHERE o.card_id = ${alias}.card_id))`;

/**
 * The options of each active card of a deck, in the same order: the ones it has first, then what it needs to reach four.
 * The added ones come from the cards that follow it, those of its unit first, so neighbours do not share the same three.
 * The answers of another card with the same question are right too, so they are never a wrong option.
 * A card that cannot reach four keeps what it had.
 */
export function completeOptions(cards: OptionCard[]): Option[][] {
  const answers = cards.map((c) => {
    const text = c.type === 'basic' || c.type === 'cloze' ? (correctOf(c.options)?.text ?? c.back) : null;
    return text !== null && fits(text) ? { text, key: optionKey(text) } : null;
  });
  const questions = cards.map((c) => optionKey(c.front));
  return cards.map((card, index) => {
    const own = answers[index];
    if (!own || card.options.length >= OPTIONS_PER_CARD) return card.options;
    const options = correctOf(card.options) ? [...card.options] : [...card.options, { text: own.text, isCorrect: true }];
    const used = new Set([own.key, optionKey(card.back), ...options.map((o) => optionKey(o.text))]);
    cards.forEach((other, i) => {
      if (questions[i] !== questions[index]) return;
      used.add(optionKey(other.back));
      if (answers[i]) used.add(answers[i].key);
    });
    for (const sameUnit of [true, false]) {
      for (let step = 1; step < cards.length && options.length < OPTIONS_PER_CARD; step += 1) {
        const at = (index + step) % cards.length;
        const answer = answers[at];
        if (!answer || used.has(answer.key) || (cards[at].unitId === card.unitId) !== sameUnit) continue;
        used.add(answer.key);
        options.push({ text: answer.text, isCorrect: false });
      }
    }
    return options.length === OPTIONS_PER_CARD ? options : card.options;
  });
}

/**
 * The options of an edited card. When its correct option repeated the old answer, it follows the new one, and a wrong
 * option equal to the new answer goes away. A new answer that is too long leaves the card without options.
 */
export function followAnswer(before: { back: string }, card: { back: string; options: Option[] }): Option[] {
  const correct = correctOf(card.options);
  if (!correct || before.back === card.back || optionKey(correct.text) !== optionKey(before.back)) return card.options;
  if (!fits(card.back)) return [];
  const key = optionKey(card.back);
  return card.options.flatMap((o) => {
    if (o.isCorrect) return [{ ...o, text: card.back }];
    return optionKey(o.text) === key ? [] : [o];
  });
}

export async function insertOptions(client: PoolClient, options: (Option & { cardId: number })[]) {
  if (!options.length) return;
  await client.query(
    `INSERT INTO card_option (card_id, text, is_correct)
     SELECT card_id, text, is_correct FROM unnest($1::int[], $2::text[], $3::boolean[])
       WITH ORDINALITY AS x(card_id, text, is_correct, n) ORDER BY n`,
    [options.map((o) => o.cardId), options.map((o) => o.text), options.map((o) => o.isCorrect)],
  );
}

/**
 * Adds the missing options of the whole deck. It only adds: the options people already chose and everyone's progress
 * stay as they are, and it is not an edit of the card (same version). Lock the deck before calling it.
 */
export async function completeDeckOptions(client: PoolClient, deckId: number) {
  const { rows: cards } = await client.query<OptionCard & { cardId: number }>(
    `SELECT c.card_id AS "cardId", c.type, c.unit_id AS "unitId", c.front, c.back,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('text', o.text, 'isCorrect', o.is_correct) ORDER BY o.option_id)
                        FROM card_option o WHERE o.card_id = c.card_id), '[]') AS options
       FROM card c WHERE c.deck_id = $1 AND c.is_active ORDER BY c.card_id`,
    [deckId],
  );
  const added = completeOptions(cards).flatMap((options, i) =>
    options.slice(cards[i].options.length).map((o) => ({ cardId: cards[i].cardId, ...o })),
  );
  await insertOptions(client, added);
}
