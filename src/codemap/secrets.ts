import { posix } from "node:path";

/**
 * Secrets never go to the model. Two guards: files that hold secrets by their name are not read at
 * all, and secret values written in other files are masked in every prompt (ask.ts). A mask
 * keeps the line, so line numbers stay right. Known shapes only: this lowers the risk, it is no proof.
 */
const SECRET_FILE =
  /^(\.env(\..*)?|.*\.env|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)|((.*[-_.])?(credentials?|secrets?|service[-_]?account)[-_\w]*)\.(json|ya?ml|toml|ini|txt|xml|properties))$/i;
export const isSecretFile = (path: string) => SECRET_FILE.test(posix.basename(path));

const MASK = "[secret removed]";
const VALUE = /^(?=.*\d)(?=.*[A-Za-z])[\w+/=.~:@!#%^&*-]{12,}$/;
const SHAPES: [string, RegExp][] = [
  ["access token", /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][\w-]{10,}|\bsk-[A-Za-z0-9]{20,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{15,}|\bxox[abprs]-[\w-]{10,}|\bA(?:KIA|SIA)[A-Z0-9]{16}\b|\bAIza[\w-]{30,}|\bGOCSPX-[\w-]{20,}|\bya29\.[\w-]{20,}/g],
  ["bot token", /\b\d{8,10}:[A-Za-z\d_-]{35}\b/g],
  ["customer or payment id", /\b(?:cus|sub|pi|cs|acct|seti|pm)_(?=\w*\d)[A-Za-z\d_]{12,}/g],
  ["signed token", /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g],
];
const PASSWORD_URL = /(\b[a-z][a-z\d+.-]*:\/\/[^\s:/@"'`]*:)([^\s@/"'`${}<>]+)(@)/gi;
const NAMED = /((?:passw(?:or)?d|pwd|secret|token|api[-_]?key|private[-_]?key|client[-_]?id|credential)[\w-]*["']?\s*(?::\s*\w+\s*=|[:=]|,)\s*)(["'`]?)([^\s"'`,;)]+)/gi;

/** Replaces secret values. `found` gets the line and the kind, never the value. */
export function maskSecrets(text: string, found?: (line: number, kind: string) => void): string {
  let inKey = false;
  return text
    .split("\n")
    .map((line, i) => {
      const hit = (kind: string) => (found?.(i + 1, kind), MASK);
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
        inKey = !/-----END /.test(line);
        return hit("private key");
      }
      if (inKey) {
        if (/-----END /.test(line)) inKey = false;
        return MASK;
      }
      let out = line;
      for (const [kind, re] of SHAPES) out = out.replace(re, () => hit(kind));
      out = out.replace(PASSWORD_URL, (_m, a: string, _p, c: string) => a + hit("password in an address") + c);
      // an unquoted value in code is a name or a call; in a settings line it is the value itself
      return out.replace(NAMED, (m, a: string, q: string, v: string) => (VALUE.test(v) && (q || /^(?:\d+\t)?\W*[A-Z][A-Z\d_]*\s*[:=]/.test(out)) ? a + q + hit("named secret") : m));
    })
    .join("\n");
}
