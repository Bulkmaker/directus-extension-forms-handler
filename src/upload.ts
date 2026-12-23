/**
 * Приём файлов с сайта: POST /forms/upload (multipart/form-data, один файл `file`).
 *
 * Включается FORMS_UPLOAD_ENABLED=true, иначе маршрут отвечает 404. Файл читается
 * потоком с лимитами, проверяется по расширению и сигнатуре (не по заявленному типу)
 * и сохраняется через FilesService в отдельную папку. Дальше сайт присылает id файла
 * во вложениях заявки (/forms/submit).
 */
import { Readable } from 'node:stream'
import busboy from 'busboy'
import { consumeRateLimit } from './antispam/rate-limit.js'
import { detectImageMime, getClientIp } from './shared.js'

export const DEFAULT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_UPLOAD_FOLDER = 'Вложения заявок'
export const DEFAULT_ALLOWED_EXT = 'jpg,jpeg,png,webp,gif,heic,pdf,doc,docx,xls,xlsx,rtf,txt,csv,odt,ods,dwg,dxf,zip'

/** Запас сверх лимита файла на границы multipart и служебные поля. */
const CONTENT_LENGTH_SLACK = 64 * 1024

export interface UploadConfig {
  enabled: boolean
  maxBytes: number
  allowedExt: Set<string>
  folderName: string
  rateMax: number
  rateWindowMs: number
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function loadUploadConfig(env: Record<string, string | undefined> = process.env): UploadConfig {
  const extRaw = (env.FORMS_UPLOAD_ALLOWED_EXT || '').trim() || DEFAULT_ALLOWED_EXT
  return {
    enabled: env.FORMS_UPLOAD_ENABLED === 'true',
    maxBytes: positiveInt(env.FORMS_UPLOAD_MAX_BYTES, DEFAULT_UPLOAD_MAX_BYTES),
    allowedExt: new Set(
      extRaw.split(',').map(item => item.trim().toLowerCase().replace(/^\./, '')).filter(Boolean),
    ),
    folderName: (env.FORMS_UPLOAD_FOLDER || '').trim() || DEFAULT_UPLOAD_FOLDER,
    rateMax: positiveInt(env.FORMS_UPLOAD_RATE_MAX, 20),
    rateWindowMs: positiveInt(env.FORMS_UPLOAD_RATE_WINDOW, 600_000),
  }
}

// ——— Имя файла ———————————————————————————————————————————————————————————

const MAX_NAME_LENGTH = 120

/**
 * Безопасное имя: только basename, без управляющих символов, слэшей и
 * символов смены направления текста; не длиннее 120 знаков, расширение в нижнем регистре.
 */
export function sanitizeFilename(raw: string): string {
  const base = String(raw ?? '')
    .split(/[\\/]/)
    .pop() ?? ''
  let cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')

  const dot = cleaned.lastIndexOf('.')
  let stem = dot > 0 ? cleaned.slice(0, dot) : cleaned
  let ext = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : ''
  if (dot === 0) { stem = ''; ext = '' }

  ext = ext.slice(0, 16)
  const room = MAX_NAME_LENGTH - (ext ? ext.length + 1 : 0)
  stem = stem.trim().slice(0, Math.max(1, room)).trim()
  if (!stem) stem = 'file'
  cleaned = ext ? `${stem}.${ext}` : stem
  return cleaned
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// ——— Сигнатуры ———————————————————————————————————————————————————————————

type Family = 'jpeg' | 'png' | 'webp' | 'gif' | 'heic' | 'pdf' | 'zip' | 'ole' | 'rtf' | 'dwg' | 'text'

const EXT_FAMILY: Record<string, Family> = {
  jpg: 'jpeg',
  jpeg: 'jpeg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  heic: 'heic',
  pdf: 'pdf',
  docx: 'zip',
  xlsx: 'zip',
  odt: 'zip',
  ods: 'zip',
  zip: 'zip',
  doc: 'ole',
  xls: 'ole',
  rtf: 'rtf',
  dwg: 'dwg',
  dxf: 'text',
  txt: 'text',
  csv: 'text',
}

/** Content-Type для сохранения: по расширению, а не по заявленному клиентом. */
export const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  rtf: 'application/rtf',
  txt: 'text/plain',
  csv: 'text/csv',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  dwg: 'application/acad',
  dxf: 'application/dxf',
  zip: 'application/zip',
}

const TEXT_SCAN_BYTES = 8192
const HEIC_BRANDS = new Set(['heic', 'heix', 'mif1'])

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false
  return bytes.every((byte, i) => buf[offset + i] === byte)
}

