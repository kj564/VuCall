// VuCall backup storage in the user's own Google Drive (appDataFolder).
//
// WhatsApp-style model: only the passphrase-encrypted envelope produced by
// createEncryptedBackup() (see backup.ts) is uploaded, into the hidden
// per-app folder of the *user's* Google account. The VuCall server is not
// involved at all; Google sees ciphertext plus file metadata (name, size,
// timestamps) — never plaintext, never the passphrase.
//
// Auth: Google Identity Services (GIS) OAuth token client in the browser,
// with the narrowest possible scope:
//   https://www.googleapis.com/auth/drive.appdata
// That scope can only touch files this app created in its appDataFolder —
// it cannot read the user's regular Drive files. The only credential in the
// client is the public OAuth client ID (NEXT_PUBLIC_GOOGLE_CLIENT_ID, set at
// build time); there is no client secret in a static web app. See
// docs/BACKUP.md for the Google Cloud Console setup steps.
//
// IMPORTANT: requestAccessToken may open a Google popup, so the functions
// here must be called from a user gesture (e.g. a button click) or the
// browser may block the popup.

import {
  BACKUP_FILE_PREFIX,
  MAX_ENCRYPTED_BACKUP_BYTES,
  backupFileName,
  isBackupFileName,
  type EncryptedBackupBytes,
} from './backup'

export const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'

const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client'
const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'

export interface DriveBackupFile {
  id: string
  name: string
  /** Bytes, when Drive reports it. */
  size?: number
  modifiedTime?: string
  createdTime?: string
}

export class DriveBackupError extends Error {
  readonly status?: number
  readonly reason?: string
  constructor(message: string, options?: { status?: number; reason?: string }) {
    super(message)
    this.name = 'DriveBackupError'
    this.status = options?.status
    this.reason = options?.reason
  }
}

// ---------------------------------------------------------------------------
// Google Identity Services plumbing
// ---------------------------------------------------------------------------

interface GisTokenResponse {
  access_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

interface GisTokenClient {
  requestAccessToken(options?: { prompt?: string }): void
}

interface GoogleIdentityServices {
  accounts: {
    oauth2: {
      initTokenClient(config: {
        client_id: string
        scope: string
        callback: (response: GisTokenResponse) => void
        error_callback?: (error: { type?: string; message?: string }) => void
      }): GisTokenClient
      revoke(accessToken: string, done?: () => void): void
    }
  }
}

function gis(): GoogleIdentityServices | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { google?: GoogleIdentityServices }).google
}

function assertBrowser(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new DriveBackupError('Backup Google Drive hanya tersedia di browser.')
  }
}

/** Public OAuth client ID, inlined at build time. Not a secret. */
function googleClientId(): string {
  const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || ''
  if (!clientId) {
    throw new DriveBackupError(
      'NEXT_PUBLIC_GOOGLE_CLIENT_ID belum diatur saat build, jadi backup ' +
        'Google Drive belum bisa dipakai. Lihat docs/BACKUP.md untuk setup-nya.',
    )
  }
  return clientId
}

/** True when the build was configured with a Google client ID (UI can hide
 *  the Drive backup button otherwise). */
export function isDriveBackupConfigured(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID)
}

let gisLoadPromise: Promise<void> | null = null

function loadGoogleIdentityServices(): Promise<void> {
  assertBrowser()
  if (gis()?.accounts?.oauth2) return Promise.resolve()
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = GIS_SCRIPT_SRC
      script.async = true
      const timer = window.setTimeout(() => {
        gisLoadPromise = null
        reject(
          new DriveBackupError(
            'Memuat Google Identity Services terlalu lama. Periksa koneksi internet lalu coba lagi.',
          ),
        )
      }, 15_000)
      script.onload = () => {
        window.clearTimeout(timer)
        if (gis()?.accounts?.oauth2) resolve()
        else {
          gisLoadPromise = null
          reject(new DriveBackupError('Google Identity Services termuat tapi tidak siap dipakai.'))
        }
      }
      script.onerror = () => {
        window.clearTimeout(timer)
        gisLoadPromise = null
        reject(
          new DriveBackupError(
            'Gagal memuat Google Identity Services (offline atau diblokir). ' +
              'Periksa koneksi internet lalu coba lagi.',
          ),
        )
      }
      document.head.appendChild(script)
    })
  }
  return gisLoadPromise
}

