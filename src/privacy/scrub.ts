/**
 * Finds secrets by the name of a field and by the shape of a value.
 *
 * All expressions here run on text that strangers send, so none of them may backtrack more than linearly:
 * repetitions are bounded, or cannot match what follows them.
 */
export const REMOVED = "[removed]";

export interface PrivacySettings {
  /** More field names to remove, such as "iban". A name matches when it occurs in the name of the field. */
  removeFields: string[];
  /** Fields that are kept although their name looks sensitive. */
  keepFields: string[];
  storeIp: boolean;
}

export const defaultPrivacy: PrivacySettings = { removeFields: [], keepFields: [], storeIp: false };

/** Sensitive wherever they occur in a name, written together: `userPassword`, `X-Api-Key`. */
const ANYWHERE = [
  "password", "passwd", "passphrase", "passwort", "motdepasse", "secret", "apikey", "accesskey", "privatekey",
  "encryptionkey", "credential", "authorization", "csrf", "xsrf", "cardnumber", "creditcard", "securitycode",
  "sessionid", "sessionkey", "phpsessid",
];
/** Sensitive as one word of a name: `refresh_token`, but not `tokenizer`. */
const WORDS = new Set(["token", "tokens", "pwd", "jwt", "cookie", "cookies", "cvv", "cvc", "ssn", "otp"]);
/** Sensitive only as the whole name: `auth`, but not `auth_method`. */
const WHOLE = new Set(["pass", "pin", "auth", "session", "sid", "pan"]);
/** Names that make even prose suspicious, as in "password: tiger". */
const STRONG = /pass|pwd|secret|credential|mot_?de/i;

const COUNT = /tokens|token.?(?:count|limit|usage|index)|(?:max|num|total).?token/i;

const IP_FIELDS = new Set([
  "ip", "ipaddress", "ipaddr", "remoteaddr", "remoteaddress", "remotehost", "clientip", "clientaddress", "xforwardedfor",
  "forwarded", "xrealip", "xclientip", "xclusterclientip", "cfconnectingip", "cfconnectingipv6", "trueclientip",
  "fastlyclientip", "xoriginalforwardedfor", "xenvoyexternaladdress", "xazureclientip", "httpxforwardedfor",
  "httpxrealip", "httpforwarded", "httpclientip",
]);

