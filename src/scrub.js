// Pattern-based secret scrubbing. Runs on everything sent to Memoria and everything a hook
// prints. It catches common token shapes; it is not a guarantee.
const R = '[REDACTED]';

const PATTERNS = [
  // PEM blocks (private keys, certificates, ...)
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, R],
  // Memoria API keys
  [/\bmem_[A-Za-z0-9][A-Za-z0-9_-]{14,}/g, R],
  // Anthropic, then OpenAI-style sk- keys
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, R],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, R],
  // Stripe-style live/test secret keys
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, R],
  // Bearer tokens (keep the word, hide the token)
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${R}`],
  // AWS access key IDs and secret keys written as assignments
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R],
  [/(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi, `$1${R}`],
  // GitHub
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  // npm
  [/\bnpm_[A-Za-z0-9]{30,}/g, R],
  // Slack tokens and webhooks
  [/\bxox[abposre]-[A-Za-z0-9-]{10,}/g, R],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, R],
  // Google API keys, OAuth access tokens and client secrets
  [/\bAIza[0-9A-Za-z_-]{35}/g, R],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, R],
  [/\bGOCSPX-[0-9A-Za-z_-]{20,}/g, R],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R],
  // password=..., api_key: ..., secret = "..." (keep the label)
  [/\b((?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|password|passwd)\s*[=:]\s*["']?)[^\s"',;]{8,}/gi, `$1${R}`],
];

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace known secret patterns (and any extra literal secrets) with [REDACTED]. */
export function scrub(text, extraSecrets = []) {
  if (text == null) return '';
  let out = String(text);
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), R);
    }
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
