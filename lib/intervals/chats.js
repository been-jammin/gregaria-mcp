// Chats: read messages from a standalone chat (DM or group), not an activity thread.
import { get } from "./client.js"

export function getChatMessages(chatId, apiKey, params = {}) {
  return get(`/chats/${chatId}/messages`, apiKey, { params })
}