/** Определяет семейство формата по содержимому или null. */
export function detectFamily(buf: Buffer): Family | null {
  const image = detectImageMime(buf)
  if (image === 'image/jpeg') return 'jpeg'
  if (image === 'image/png') return 'png'
  if (image === 'image/webp') return 'webp'
  if (image === 'image/gif') return 'gif'
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buf.toString('latin1', 8, 12))) return 'heic'
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return 'pdf'
  if (startsWith(buf, [0x50, 0x4B, 0x03, 0x04])) return 'zip'
  if (startsWith(buf, [0xD0, 0xCF, 0x11, 0xE0])) return 'ole'
  if (startsWith(buf, [0x7B, 0x5C, 0x72, 0x74, 0x66])) return 'rtf'
  if (startsWith(buf, [0x41, 0x43, 0x31, 0x30])) return 'dwg'
  return null
}

function looksLikeText(buf: Buffer): boolean {
  const end = Math.min(buf.length, TEXT_SCAN_BYTES)
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return false
  }
  return true
}

/** Расширение и содержимое должны совпасть по семейству. */
export function matchesSignature(ext: string, buf: Buffer): boolean {
  const family = EXT_FAMILY[ext]
  if (!family || buf.length === 0) return false
  if (family === 'text') return looksLikeText(buf)
  return detectFamily(buf) === family
}

// ——— Папка загрузок ——————————————————————————————————————————————————————

export interface UploadContext {
  services: any
  getSchema: () => Promise<any>
}

const folderCache = new Map<string, string>()

export function resetUploadFolderCache(): void {
  folderCache.clear()
}

/** id папки загрузок: ищем по имени без родителя, при отсутствии создаём. */
export async function getUploadFolderId(ctx: UploadContext, name: string): Promise<string> {
  const cached = folderCache.get(name)
  if (cached) return cached

  const schema = await ctx.getSchema()
  const { ItemsService } = ctx.services
  const folders = new ItemsService('directus_folders', { schema, accountability: { admin: true } })
  const rows = await folders.readByQuery({
    filter: { _and: [{ name: { _eq: name } }, { parent: { _null: true } }] },
    fields: ['id'],
    limit: 1,
  })
  let id = Array.isArray(rows) && rows[0]?.id ? String(rows[0].id) : ''
  if (!id) {
    id = String(await folders.createOne({ name }))
    console.log(`[forms-handler] Upload: создана папка «${name}» (${id})`)
  }
  folderCache.set(name, id)
  return id
}

/**
 * Оставляет вложения, чьи файлы лежат в папке загрузок. Остальные выбрасывает
 * с предупреждением в лог. Любой сбой проверки: вложения не принимаются (fail closed).
 */
export async function filterAttachmentsToUploadFolder<T extends { id?: string, name?: string }>(
  attachments: T[],
  ctx: UploadContext,
  folderName: string,
): Promise<T[]> {
  if (attachments.length === 0) return attachments

  const withId = attachments.filter(item => typeof item.id === 'string' && item.id)
  let allowed = new Set<string>()
  try {
    if (withId.length > 0) {
      const folderId = await getUploadFolderId(ctx, folderName)
      const schema = await ctx.getSchema()
      const { ItemsService } = ctx.services
      const files = new ItemsService('directus_files', { schema, accountability: { admin: true } })
      const rows = await files.readByQuery({
        filter: { _and: [{ id: { _in: withId.map(item => item.id) } }, { folder: { _eq: folderId } }] },
        fields: ['id'],
        limit: -1,
      })
      allowed = new Set((Array.isArray(rows) ? rows : []).map((row: any) => String(row.id)))
    }
  }
  catch (err) {
    console.error('[forms-handler] Upload: не удалось проверить папку вложений, вложения отброшены:', err)
    return []
  }

  const kept: T[] = []
  for (const item of attachments) {
    if (item.id && allowed.has(item.id)) kept.push(item)
    else console.warn(`[forms-handler] Upload: вложение ${item.id || '(без id)'} «${item.name ?? ''}» не из папки загрузок, отброшено`)
  }
  return kept
}

// ——— Маршрут ————————————————————————————————————————————————————————————

type Reply = (status: number, error: string) => void

function readFirstStorage(): string {
  const first = (process.env.STORAGE_LOCATIONS || '').split(',')[0]?.trim()
  return first || 'local'
}

interface ParsedUpload {
  filename: string
  buffer: Buffer
}

