import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/** One of the settings that OWASP recommends for scrypt: 32 MB of memory, three times over. */
const COST = { N: 2 ** 15, r: 8, p: 3 };
const MAX_LENGTH = 256;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Takes the same time if there is no such user, so that the time does not tell who has an account. */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [, N, r, p, salt, key] = (stored ?? NOBODY).split("$");
  const expected = Buffer.from(key!, "base64url");
  const actual = await derive(password, Buffer.from(salt!, "base64url"), { N: Number(N), r: Number(r), p: Number(p) });
  return timingSafeEqual(actual, expected) && Boolean(stored);
}

const NOBODY = ["scrypt", COST.N, COST.r, COST.p, "AAAAAAAAAAAAAAAAAAAAAA", Buffer.alloc(32).toString("base64url")].join("$");

export function passwordProblem(password: unknown): string | undefined {
  if (typeof password !== "string" || password.length < 10) return "The password needs at least 10 characters.";
  if (password.length > MAX_LENGTH) return `The password may have at most ${MAX_LENGTH} characters.`;
  return undefined;
}

// Each check takes 32 MB. Many logins at once wait for each other instead of using up the memory.
let running = 0;
const queue: (() => void)[] = [];

async function derive(password: string, salt: Buffer, cost: { N: number; r: number; p: number }): Promise<Buffer> {
  if (running >= 2) await new Promise<void>((resolve) => queue.push(resolve));
  else running++;
  try {
    return await new Promise((resolve, reject) => {
      scrypt(password.slice(0, MAX_LENGTH), salt, 32, { ...cost, maxmem: 256 * cost.N * cost.r }, (error, key) => (error ? reject(error) : resolve(key)));
    });
  } finally {
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}
