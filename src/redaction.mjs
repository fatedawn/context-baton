export const USER_HOME = /(?:[a-z]:[\\/]+users[\\/]+|\/(?:home|Users)\/)(?!<REDACTED)[^\\/\s"'<>]+/gi;

const SCAN_PATTERNS = Object.freeze([
  { category: "user_path", re: USER_HOME, mask: "<REDACTED_HOME>" },
  {
    category: "pem_private_key", mask: "<REDACTED_PRIVATE_KEY>",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    category: "connection_string_credentials",
    re: /\b[a-zA-Z][a-zA-Z0-9+.-]{0,63}:\/\/(?!<REDACTED>:<REDACTED>@)[^/\s:@]*:(?!<REDACTED>@)[^/\s@]+@/g,
  },
  {
    category: "connection_string_kv_secret",
    re: /(\b(?:Pwd|AccountKey|SharedAccessKey)\s*=\s*)(?!<REDACTED)[^;\s"'`]+/gi,
  },
  {
    category: "provider_api_key", mask: "<REDACTED_KEY>",
    re: /\b(?:sk-[A-Za-z0-9_\-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{16,}|AIza[0-9A-Za-z_\-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z\-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_\-]{20,})\b/g,
  },
  {
    category: "jwt", mask: "<REDACTED_JWT>",
    re: /\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b/g,
  },
  {
    category: "bearer_token",
    re: /(\b(?:Authorization\s*[:=]\s*)?Bearer\s+)(?!<REDACTED)[A-Za-z0-9._~+\/=-]+/gi,
  },
  {
    category: "credential_kv",
    re: /(\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|id[_-]?)?token|client[_-]?secret|password|passwd|secret|cookie|set-cookie)["']?\s*[:=]\s*)(?!(?:["']?<REDACTED|[\s]))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`,;&}]+)/gi,
  },
  {
    category: "email", mask: "<REDACTED_EMAIL>",
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    category: "private_ip", mask: "<REDACTED_PRIVATE_IP>",
    re: /\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g,
  },
]);

export function redactionPreview(findings = []) {
  const counts = {};
  for (const finding of findings || []) {
    const name = String(finding.category || finding.rule || "unknown");
    counts[name] = (counts[name] || 0) + Number(finding.count || 1);
  }
  return Object.entries(counts).map(([rule, hits]) => ({ rule, hits }));
}

// Allow only complete matched literals (or a complete credential value).
// No regex execution or placeholder substitution on user-controlled data.
export function redactWithPreview(input, { allowlist = [] } = {}) {
  let value = typeof input === "string" ? input : "";
  const allowed = new Set(allowlist);
  const findings = [];
  for (const { category, re, mask = "<REDACTED>" } of SCAN_PATTERNS) {
    let count = 0;
    value = value.replace(re, (match, capture) => {
      const prefix = typeof capture === "string" ? capture : "";
      const body = match.slice(prefix.length);
      if (allowed.has(match) || allowed.has(body) || (prefix && allowed.has(body.replace(/^["']|["']$/g, "")))) {
        return match;
      }
      count++;
      if (category === "connection_string_credentials") {
        return match.slice(0, match.indexOf("://") + 3) + "<REDACTED>:<REDACTED>@";
      }
      return prefix + mask;
    });
    if (count) findings.push({ category, count });
  }
  return { value, findings, redaction_preview: redactionPreview(findings) };
}

export function scanSecretsAndPii(input, options) {
  const { findings } = redactWithPreview(input, options);
  return { clean: findings.length === 0, findings };
}

export function redactSecretsAndPii(input, options) {
  return redactWithPreview(input, options).value;
}
