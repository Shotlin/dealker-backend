import fs from 'node:fs'
import path from 'node:path'

import { CHAT_FILE_TYPES, chatFilePath, verifyChatLink } from '../../utils/chat-files.js'

/** GET /api/v1/media/chat/:month/:name — a chat attachment, only through a signed link. */
export default async function chatFileRoutes(fastify) {
  fastify.get('/chat/:month/:name', async (request, reply) => {
    const key = `${request.params.month}/${request.params.name}`
    const { exp, sig } = request.query || {}
    if (!verifyChatLink(key, exp, sig)) return reply.code(403).send({ success: false, code: 'LINK_INVALID', message: 'This link is invalid or has expired' })
    const file = chatFilePath(key)
    if (!fs.existsSync(file)) return reply.code(404).send({ success: false, code: 'NOT_FOUND', message: 'File not found' })
    const ext = path.extname(file).slice(1)
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin')
    reply.header('Cache-Control', 'private, max-age=86400')
    reply.header('Content-Disposition', ext === 'doc' || ext === 'docx' ? `attachment; filename="file.${ext}"` : 'inline')
    return reply.type(CHAT_FILE_TYPES[ext] || 'application/octet-stream').send(fs.createReadStream(file))
  })
}
