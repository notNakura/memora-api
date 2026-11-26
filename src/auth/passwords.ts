// bcrypt (RNF-05). bcryptjs is a pure-JS bcrypt: same $2b$ hashes, no native build on Windows.
import bcrypt from 'bcryptjs';

const COST = 12;

// Compared when the email does not exist, so both paths take the same time (no user enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync('memora-dummy-password', COST);

export const hashPassword = (password: string) => bcrypt.hash(password, COST);

export async function verifyPassword(password: string, hash: string | null): Promise<boolean> {
  try {
    return await bcrypt.compare(password, hash ?? DUMMY_HASH);
  } catch {
    // Malformed stored hash (for example the placeholder hashes of the sample data).
    return false;
  }
}
