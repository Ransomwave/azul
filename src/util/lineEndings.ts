const CRLF_PATTERN = /\r\n/g;
const LF_PATTERN = /\n/g;

/** Converts CRLF line endings to LF, the line ending Studio scripts use. */
export function toStudioSource(source: string): string {
  return source.replace(CRLF_PATTERN, "\n");
}

/** Gives `source` the line endings `existing` uses, so rewriting a file keeps its style. */
export function withLineEndingsOf(existing: string, source: string): string {
  const studioSource = toStudioSource(source);
  return existing.includes("\r\n")
    ? studioSource.replace(LF_PATTERN, "\r\n")
    : studioSource;
}