const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g;
const KNOWN_TOKEN = new RegExp(
  [
    "(?:sk|pk|rk|whsec)_(?:live_|test_)?[A-Za-z0-9]{16,}",
    "sk-[A-Za-z0-9_-]{20,}",
    "gh[pousr]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "glpat-[A-Za-z0-9_-]{16,}",
    "xox[abeoprs]-[A-Za-z0-9-]{10,}",
    "(?:AKIA|ASIA)[0-9A-Z]{16}",
    "AIza[A-Za-z0-9_-]{30,}",
    "npm_[A-Za-z0-9]{30,}",
    "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}",
  ].map((source) => `(?<![A-Za-z0-9_])${source}`).join("|"),
  "g",
);
const SCHEME = /\b(bearer|basic|digest)(\s{1,3})([A-Za-z0-9._~+/=-]{8,})/gi;
const URL_LOGIN = /(:\/\/)[^\s/?#:@]*:[^\s/?#]*@/g;
const CARD = /(?<![\w.-])[2-6]\d(?:[ -]?\d){11,17}(?![\w-])/g;
/** A name and what separates it from its value, also inside of quoted JSON: `\\"password\\": \\"...\\"`. */
const NAME = /(?<![\w.-])([A-Za-z_][\w.-]{0,60})(\\{0,3}["'`]?\s{0,3}(?:=>|:|=)\s{0,3})(?![=>])/g;
/** The value after it. A quote that is never closed was cut off, and then everything up to the end of the line goes. */
const VALUE = /(\\{1,3})(["'])(?:(?!\1\2)[^\n]){0,2000}\1\2|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|["'][^\n]*|[^\s&;,"'<>)}\]]+/y;

export class Scrubber {
  readonly #remove: string[];
  readonly #keep: Set<string>;
  readonly #storeIp: boolean;
  readonly #known = new Map<string, boolean>();

  constructor(settings: PrivacySettings = defaultPrivacy) {
    this.#remove = settings.removeFields.map(squash).filter(Boolean);
    this.#keep = new Set(settings.keepFields.map(squash));
    this.#storeIp = settings.storeIp;
  }

  /** Whether a field with this name must not be kept, whatever is in it. */
  isSensitive(name: string): boolean {
    let known = this.#known.get(name);
    if (known === undefined) {
      known = this.#judge(name);
      // Names come from outside, so this cache needs an end.
      if (this.#known.size > 5000) this.#known.clear();
      this.#known.set(name, known);
    }
    return known;
  }

  /** Whether the field holds a network address that this project does not want. */
  isUnwantedAddress(name: string): boolean {
    if (this.#storeIp) return false;
    const whole = squash(name);
    return IP_FIELDS.has(whole) || whole.endsWith("ipaddress") || words(name).at(-1) === "ip";
  }

  #judge(name: string): boolean {
    const whole = squash(name);
    if (this.#keep.has(whole)) return false;
    if (this.#remove.some((part) => whole.includes(part))) return true;
    if (WHOLE.has(whole) || ANYWHERE.some((part) => whole.includes(part))) return true;
    return words(name).some((word) => WORDS.has(word));
  }

  /** What to keep of a value in a field with a sensitive name. */
  hide(name: string, value: unknown): unknown {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return value;
    if (value === "[Filtered]") return value;
    // Counts such as `max_tokens: 4096` are not secrets, unlike a numeric PIN.
    if (typeof value === "number" && COUNT.test(name)) return value;
    return REMOVED;
  }

  /**
   * Removes secrets from text. In source code, only literals are removed after a sensitive name, because
   * `token = readToken(request)` is worth reading and gives nothing away.
   */
  text(text: string, kind: "text" | "code" = "text"): string {
    if (text.length < 6) return text;
    let result = text;
    if (result.includes("PRIVATE KEY")) result = result.replace(PRIVATE_KEY, REMOVED);
    if (result.includes("eyJ")) result = result.replace(JWT, REMOVED);
    result = result.replace(KNOWN_TOKEN, REMOVED);
    if (result.includes("@")) result = result.replace(URL_LOGIN, `$1${REMOVED}@`);
    result = result.replace(SCHEME, (all, scheme: string, space: string, value: string) =>
      // "basic authentication" is prose.
      value.length >= 20 || /[0-9=]/.test(value) || (/[a-z]/.test(value) && /.[A-Z]/.test(value))
        ? `${scheme}${space}${REMOVED}`
        : all,
    );
    result = result.replace(CARD, (digits) => (isCardNumber(digits) ? REMOVED : digits));
    return /[:=]/.test(result) ? this.#pairs(result, kind) : result;
  }

  /** Only a value with a sensitive name is skipped as a whole. In `url=/a?token=b`, the inner pair counts as well. */
  #pairs(text: string, kind: "text" | "code"): string {
    let result = "";
    let done = 0;
    NAME.lastIndex = 0;
    for (let match = NAME.exec(text); match; match = NAME.exec(text)) {
      const [all, name, between] = match as unknown as [string, string, string];
      if (!this.isSensitive(name)) continue;
      const start = match.index + all.length;
      VALUE.lastIndex = start;
      const value = VALUE.exec(text)?.[0];
      if (!value || value === '""' || value === "''" || value.startsWith("[removed") || value.startsWith("[Filtered")) continue;
      const literal = /^\\*["']/.test(value);
      if (kind === "code" && !literal) continue;
      // "Invalid token: unexpected end" is prose, "token: 8f2c11" is not.
      if (/:\s/.test(between) && !literal && !STRONG.test(name) && !/\d/.test(value) && value.length < 16) continue;
      result += text.slice(done, start) + REMOVED;
      done = start + value.length;
      NAME.lastIndex = done;
    }
    return result + text.slice(done);
  }
}

/** "X-Api-Key", "x_api_key" and "xApiKey" are the same name. */
function squash(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u);
}

/** The check digit that every card number ends with (Luhn), which one in ten other numbers passes by chance. */
export function isCardNumber(text: string): boolean {
  const digits = text.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}
