const SAFE_ERROR_PATTERN = /^[a-zA-Z0-9_.: -]{1,160}$/;
const HTML_PATTERN = /<(!doctype|html|head|body|script)\b/i;

// A short description that is safe to log: the server's own error when it is
// plain text, never the rest of the response.
export function httpErrorDetail(status, body, rawBody = "") {
  const serverError = typeof body?.error === "string" ? body.error.trim() : "";
  if (SAFE_ERROR_PATTERN.test(serverError)) return serverError;
  if (typeof rawBody === "string" && HTML_PATTERN.test(rawBody)) {
    return `HTTP ${status} (HTML gateway response)`;
  }
  return `HTTP ${status}`;
}
