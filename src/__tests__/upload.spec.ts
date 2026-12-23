import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import {
  detectFamily,
  filterAttachmentsToUploadFolder,
  loadUploadConfig,
  matchesSignature,
  registerUploadRoute,
  resetUploadFolderCache,
  sanitizeFilename,
} from '../upload.js'
import { rateLimitStore } from '../antispam/rate-limit.js'

const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]), Buffer.alloc(32, 1)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(32, 1)])
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n')
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00]), Buffer.alloc(30, 2)])
const OLE = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(30, 2)])
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(20)])
const RTF = Buffer.from('{\\rtf1\\ansi hello}')
const DWG = Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(40)])
const TEXT = Buffer.from('a,b,c\n1,2,3\n')

describe('сигнатуры и расширения', () => {
  it('принимает совпадающие пары', () => {
    expect(matchesSignature('jpg', JPEG)).toBe(true)
    expect(matchesSignature('jpeg', JPEG)).toBe(true)
    expect(matchesSignature('png', PNG)).toBe(true)
    expect(matchesSignature('pdf', PDF)).toBe(true)
    expect(matchesSignature('docx', ZIP)).toBe(true)
    expect(matchesSignature('xlsx', ZIP)).toBe(true)
    expect(matchesSignature('odt', ZIP)).toBe(true)
    expect(matchesSignature('ods', ZIP)).toBe(true)
    expect(matchesSignature('zip', ZIP)).toBe(true)
    expect(matchesSignature('doc', OLE)).toBe(true)
    expect(matchesSignature('xls', OLE)).toBe(true)
    expect(matchesSignature('heic', HEIC)).toBe(true)
    expect(matchesSignature('rtf', RTF)).toBe(true)
    expect(matchesSignature('dwg', DWG)).toBe(true)
    expect(matchesSignature('txt', TEXT)).toBe(true)
    expect(matchesSignature('csv', TEXT)).toBe(true)
    expect(matchesSignature('dxf', Buffer.from('0\nSECTION\n2\nHEADER\n'))).toBe(true)
  })

  it('отклоняет несовпадение семейства', () => {
    expect(matchesSignature('png', JPEG)).toBe(false)
    expect(matchesSignature('pdf', JPEG)).toBe(false)
    expect(matchesSignature('jpg', PDF)).toBe(false)
    expect(matchesSignature('docx', OLE)).toBe(false)
    expect(matchesSignature('doc', ZIP)).toBe(false)
    expect(matchesSignature('txt', JPEG)).toBe(false)
    expect(matchesSignature('csv', ZIP)).toBe(false)
    expect(matchesSignature('heic', JPEG)).toBe(false)
  })

  it('неизвестное расширение и пустой файл не проходят', () => {
    expect(matchesSignature('exe', Buffer.from('MZ'))).toBe(false)
    expect(matchesSignature('txt', Buffer.alloc(0))).toBe(false)
  })

  it('detectFamily: нет совпадения — null', () => {
    expect(detectFamily(Buffer.from('plain text here'))).toBeNull()
  })
})

describe('sanitizeFilename', () => {
  it('убирает путь и слэши', () => {
    expect(sanitizeFilename('../../etc/passwd.txt')).toBe('passwd.txt')
    expect(sanitizeFilename('C:\\Users\\x\\план.PDF')).toBe('план.pdf')
  })

  it('убирает управляющие символы и смену направления', () => {
    expect(sanitizeFilename('a\u0000b\r\nc\u202Etxt.pdf')).toBe('abctxt.pdf')
  })

  it('режет до 120 знаков, сохраняя расширение', () => {
    const name = sanitizeFilename(`${'я'.repeat(300)}.JPEG`)
    expect(name.length).toBeLessThanOrEqual(120)
    expect(name.endsWith('.jpeg')).toBe(true)
  })

  it('пустое имя и скрытые файлы', () => {
    expect(sanitizeFilename('')).toBe('file')
    expect(sanitizeFilename('.pdf')).toBe('pdf') // без расширения, дальше отклонится 415
    expect(sanitizeFilename('...')).toBe('file')
  })
})

describe('loadUploadConfig', () => {
  it('значения по умолчанию', () => {
    const c = loadUploadConfig({})
    expect(c.enabled).toBe(false)
    expect(c.maxBytes).toBe(10485760)
    expect(c.folderName).toBe('Вложения заявок')
    expect(c.rateMax).toBe(20)
    expect(c.rateWindowMs).toBe(600000)
    expect(c.allowedExt.has('dwg')).toBe(true)
  })

  it('переопределения', () => {
    const c = loadUploadConfig({
      FORMS_UPLOAD_ENABLED: 'true',
      FORMS_UPLOAD_MAX_BYTES: '1000',
      FORMS_UPLOAD_ALLOWED_EXT: 'PDF, .png',
    })
    expect(c.enabled).toBe(true)
    expect(c.maxBytes).toBe(1000)
    expect([...c.allowedExt]).toEqual(['pdf', 'png'])
  })
})

