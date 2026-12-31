/** Logs are kept for a year: never write secrets or phone numbers that arrive in a URL. */
export function redactUrl(url = '') {
  return url.replace(/([?&](?:secret|token|key|otp|phone|search|sig)=)[^&]*/gi, '$1***')
}

export const requestSerializer = (request) => ({
  method: request.method,
  url: redactUrl(request.url),
  hostname: request.hostname,
  remoteAddress: request.ip,
})
