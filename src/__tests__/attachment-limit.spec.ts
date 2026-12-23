import { describe, expect, it } from 'vitest'
import { adminFileUrl, getEmailAttachmentsMaxBytes, getMaxAttachments, splitByBytes } from '../attachment-limit.js'
import { buildLeadEmail } from '../lead-email.js'

const item = (name: string, size: number) => ({ name, size })

describe('splitByBytes', () => {
  it('0 = без лимита', () => {
    const items = [item('a', 100), item('b', 200)]
    expect(splitByBytes(items, 0)).toEqual({ kept: items, skipped: [] })
  })

  it('вкладывает по порядку, пока сумма не больше лимита', () => {
    const { kept, skipped } = splitByBytes([item('a', 400), item('b', 400), item('c', 400)], 800)
    expect(kept.map(x => x.name)).toEqual(['a', 'b'])
    expect(skipped.map(x => x.name)).toEqual(['c'])
  })

  it('после первого не поместившегося остальные тоже уходят ссылкой', () => {
    const { kept, skipped } = splitByBytes([item('a', 500), item('big', 900), item('small', 10)], 1000)
    expect(kept.map(x => x.name)).toEqual(['a'])
    expect(skipped.map(x => x.name)).toEqual(['big', 'small'])
  })

  it('точное попадание в лимит помещается', () => {
    expect(splitByBytes([item('a', 500), item('b', 500)], 1000).skipped).toEqual([])
  })
})

describe('конфиг', () => {
  it('EMAIL_ATTACHMENTS_MAX_BYTES', () => {
    expect(getEmailAttachmentsMaxBytes({})).toBe(0)
    expect(getEmailAttachmentsMaxBytes({ EMAIL_ATTACHMENTS_MAX_BYTES: '5000' })).toBe(5000)
    expect(getEmailAttachmentsMaxBytes({ EMAIL_ATTACHMENTS_MAX_BYTES: 'x' })).toBe(0)
  })

  it('FORMS_MAX_ATTACHMENTS', () => {
    expect(getMaxAttachments({})).toBe(30)
    expect(getMaxAttachments({ FORMS_MAX_ATTACHMENTS: '5' })).toBe(5)
  })

  it('ссылка на файл в админке', () => {
    expect(adminFileUrl('https://cms.example.ru', 'abc')).toBe('https://cms.example.ru/admin/files/abc')
    expect(adminFileUrl('', 'abc')).toBeNull()
  })
})

describe('lead-v2: файлы, не вошедшие в письмо', () => {
  const data = { name: 'Иван', phone: '+79991112233' } as any
  const skipped = [
    { name: 'plan.pdf', href: 'https://cms.example.ru/admin/files/abc' },
    { name: 'без ссылки.dwg', href: null },
  ]

  it('владелец: список со ссылкой в html и тексте', () => {
    const mail = buildLeadEmail(data, { audience: 'owner', skippedAttachments: skipped })
    expect(mail.html).toContain('Файлы, не вошедшие в письмо')
    expect(mail.html).toContain('https://cms.example.ru/admin/files/abc')
    expect(mail.text).toContain('Файлы, не вошедшие в письмо:')
    expect(mail.text).toContain('- plan.pdf — https://cms.example.ru/admin/files/abc')
    expect(mail.text).toContain('- без ссылки.dwg')
  })

  it('без skipped блока нет', () => {
    const mail = buildLeadEmail(data, { audience: 'owner' })
    expect(mail.html).not.toContain('Файлы, не вошедшие в письмо')
  })
})
