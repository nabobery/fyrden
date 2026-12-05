// No k6 imports, so the unit tests can load it under Node.

function structured1102(body) {
  try {
    const problem = JSON.parse(body);
    return problem?.cloudflare_error === true && problem.error_code === 1102;
  } catch {
    return false;
  }
}

/**
 * Whether an answer is Cloudflare error 1102, a Worker over its CPU or memory
 * limit. In order: the `cf-error-type` header Cloudflare sets on the error
 * pages it makes (verified:
 * https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-error-headers/);
 * the structured JSON error it sends a client asking for JSON, with
 * `cloudflare_error` and `error_code` (verified:
 * https://developers.cloudflare.com/fundamentals/reference/error-responses/);
 * then a 5xx page whose text names 1102 (that the page does is unverified).
 * Fyrden's own JSON answers have no `cloudflare_error`.
 *
 * @param {{ status: number, contentType: string, body: string, errorType: string }} answer
 */
export function isCpuLimitError(answer) {
  if (answer.errorType !== "") return answer.errorType.trim() === "1102";
  if (answer.status < 500 || answer.status > 599) return false;
  if (/json/i.test(answer.contentType)) return structured1102(answer.body);
  return /(?<![0-9])1102(?![0-9])/.test(answer.body);
}
