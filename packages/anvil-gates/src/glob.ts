export function normalizePosixRelativePath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Compiles a repository-relative POSIX glob pattern (`**`, `*`, `?`) into a deterministic RegExp.
 */
export function compilePosixGlob(pattern: string): RegExp {
  const norm = normalizePosixRelativePath(pattern.trim());
  let regexStr = "^";
  let i = 0;

  while (i < norm.length) {
    // Leading `**/` matches zero or more directory prefixes.
    if (i === 0 && norm.startsWith("**/")) {
      regexStr += "(?:.+/)?";
      i += 3;
      continue;
    }

    // Middle `/**/` matches `/` or `/any/nested/dirs/`.
    if (norm.slice(i, i + 4) === "/**/") {
      regexStr += "/(?:.+/)?";
      i += 4;
      continue;
    }

    // Trailing `/**` matches anything inside the directory.
    if (i + 3 === norm.length && norm.endsWith("/**")) {
      regexStr += "/.+";
      i += 3;
      continue;
    }

    if (norm.slice(i, i + 2) === "**") {
      regexStr += ".*";
      i += 2;
      continue;
    }

    const ch = norm[i]!;
    if (ch === "*") {
      regexStr += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }

    regexStr += escapeRegexChar(ch);
    i += 1;
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

export function matchesAnyGlob(
  relativePath: string,
  patterns: readonly string[],
): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const normalized = normalizePosixRelativePath(relativePath);
  return patterns.some((p) => compilePosixGlob(p).test(normalized));
}
