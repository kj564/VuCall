'use client'

import { API_URL, ApiError, apiRequest, type ApiUser } from './api'

/**
 * Endpoint sekunder (profil/push/lampiran) sebagai modul terpisah agar
 * tidak masuk initial load Chats; hanya chunk lazy yang mengimpornya.
 */
export const apiExtras = {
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
}

/** Unggah ciphertext lampiran (body mentah, bukan JSON). */
export async function uploadAttachmentCiphertext(
  token: string,
  uploadPath: string,
  ciphertext: ArrayBuffer,
): Promise<void> {
  const res = await fetch(`${API_URL}${uploadPath}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
    },
    body: ciphertext,
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new ApiError(res.status, data.error || `Unggahan lampiran gagal (${res.status})`)
  }
}

/** Unduh ciphertext lampiran; dekripsi selalu di client. */
export async function downloadAttachmentCiphertext(
  token: string,
  attachmentId: string,
): Promise<ArrayBuffer> {
  const res = await fetch(`${API_URL}/api/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new ApiError(res.status, data.error || `Unduhan lampiran gagal (${res.status})`)
  }
  return res.arrayBuffer()
}