// ---------------------------------------------------------------------------
// Access token (in-memory only; never persisted)
// ---------------------------------------------------------------------------

let tokenClient: GisTokenClient | null = null
let cachedToken: { value: string; expiresAt: number } | null = null
let pendingToken: Promise<string> | null = null
// GIS memanggil callback yang didaftarkan saat initTokenClient (sekali).
// Resolver permintaan yang sedang berjalan disimpan di sini dan diperbarui
// tiap requestAccessToken — tanpa ini, refresh token kedua menggantung
// selamanya karena callback menyelesaikan promise pertama yang sudah selesai.
let pendingResolve: ((token: string) => void) | null = null
let pendingReject: ((error: DriveBackupError) => void) | null = null

async function requestAccessToken(prompt: '' | 'consent' = ''): Promise<string> {
  assertBrowser()
  const clientId = googleClientId()
  await loadGoogleIdentityServices()
  const oauth2 = gis()?.accounts?.oauth2
  if (!oauth2) throw new DriveBackupError('Google Identity Services tidak tersedia.')

  if (pendingToken) return pendingToken
  pendingToken = new Promise<string>((resolve, reject) => {
    pendingResolve = resolve
    pendingReject = reject
    if (!tokenClient) {
      tokenClient = oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_APPDATA_SCOPE,
        callback: (response) => {
          const settleResolve = pendingResolve
          const settleReject = pendingReject
          pendingToken = null
          pendingResolve = null
          pendingReject = null
          if (response.access_token) {
            const ttlMs = Math.max(0, (response.expires_in ?? 3600) - 60) * 1000
            cachedToken = { value: response.access_token, expiresAt: Date.now() + ttlMs }
            settleResolve?.(response.access_token)
          } else {
            settleReject?.(
              new DriveBackupError(
                'Google menolak permintaan akses Drive' +
                  (response.error_description ? `: ${response.error_description}` : '.'),
                { reason: response.error },
              ),
            )
          }
        },
        error_callback: (error) => {
          const settleReject = pendingReject
          pendingToken = null
          pendingResolve = null
          pendingReject = null
          const hint =
            error.type === 'popup_closed'
              ? 'Jendela login Google ditutup sebelum selesai.'
              : error.type === 'popup_failed_to_open'
                ? 'Jendela login Google diblokir browser — izinkan popup untuk situs ini, lalu coba lagi dari tombol backup.'
                : 'Login Google gagal.'
          settleReject?.(new DriveBackupError(hint, { reason: error.type }))
        },
      })
    }
    try {
      tokenClient.requestAccessToken({ prompt })
    } catch (err) {
      pendingToken = null
      pendingResolve = null
      pendingReject = null
      reject(
        new DriveBackupError(
          `Gagal meminta akses Google Drive: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
    }
  })
  return pendingToken
}

async function ensureAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value
  cachedToken = null
  return requestAccessToken('')
}

/** Forget (and revoke) the in-memory Drive token, e.g. on logout. */
export async function disconnectDriveBackup(): Promise<void> {
  const token = cachedToken?.value
  cachedToken = null
  if (token) {
    try {
      gis()?.accounts?.oauth2?.revoke(token)
    } catch {
      // Revocation is best-effort; the token expires on its own (~1 hour).
    }
  }
}

// ---------------------------------------------------------------------------
// Drive REST calls
// ---------------------------------------------------------------------------

interface DriveRequestInit {
  method?: string
  body?: BodyInit
  headers?: Record<string, string>
}

async function toDriveError(response: Response): Promise<DriveBackupError> {
  let reason: string | undefined
  let googleMessage: string | undefined
  try {
    const data = (await response.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string }>; status?: string }
    }
    googleMessage = data.error?.message
    reason = data.error?.errors?.[0]?.reason ?? data.error?.status
  } catch {
    // Non-JSON error body; fall through to the status-based message.
  }
  const suffix = googleMessage ? ` (${googleMessage})` : ''
  let message: string
  if (response.status === 401) {
    message = 'Sesi Google kedaluwarsa atau akses Drive dicabut. Login Google lagi lalu coba kembali.'
  } else if (response.status === 403 && reason === 'storageQuotaExceeded') {
    message = 'Kuota Google Drive kamu penuh, jadi backup tidak bisa diunggah. Kosongkan ruang Drive lalu coba lagi.'
  } else if (response.status === 403 && (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
    message = 'Terlalu banyak permintaan ke Google Drive. Tunggu sebentar lalu coba lagi.'
  } else if (response.status === 403) {
    message = 'Google Drive menolak akses (izin drive.appdata mungkin belum diberikan).'
  } else if (response.status === 404) {
    message = 'File backup tidak ditemukan di Google Drive (mungkin sudah terhapus).'
  } else if (response.status >= 500) {
    message = 'Server Google Drive sedang bermasalah. Coba lagi nanti.'
  } else {
    message = `Permintaan ke Google Drive gagal (HTTP ${response.status}).`
  }
  return new DriveBackupError(message + suffix, { status: response.status, reason })
}

async function driveFetch(url: string, init: DriveRequestInit = {}, allowRetry = true): Promise<Response> {
  const token = await ensureAccessToken()
  let response: Response
  try {
    response = await fetch(url, {
      method: init.method,
      body: init.body,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    })
  } catch {
    throw new DriveBackupError(
      'Tidak bisa menghubungi Google Drive. Periksa koneksi internet lalu coba lagi.',
    )
  }
  if (response.status === 401 && allowRetry) {
    // Token expired/revoked mid-flight: refresh once and retry.
    cachedToken = null
    await requestAccessToken('')
    return driveFetch(url, init, false)
  }
  if (!response.ok) throw await toDriveError(response)
  return response
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** All VuCall backups in the appDataFolder, newest first. */
export async function listBackups(): Promise<DriveBackupFile[]> {
  const files: DriveBackupFile[] = []
  let pageToken: string | undefined
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      spaces: 'appDataFolder',
      q: `name contains '${BACKUP_FILE_PREFIX}' and trashed = false`,
      fields: 'nextPageToken,files(id,name,size,modifiedTime,createdTime)',
      orderBy: 'modifiedTime desc',
      pageSize: '100',
    })
    if (pageToken) params.set('pageToken', pageToken)
    const response = await driveFetch(`${DRIVE_API}/files?${params.toString()}`)
    const data = (await response.json()) as {
      nextPageToken?: string
      files?: Array<{
        id: string
        name: string
        size?: string
        modifiedTime?: string
        createdTime?: string
      }>
    }
    for (const file of data.files ?? []) {
      // `name contains` is a substring match; keep only real backup names.
      if (!isBackupFileName(file.name)) continue
      files.push({
        id: file.id,
        name: file.name,
        size:
          file.size !== undefined && Number.isFinite(Number(file.size))
            ? Number(file.size)
            : undefined,
        modifiedTime: file.modifiedTime,
        createdTime: file.createdTime,
      })
    }
    pageToken = data.nextPageToken
    if (!pageToken) break
  }
  files.sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''))
  return files
}

/**
 * Upload an encrypted backup envelope to the appDataFolder.
 *
 * By default this keeps a single rolling backup (WhatsApp-style): if a
 * backup already exists, the newest one is updated in place and renamed to
 * `filename`; older stray backups are left untouched, never deleted. Pass
 * `{ keepHistory: true }` to always create a new file instead.
 *
 * Only EncryptedBackupBytes are accepted — plaintext must never be uploaded.
 * As a safety net, bytes that look like a serialized plaintext payload are
 * rejected outright.
 */
export async function uploadBackup(
  encryptedBytes: EncryptedBackupBytes,
  filename: string = backupFileName(),
  options?: { keepHistory?: boolean },
): Promise<DriveBackupFile> {
  assertBrowser()
  if (!isBackupFileName(filename)) {
    throw new DriveBackupError(`Nama file backup tidak valid: ${filename}`)
  }
  if (!(encryptedBytes instanceof Uint8Array) || encryptedBytes.length === 0) {
    throw new DriveBackupError('Backup terenkripsi kosong/tidak valid; tidak ada yang diunggah.')
  }
  if (encryptedBytes.length > MAX_ENCRYPTED_BACKUP_BYTES) {
    throw new DriveBackupError(
      `Backup terenkripsi ${encryptedBytes.length} byte melebihi batas ${MAX_ENCRYPTED_BACKUP_BYTES} byte.`,
    )
  }
  // Safety net against accidentally uploading serializeBackup() output:
  // plaintext JSON always starts with {"version":... — an envelope won't.
  const head = new TextDecoder().decode(encryptedBytes.subarray(0, 10))
  if (head.startsWith('{"version"')) {
    throw new DriveBackupError(
      'Ditolak: data terlihat seperti plaintext JSON, bukan envelope terenkripsi. ' +
        'Enkripsi dulu dengan createEncryptedBackup().',
    )
  }

  let existing: DriveBackupFile | undefined
  if (!options?.keepHistory) {
    const backups = await listBackups()
    existing = backups.find((f) => f.name === filename) ?? backups[0]
  }

  const boundary = `vucall-backup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const metadata: Record<string, unknown> = { name: filename, mimeType: 'application/octet-stream' }
  if (!existing) metadata.parents = ['appDataFolder']
  const preamble =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
  const epilogue = `\r\n--${boundary}--`
  const body = new Blob([preamble, encryptedBytes as BlobPart, epilogue], {
    type: `multipart/related; boundary=${boundary}`,
  })

  const fields = 'id,name,size,modifiedTime,createdTime'
  const url = existing
    ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existing.id)}?uploadType=multipart&fields=${fields}`
    : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=${fields}`
  const response = await driveFetch(url, { method: existing ? 'PATCH' : 'POST', body })
  const data = (await response.json()) as {
    id: string
    name: string
    size?: string
    modifiedTime?: string
    createdTime?: string
  }
  return {
    id: data.id,
    name: data.name,
    size: data.size !== undefined ? Number(data.size) : encryptedBytes.length,
    modifiedTime: data.modifiedTime,
    createdTime: data.createdTime,
  }
}

/**
 * Download the newest backup envelope, or null when the appDataFolder has
 * none. The bytes are still encrypted — pass them to
 * restoreEncryptedBackup() with the user's passphrase.
 */
export async function downloadLatestBackup(): Promise<{
  file: DriveBackupFile
  encryptedBytes: EncryptedBackupBytes
} | null> {
  assertBrowser()
  const backups = await listBackups()
  const latest = backups[0]
  if (!latest) return null
  if (latest.size !== undefined && latest.size > MAX_ENCRYPTED_BACKUP_BYTES) {
    throw new DriveBackupError(
      `File backup ${latest.name} berukuran ${latest.size} byte, melebihi batas ` +
        `${MAX_ENCRYPTED_BACKUP_BYTES} byte; unduhan dibatalkan.`,
    )
  }
  const response = await driveFetch(
    `${DRIVE_API}/files/${encodeURIComponent(latest.id)}?alt=media`,
  )
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ENCRYPTED_BACKUP_BYTES) {
    throw new DriveBackupError(
      `File backup ${latest.name} kosong atau melebihi batas ukuran; tidak bisa dipulihkan.`,
    )
  }
  return { file: latest, encryptedBytes: new Uint8Array(buffer) as EncryptedBackupBytes }
}