function makeFilesCtx(rows: Array<{ id: string }>, existingFolder = 'folder-1') {
  const folderRead = vi.fn(async () => (existingFolder ? [{ id: existingFolder }] : []))
  const folderCreate = vi.fn(async () => 'folder-new')
  const fileRead = vi.fn(async () => rows)
  class ItemsService {
    constructor(public collection: string) {}
    readByQuery(q: any) { return this.collection === 'directus_folders' ? folderRead(q) : fileRead(q) }
    createOne(d: any) { return folderCreate(d) }
  }
  return { ctx: { services: { ItemsService }, getSchema: async () => ({}) }, folderRead, folderCreate, fileRead }
}

describe('фильтр вложений по папке загрузок', () => {
  beforeEach(() => resetUploadFolderCache())

  it('оставляет только файлы из папки', async () => {
    const { ctx, fileRead } = makeFilesCtx([{ id: 'a' }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await filterAttachmentsToUploadFolder(
      [{ id: 'a', name: 'ok.pdf' }, { id: 'b', name: 'чужой.pdf' }, { name: 'без id' }],
      ctx,
      'Вложения заявок',
    )
    expect(result.map(x => x.id)).toEqual(['a'])
    expect(warn).toHaveBeenCalledTimes(2)
    const query = fileRead.mock.calls[0][0] as any
    expect(JSON.stringify(query.filter)).toContain('folder-1')
    warn.mockRestore()
  })

  it('создаёт папку, если её нет', async () => {
    const { ctx, folderCreate } = makeFilesCtx([], '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await filterAttachmentsToUploadFolder([{ id: 'a', name: 'x' }], ctx, 'Вложения заявок')
    expect(folderCreate).toHaveBeenCalledWith({ name: 'Вложения заявок' })
    warn.mockRestore()
  })

  it('сбой проверки: вложения отбрасываются', async () => {
    const ctx = {
      services: { ItemsService: class { readByQuery() { throw new Error('db down') } } },
      getSchema: async () => ({}),
    }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await filterAttachmentsToUploadFolder([{ id: 'a', name: 'x' }], ctx, 'Вложения заявок')
    expect(result).toEqual([])
    err.mockRestore()
  })
})

// ——— маршрут ————————————————————————————————————————————————————————————

function multipart(parts: Array<{ name: string, filename?: string, data: Buffer | string }>) {
  const boundary = '----testboundary'
  const chunks: Buffer[] = []
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n${p.filename !== undefined ? 'Content-Type: application/octet-stream\r\n' : ''}\r\n`))
    chunks.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data))
    chunks.push(Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

function makeReq(parts: Parameters<typeof multipart>[0], ip = '1.1.1.1', extraHeaders: Record<string, string> = {}) {
  const { body, contentType } = multipart(parts)
  const req: any = Readable.from([body])
  req.headers = { 'content-type': contentType, 'content-length': String(body.length), 'x-real-ip': ip, ...extraHeaders }
  req.socket = {}
  return req
}

function makeRes() {
  let resolveDone: () => void
  const done = new Promise<void>((r) => { resolveDone = r })
  const res: any = {
    statusCode: 0,
    body: null,
    headers: {} as Record<string, string>,
    status(code: number) { res.statusCode = code; return res },
    json(payload: any) { res.body = payload; resolveDone(); return res },
    setHeader(k: string, v: string) { res.headers[k] = v },
    once() {},
    done,
  }
  return res
}

function setup() {
  let handler: any
  const uploadOne = vi.fn(async () => 'file-123')
  const folderRead = vi.fn(async () => [{ id: 'folder-1' }])
  class ItemsService {
    readByQuery() { return folderRead() }
    createOne() { return 'folder-new' }
  }
  class FilesService {
    uploadOne(...args: any[]) { return (uploadOne as any)(...args) }
  }
  registerUploadRoute({ post: (_p: string, fn: any) => { handler = fn } }, {
    services: { ItemsService, FilesService },
    getSchema: async () => ({}),
  })
  return { handler, uploadOne }
}

async function call(handler: any, req: any) {
  const res = makeRes()
  await handler(req, res)
  await Promise.race([res.done, new Promise(r => setTimeout(r, 200))])
  return res
}

describe('POST /forms/upload', () => {
  const saved = { ...process.env }

  beforeEach(() => {
    resetUploadFolderCache()
    rateLimitStore.clear()
    process.env.FORMS_UPLOAD_ENABLED = 'true'
    delete process.env.REDIS
    delete process.env.REDIS_URL
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    process.env = { ...saved }
    vi.restoreAllMocks()
  })

  it('выключено: 404', async () => {
    delete process.env.FORMS_UPLOAD_ENABLED
    const { handler } = setup()
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }]))
    expect(res.statusCode).toBe(404)
  })

  it('успех: 200 и контракт ответа', async () => {
    const { handler, uploadOne } = setup()
    const res = await call(handler, makeReq([{ name: 'file', filename: 'Чертёж.PDF', data: PDF }]))
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      success: true,
      file: { id: 'file-123', name: 'Чертёж.pdf', size: PDF.length, mimeType: 'application/pdf' },
    })
    const data = (uploadOne.mock.calls[0] as any)[1]
    expect(data).toMatchObject({ filename_download: 'Чертёж.pdf', type: 'application/pdf', storage: 'local', folder: 'folder-1', title: 'Чертёж.pdf' })
  })

  it('Content-Type выставляется по расширению, не по заявленному', async () => {
    const { handler, uploadOne } = setup()
    await call(handler, makeReq([{ name: 'file', filename: 'x.png', data: PNG }]))
    expect((uploadOne.mock.calls[0] as any)[1].type).toBe('image/png')
  })

  it('storage берётся из STORAGE_LOCATIONS', async () => {
    process.env.STORAGE_LOCATIONS = 's3, local'
    const { handler, uploadOne } = setup()
    await call(handler, makeReq([{ name: 'file', filename: 'x.png', data: PNG }]))
    expect((uploadOne.mock.calls[0] as any)[1].storage).toBe('s3')
  })

  it('слишком большой файл: 413, не сохраняется', async () => {
    process.env.FORMS_UPLOAD_MAX_BYTES = '100'
    const { handler, uploadOne } = setup()
    const big = Buffer.concat([PDF, Buffer.alloc(500, 65)])
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: big }]))
    expect(res.statusCode).toBe(413)
    expect(res.body.success).toBe(false)
    expect(uploadOne).not.toHaveBeenCalled()
  })

  it('Content-Length сильно больше лимита: 413 сразу', async () => {
    process.env.FORMS_UPLOAD_MAX_BYTES = '100'
    const { handler, uploadOne } = setup()
    const req = makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }], '1.1.1.1', { 'content-length': String(10 * 1024 * 1024) })
    const res = await call(handler, req)
    expect(res.statusCode).toBe(413)
    expect(uploadOne).not.toHaveBeenCalled()
  })

  it('неразрешённое расширение: 415', async () => {
    const { handler } = setup()
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.exe', data: Buffer.from('MZ....') }]))
    expect(res.statusCode).toBe(415)
  })

  it('содержимое не соответствует расширению: 415', async () => {
    const { handler, uploadOne } = setup()
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: JPEG }]))
    expect(res.statusCode).toBe(415)
    expect(uploadOne).not.toHaveBeenCalled()
  })

  it('нет файла: 400', async () => {
    const { handler } = setup()
    const res = await call(handler, makeReq([{ name: 'x', data: 'y' }]))
    expect(res.statusCode).toBe(400)
  })

  it('два файла: 400', async () => {
    const { handler, uploadOne } = setup()
    const res = await call(handler, makeReq([
      { name: 'file', filename: 'a.pdf', data: PDF },
      { name: 'file', filename: 'b.pdf', data: PDF },
    ]))
    expect(res.statusCode).toBe(400)
    expect(uploadOne).not.toHaveBeenCalled()
  })

  it('не multipart: 400', async () => {
    const { handler } = setup()
    const req: any = Readable.from([Buffer.from('{}')])
    req.headers = { 'content-type': 'application/json', 'x-real-ip': '2.2.2.2' }
    req.socket = {}
    const res = await call(handler, req)
    expect(res.statusCode).toBe(400)
  })

  it('лимит частоты по IP: 429', async () => {
    process.env.FORMS_UPLOAD_RATE_MAX = '2'
    const { handler } = setup()
    for (let i = 0; i < 2; i++) {
      const ok = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }], '9.9.9.9'))
      expect(ok.statusCode).toBe(200)
    }
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }], '9.9.9.9'))
    expect(res.statusCode).toBe(429)
    const other = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }], '8.8.8.8'))
    expect(other.statusCode).toBe(200)
  })

  it('сбой FilesService: 500', async () => {
    const { handler, uploadOne } = setup()
    uploadOne.mockRejectedValueOnce(new Error('s3 down'))
    const res = await call(handler, makeReq([{ name: 'file', filename: 'a.pdf', data: PDF }]))
    expect(res.statusCode).toBe(500)
    expect(res.body.success).toBe(false)
  })
})
