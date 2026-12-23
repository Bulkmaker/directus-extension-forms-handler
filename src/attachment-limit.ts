/**
 * Лимиты вложений: число файлов в заявке и суммарный размер вложений письма.
 */

export interface SkippedAttachment {
  id?: string
  name: string
  /** Ссылка на файл в админке Directus (нужен вход). Пусто, если CMS_DOMAIN не задан. */
  href: string | null
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** FORMS_MAX_ATTACHMENTS: сколько вложений принимает /forms/submit (по умолчанию 30). */
export function getMaxAttachments(env: Record<string, string | undefined> = process.env): number {
  return positiveInt(env.FORMS_MAX_ATTACHMENTS, 30)
}

/** EMAIL_ATTACHMENTS_MAX_BYTES: суммарный размер файлов в письме. 0 или пусто = без лимита. */
export function getEmailAttachmentsMaxBytes(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.EMAIL_ATTACHMENTS_MAX_BYTES)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Делит вложения по порядку: пока сумма размеров не больше лимита, файл вкладывается.
 * Первый файл, который не помещается, и все после него уходят в skipped.
 * maxBytes <= 0 означает отсутствие лимита.
 */
export function splitByBytes<T extends { size: number }>(
  items: T[],
  maxBytes: number,
): { kept: T[], skipped: T[] } {
  if (!(maxBytes > 0)) return { kept: items, skipped: [] }
  const kept: T[] = []
  const skipped: T[] = []
  let total = 0
  let overflow = false
  for (const item of items) {
    if (!overflow && total + item.size <= maxBytes) {
      total += item.size
      kept.push(item)
    }
    else {
      overflow = true
      skipped.push(item)
    }
  }
  return { kept, skipped }
}

export function adminFileUrl(cmsUrl: string, id?: string): string | null {
  if (!cmsUrl || !id) return null
  return `${cmsUrl}/admin/files/${encodeURIComponent(id)}`
}
