/**
 * Which forwarded addresses to believe. Fastify 5 refuses a bare hop count because a client that reaches the
 * server directly could then invent its own address, so the first hop must also be on our private network
 * (nginx on the same machine, seen through the Docker bridge).
 */
const PRIVATE = /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i

export function trustProxyHops(hops) {
  if (!hops) return false
  return (address, i) => i < hops && (i > 0 || PRIVATE.test(String(address).replace(/^::ffff:/i, '')))
}
