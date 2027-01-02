/**
 * Accept a DELETE that says `Content-Type: application/json` but carries no body.
 *
 * The customer app labels every request as JSON, including deletes that send nothing
 * (cart "Remove", clear cart, address and wishlist delete...). Fastify 4 ignored the label;
 * Fastify 5 tries to parse the missing body and answers 400 FST_ERR_CTP_EMPTY_JSON_BODY,
 * so every installed build broke when the server was upgraded. Dropping the label when
 * there is nothing to read gives those requests the old behaviour back. A DELETE that
 * does send a body (account deletion) is left alone and still parsed.
 */
export async function allowEmptyDelete(request) {
  if (request.method !== 'DELETE') return
  const { headers } = request
  const length = headers['content-length']
  const hasNoBody = headers['transfer-encoding'] === undefined && (length === undefined || length === '0')
  if (hasNoBody) delete headers['content-type']
}
