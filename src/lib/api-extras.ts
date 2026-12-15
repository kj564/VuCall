'use client'

import {
  API_URL,
  ApiError,
  apiRequest,
  type ApiUser,
  type CallMode,
  type CallRecord,
  type CallStatus,
  type ConversationSetting,
} from './api'

/**
 * Endpoint sekunder (kontak/panggilan/pengaturan percakapan/profil/push/
 * lampiran) sebagai modul terpisah agar tidak masuk initial load Chats;
 * dimuat dinamis setelah login atau dari chunk lazy.
 */
export const apiExtras = {
  searchUsers: (token: string, q: string) =>
    apiRequest<{ users: ApiUser[] }>(`/api/users/search?q=${encodeURIComponent(q)}`, { token }),
  getUser: (token: string, id: string) =>
    apiRequest<{ user: ApiUser }>(`/api/users/${encodeURIComponent(id)}`, { token }),
  listContacts: (token: string) => apiRequest<{ contacts: ApiUser[] }>('/api/contacts', { token }),
  addContact: (token: string, contactId: string) =>
    apiRequest('/api/contacts', { method: 'POST', token, body: { contactId } }),
  removeContact: (token: string, contactId: string) =>
    apiRequest(`/api/contacts/${encodeURIComponent(contactId)}`, { method: 'DELETE', token }),
  listConversationSettings: (token: string) =>
    apiRequest<{ settings: ConversationSetting[] }>('/api/conversation-settings', { token }),
  putConversationSetting: (
    token: string,
    peerId: string,
    setting: { nickname: string | null; theme: string; quickEmoji: string },
  ) =>
    apiRequest<{ setting: ConversationSetting }>(
      `/api/conversation-settings/${encodeURIComponent(peerId)}`,
      { method: 'PUT', token, body: setting },
    ),
  presence: (token: string) =>
    apiRequest<{ ok: true; lastSeenAt: number }>('/api/presence', { method: 'POST', token }),
  listCalls: (token: string) => apiRequest<{ calls: CallRecord[] }>('/api/calls', { token }),
  createCall: (token: string, calleeId: string, mode: CallMode) =>
    apiRequest<{ call: CallRecord }>('/api/calls', {
      method: 'POST',
      token,
      body: { calleeId, mode },
    }),
  updateCall: (token: string, callId: string, status: CallStatus) =>
    apiRequest<{ call: CallRecord }>(`/api/calls/${encodeURIComponent(callId)}`, {
      method: 'PATCH',
      token,
      body: { status },
    }),
  updateProfile: (
    token: string,
    profile: { displayName?: string; avatarDataUrl?: string | null },
  ) =>
    apiRequest<{ user: ApiUser }>('/api/me/profile', { method: 'PUT', token, body: profile }),
  pushConfig: (token: string) =>
    apiRequest<{ configured: boolean; publicKey: string | null }>('/api/push/config', { token }),
  savePushSubscription: (token: string, subscription: PushSubscriptionJSON) =>
    apiRequest('/api/push/subscriptions', { method: 'POST', token, body: subscription }),
  deletePushSubscription: (token: string, endpoint: string) =>
    apiRequest('/api/push/subscriptions', { method: 'DELETE', token, body: { endpoint } }),
  testPush: (token: string) =>
    apiRequest<{ ok: boolean; sent: number; failed: number }>('/api/push/test', {
      method: 'POST',
      token,
    }),
  attachmentConfig: (token: string) =>
    apiRequest<{ configured: boolean; maxBytes: number }>('/api/attachments/config', { token }),
  initAttachment: (token: string, recipientId: string, size: number) =>
    apiRequest<{ attachment: { id: string; uploadPath: string; maxBytes: number } }>(
      '/api/attachments/init',
      { method: 'POST', token, body: { recipientId, size } },
    ),
  deleteAttachment: (token: string, attachmentId: string) =>
    apiRequest(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
      method: 'DELETE',
      token,
    }),
}

/** Unggah ciphertext dengan progres byte sejati via XHR (fetch tidak punya upload progress). */
export function uploadAttachmentCiphertext(
  token: string,
  uploadPath: string,
  ciphertext: ArrayBuffer,
  onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', `${API_URL}${uploadPath}`)
    xhr.setRequestHeader('authorization', `Bearer ${token}`)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve()
      let message = `Unggahan lampiran gagal (${xhr.status})`
      try {
        const data = JSON.parse(xhr.responseText) as { error?: string }
        if (data.error) message = data.error
      } catch {
        // Respons bukan JSON; pakai pesan status.
      }
      reject(new ApiError(xhr.status, message))
    }
    xhr.onerror = () => reject(new Error('Unggahan lampiran gagal: jaringan terputus.'))
    xhr.send(ciphertext)
  })
}

/** Unduh ciphertext dengan progres byte sejati; dekripsi selalu di client. */
export async function downloadAttachmentCiphertext(
  token: string,
  attachmentId: string,
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void,
): Promise<ArrayBuffer> {
  const res = await fetch(`${API_URL}/api/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new ApiError(res.status, data.error || `Unduhan lampiran gagal (${res.status})`)
  }
  if (!res.body || !onProgress) return res.arrayBuffer()
  const totalHeader = Number(res.headers.get('content-length'))
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
    onProgress(received, total)
  }
  const merged = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged.buffer
}