export function registerUploadRoute(router: any, ctx: UploadContext): void {
  router.post('/upload', async (req: any, res: any) => {
    const config = loadUploadConfig()
    if (!config.enabled) {
      return res.status(404).json({ success: false, error: 'Not found' })
    }

    const fail: Reply = (status, error) => res.status(status).json({ success: false, error })
    const ip = getClientIp(req)

    try {
      const contentType = String(req.headers?.['content-type'] || '')
      if (!/^multipart\/form-data/i.test(contentType)) {
        return fail(400, 'Некорректный запрос: нужна отправка файла формой')
      }

      const declared = Number(req.headers?.['content-length'] || 0)
      if (declared > config.maxBytes + CONTENT_LENGTH_SLACK) {
        console.warn(`[forms-handler] Upload rejected (Content-Length ${declared}) from IP: ${ip}`)
        return fail(413, `Файл слишком большой. Максимум ${formatMegabytes(config.maxBytes)}`)
      }

      const allowedByRate = await consumeRateLimit('upload', ip, config.rateMax, config.rateWindowMs)
      if (!allowedByRate) {
        console.warn(`[forms-handler] Upload rate limit exceeded for IP: ${ip}`)
        return fail(429, 'Слишком много загрузок. Попробуйте позже')
      }

      const parsed = await parseMultipart(req, res, config)
      if ('error' in parsed) return fail(parsed.status, parsed.error)

      const name = sanitizeFilename(parsed.filename)
      const ext = extensionOf(name)
      if (!ext || !config.allowedExt.has(ext) || !EXT_FAMILY[ext]) {
        console.warn(`[forms-handler] Upload rejected: расширение «${ext}» не разрешено (IP ${ip})`)
        return fail(415, 'Этот тип файла не принимается')
      }
      if (!matchesSignature(ext, parsed.buffer)) {
        console.warn(`[forms-handler] Upload rejected: содержимое не соответствует .${ext} (IP ${ip})`)
        return fail(415, 'Содержимое файла не соответствует его типу')
      }

      const mimeType = EXT_MIME[ext] || 'application/octet-stream'
      const id = await saveFile(ctx, config, name, mimeType, parsed.buffer)
      console.log(`[forms-handler] Upload saved: ${id} (${parsed.buffer.length} bytes, .${ext}) from IP: ${ip}`)
      return res.status(200).json({
        success: true,
        file: { id, name, size: parsed.buffer.length, mimeType },
      })
    }
    catch (error) {
      console.error('[forms-handler] Upload error:', error)
      return fail(500, 'Не удалось сохранить файл. Попробуйте позже')
    }
  })
}

function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} МБ`
}

async function saveFile(ctx: UploadContext, config: UploadConfig, name: string, mimeType: string, buffer: Buffer): Promise<string> {
  const folder = await getUploadFolderId(ctx, config.folderName)
  const schema = await ctx.getSchema()
  const { FilesService } = ctx.services
  const files = new FilesService({ schema, accountability: { admin: true } })
  try {
    const id = await files.uploadOne(Readable.from([buffer]), {
      filename_download: name,
      type: mimeType,
      storage: readFirstStorage(),
      folder,
      title: name,
    })
    return String(id)
  }
  catch (err) {
    // Папку могли удалить вручную: в следующий раз найдём или создадим заново.
    folderCache.delete(config.folderName)
    throw err
  }
}

function parseMultipart(
  req: any,
  res: any,
  config: UploadConfig,
): Promise<ParsedUpload | { error: string, status: number }> {
  return new Promise((resolve) => {
    let settled = false
    let tooBig = false
    let filesLimit = false
    let fieldsLimit = false
    let fileSeen = false
    let filename = ''
    const chunks: Buffer[] = []

    const finish = (result: ParsedUpload | { error: string, status: number }, abort = false) => {
      if (settled) return
      settled = true
      if (abort) {
        // Остальное тело не читаем: отвечаем и закрываем соединение.
        res.setHeader?.('Connection', 'close')
        res.once?.('finish', () => req.destroy?.())
        req.unpipe?.(bb)
        req.resume?.()
      }
      resolve(result)
    }

    let bb: ReturnType<typeof busboy>
    try {
      bb = busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: {
          fileSize: config.maxBytes,
          files: 1,
          fields: 5,
          fieldSize: 1024,
          parts: 8,
        },
      })
    }
    catch {
      return resolve({ status: 400, error: 'Некорректный запрос: не удалось разобрать файл' })
    }

    bb.on('file', (field, stream, info) => {
      if (field !== 'file' || fileSeen) {
        stream.resume()
        return
      }
      fileSeen = true
      filename = info.filename || ''
      stream.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      stream.on('limit', () => {
        tooBig = true
        chunks.length = 0
        finish({ status: 413, error: `Файл слишком большой. Максимум ${formatMegabytes(config.maxBytes)}` }, true)
      })
    })
    bb.on('filesLimit', () => { filesLimit = true })
    bb.on('fieldsLimit', () => { fieldsLimit = true })
    bb.on('partsLimit', () => { fieldsLimit = true })
    bb.on('error', () => {
      finish({ status: 400, error: 'Некорректный запрос: не удалось разобрать файл' }, true)
    })
    bb.on('close', () => {
      if (tooBig) return
      if (filesLimit) return finish({ status: 400, error: 'Можно загрузить только один файл за раз' })
      if (fieldsLimit) return finish({ status: 400, error: 'Некорректный запрос' })
      if (!fileSeen) return finish({ status: 400, error: 'Файл не выбран' })
      const buffer = Buffer.concat(chunks)
      if (buffer.length === 0) return finish({ status: 400, error: 'Файл пустой' })
      finish({ filename, buffer })
    })
    req.on?.('aborted', () => finish({ status: 400, error: 'Загрузка прервана' }))

    req.pipe(bb)
  })
}
