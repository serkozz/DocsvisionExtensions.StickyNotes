import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

export interface StickyNotePosition {
  x: number
  y: number
  width: number
  height: number
}

export interface StickyNotesPosition {
  top?: number | string
  right?: number | string
  bottom?: number | string
  left?: number | string
}

export interface StickyTextContent {
  id: string
  kind: 'text'
  text: string
}

export interface StickyFileContent {
  id: string
  kind: 'image' | 'audio' | 'archive'
  blob: Blob
  mimeType: string
  name: string
}

export type StickyNoteContent = StickyTextContent | StickyFileContent

export interface StickyNote {
  id: string
  name: string
  position: StickyNotePosition
  content: StickyNoteContent[]
  color?: string
  collapsed?: boolean
}

interface StickyArchiveTextContent {
  kind: 'text'
  text: string
}

interface StickyArchiveFileContent {
  kind: 'image' | 'audio' | 'archive'
  file: string
  mimeType: string
  name: string
}

type StickyArchiveContent =
  | StickyArchiveTextContent
  | StickyArchiveFileContent

interface StickyArchiveNote {
  name: string
  position?: StickyNotePosition
  content: StickyArchiveContent[]
  color?: string
  collapsed?: boolean
}

interface StickyArchive {
  version: number
  exportedAt: string
  pageUrl: string
  notes: StickyArchiveNote[]
}

interface StickyArchivePage {
  url: string
  path?: string
  notes: StickyArchiveNote[]
}

interface StickySiteArchive {
  version: number
  kind: 'sticky-notes-site'
  exportedAt: string
  origin: string
  pages: StickyArchivePage[]
}

interface StickyPageRecord {
  url: string
  notes: StickyNote[]
}

const STICKY_DB_NAME = 'sticky-notes'
const STICKY_DB_VERSION = 1
const STICKY_STORE = 'pages'

const NOTE_MIN_WIDTH = 220
const NOTE_MIN_HEIGHT = 160
const NOTE_DEFAULT_WIDTH = 300
const NOTE_DEFAULT_HEIGHT = 240
const NOTE_VIEWPORT_PADDING = 8
const NOTE_SAVE_DELAY = 350
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024

const NOTE_TILTS = [-1.6, 1.1, -0.7, 1.5, -1.2, 0.8] as const
const NOTE_PAPERS = [
  '#fff7b0',
  '#ffe6a7',
  '#ffd9e2',
  '#d9f2ff',
  '#ddf7c8',
  '#e9ddff',
] as const

function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function hashText(value: string): number {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function toCssValue(value?: number | string): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'number' ? `${value}px` : value
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  weba: 'audio/webm',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  tgz: 'application/gzip',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',
}

function guessMimeType(name: string, kind: StickyFileContent['kind']): string {
  const dot = name.lastIndexOf('.')
  const extension = dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
  if (extension && MIME_BY_EXTENSION[extension]) {
    return MIME_BY_EXTENSION[extension]
  }
  if (kind === 'image') return 'image/*'
  if (kind === 'audio') return 'audio/mpeg'
  return 'application/octet-stream'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
}

function noteBytes(note: StickyNote): number {
  let total = 0
  for (const item of note.content) {
    total +=
      item.kind === 'text' ? strToU8(item.text).byteLength : item.blob.size
  }
  return total
}

function sanitizeFileName(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 60)
  return cleaned || 'note'
}

function triggerDownload(blob: Blob, fileName: string) {
  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
}

async function serializeArchiveNote(
  note: StickyNote,
  files: Record<string, Uint8Array>,
  filePrefix: string,
): Promise<StickyArchiveNote> {
  const content: StickyArchiveContent[] = []
  for (const item of note.content) {
    if (item.kind === 'text') {
      content.push({ kind: 'text', text: item.text })
      continue
    }
    const path = `${filePrefix}${item.id}-${sanitizeFileName(item.name)}`
    files[path] = new Uint8Array(await item.blob.arrayBuffer())
    content.push({
      kind: item.kind,
      file: path,
      mimeType: item.mimeType,
      name: item.name,
    })
  }
  return {
    name: note.name,
    position: note.position,
    content,
    color: note.color,
    collapsed: note.collapsed,
  }
}

async function exportNotesArchive(
  notes: StickyNote[],
  pageUrl: string,
  fileName: string,
): Promise<void> {
  const files: Record<string, Uint8Array> = {}
  const archiveNotes: StickyArchiveNote[] = []
  for (const note of notes) {
    archiveNotes.push(await serializeArchiveNote(note, files, 'files/'))
  }
  const archive: StickyArchive = {
    version: 1,
    exportedAt: new Date().toISOString(),
    pageUrl,
    notes: archiveNotes,
  }
  files['notes.json'] = strToU8(JSON.stringify(archive, null, 2))
  const zipped = zipSync(files)
  const blob = new Blob([new Uint8Array(zipped).buffer], {
    type: 'application/zip',
  })
  triggerDownload(blob, fileName)
}

function pagePathOf(url: string): string {
  if (typeof window === 'undefined') return url
  try {
    const parsed = new URL(url, window.location.origin)
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/'
  } catch {
    return url
  }
}

function resolveArchivePageUrl(page: StickyArchivePage): string | null {
  if (typeof page.path === 'string' && page.path) {
    if (typeof window === 'undefined') return page.path
    try {
      return new URL(page.path, window.location.origin).href
    } catch {
      // fall back to the stored absolute URL below
    }
  }
  if (typeof page.url === 'string' && page.url) return page.url
  return null
}

async function exportSiteArchive(
  pages: StickyPageRecord[],
  fileName: string,
): Promise<number> {
  const files: Record<string, Uint8Array> = {}
  const archivePages: StickyArchivePage[] = []
  let total = 0
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index]
    if (!page || typeof page.url !== 'string' || !page.url) continue
    const pageNotes = Array.isArray(page.notes) ? page.notes : []
    if (pageNotes.length === 0) continue
    const archiveNotes: StickyArchiveNote[] = []
    for (const note of pageNotes) {
      archiveNotes.push(
        await serializeArchiveNote(note, files, `files/p${index}-`),
      )
    }
    total += archiveNotes.length
    archivePages.push({
      url: page.url,
      path: pagePathOf(page.url),
      notes: archiveNotes,
    })
  }
  if (archivePages.length === 0) return 0
  const archive: StickySiteArchive = {
    version: 1,
    kind: 'sticky-notes-site',
    exportedAt: new Date().toISOString(),
    origin: typeof window === 'undefined' ? '' : window.location.origin,
    pages: archivePages,
  }
  files['notes.json'] = strToU8(JSON.stringify(archive, null, 2))
  const zipped = zipSync(files)
  const blob = new Blob([new Uint8Array(zipped).buffer], {
    type: 'application/zip',
  })
  triggerDownload(blob, fileName)
  return total
}

async function readAllPageNotes(): Promise<StickyPageRecord[]> {
  const db = await openStickyDb()
  try {
    return await new Promise<StickyPageRecord[]>((resolve, reject) => {
      const transaction = db.transaction(STICKY_STORE, 'readonly')
      const store = transaction.objectStore(STICKY_STORE)
      const request = store.getAll()
      let records: StickyPageRecord[] = []
      request.onsuccess = () => {
        const raw = request.result as StickyPageRecord[] | undefined
        records = Array.isArray(raw) ? raw : []
      }
      request.onerror = () =>
        reject(request.error ?? new Error('StickyNotesReadFailed'))
      transaction.oncomplete = () => resolve(records)
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('StickyNotesReadFailed'))
    })
  } finally {
    db.close()
  }
}

function parseArchiveNotes(
  archiveNotes: StickyArchiveNote[],
  entries: Record<string, Uint8Array>,
  allowLargeAttachments = false,
): StickyNote[] {
  const result: StickyNote[] = []
  archiveNotes.forEach((archiveNote, index) => {
    if (!archiveNote || typeof archiveNote !== 'object') return
    const archiveContent: StickyArchiveContent[] = Array.isArray(
      archiveNote.content,
    )
      ? archiveNote.content
      : []
    const content: StickyNoteContent[] = []
    for (const item of archiveContent) {
      if (!item || typeof item !== 'object') continue
      if (item.kind === 'text') {
        content.push({
          id: createId('text'),
          kind: 'text',
          text: typeof item.text === 'string' ? item.text : '',
        })
        continue
      }
      if (
        item.kind !== 'image' &&
        item.kind !== 'audio' &&
        item.kind !== 'archive'
      ) {
        continue
      }
      if (typeof item.file !== 'string') continue
      const bytes = entries[item.file]
      if (!bytes) continue
      if (!allowLargeAttachments && bytes.byteLength > MAX_ATTACHMENT_SIZE) {
        throw new Error('ArchiveAttachmentTooLarge')
      }
      const fileName =
        typeof item.name === 'string' && item.name
          ? item.name
          : item.file
      const mimeType =
        typeof item.mimeType === 'string' && item.mimeType
          ? item.mimeType
          : guessMimeType(fileName, item.kind)
      const blob = new Blob([new Uint8Array(bytes).buffer], {
        type: mimeType,
      })
      content.push({
        id: createId(item.kind),
        kind: item.kind,
        blob,
        mimeType,
        name: fileName,
      })
    }
    if (!content.some((item) => item.kind === 'text')) {
      content.unshift(createTextContent(''))
    }
    const source = archiveNote.position
    const width = clamp(
      source && typeof source.width === 'number'
        ? source.width
        : NOTE_DEFAULT_WIDTH,
      NOTE_MIN_WIDTH,
      Math.max(NOTE_MIN_WIDTH, window.innerWidth - NOTE_VIEWPORT_PADDING * 2),
    )
    const height = clamp(
      source && typeof source.height === 'number'
        ? source.height
        : NOTE_DEFAULT_HEIGHT,
      NOTE_MIN_HEIGHT,
      Math.max(NOTE_MIN_HEIGHT, window.innerHeight - NOTE_VIEWPORT_PADDING * 2),
    )
    const x = clamp(
      (source && typeof source.x === 'number' ? source.x : 80) + index * 16,
      NOTE_VIEWPORT_PADDING,
      Math.max(
        NOTE_VIEWPORT_PADDING,
        window.innerWidth - width - NOTE_VIEWPORT_PADDING,
      ),
    )
    const y = clamp(
      (source && typeof source.y === 'number' ? source.y : 80) + index * 16,
      NOTE_VIEWPORT_PADDING,
      Math.max(
        NOTE_VIEWPORT_PADDING,
        window.innerHeight - height - NOTE_VIEWPORT_PADDING,
      ),
    )
    const color =
      typeof archiveNote.color === 'string' &&
      /^#[0-9a-f]{6}$/i.test(archiveNote.color)
        ? archiveNote.color
        : undefined
    result.push({
      id: createId('note'),
      name:
        typeof archiveNote.name === 'string' && archiveNote.name.trim()
          ? archiveNote.name
          : 'Импортированная записка',
      position: { x, y, width, height },
      content,
      color,
      collapsed: Boolean(archiveNote.collapsed),
    })
  })
  return result
}

async function readArchiveJson(file: Blob): Promise<{
  entries: Record<string, Uint8Array>
  parsed: unknown
}> {
  const buffer = new Uint8Array(await file.arrayBuffer())
  const entries = unzipSync(buffer)
  const jsonBytes = entries['notes.json'] ?? entries['note.json']
  if (!jsonBytes) throw new Error('ArchiveHasNoNotes')
  let parsed: unknown
  try {
    parsed = JSON.parse(strFromU8(jsonBytes)) as unknown
  } catch {
    throw new Error('ArchiveHasInvalidJson')
  }
  return { entries, parsed }
}

async function importNotesArchive(file: Blob): Promise<StickyNote[]> {
  const { entries, parsed } = await readArchiveJson(file)
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed as { kind?: unknown }).kind === 'sticky-notes-site'
  ) {
    throw new Error('ArchiveIsSiteWide')
  }
  let archiveNotes: StickyArchiveNote[] = []
  if (Array.isArray(parsed)) {
    archiveNotes = parsed as StickyArchiveNote[]
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as StickyArchive).notes)
  ) {
    archiveNotes = (parsed as StickyArchive).notes
  } else {
    archiveNotes = [parsed as StickyArchiveNote]
  }
  return parseArchiveNotes(archiveNotes, entries)
}

interface StickyImportedPage {
  url: string
  notes: StickyNote[]
}

async function importSiteArchive(
  file: Blob,
): Promise<StickyImportedPage[] | null> {
  const { entries, parsed } = await readArchiveJson(file)
  if (!parsed || typeof parsed !== 'object') return null
  const archive = parsed as Partial<StickySiteArchive>
  if (archive.kind !== 'sticky-notes-site' && !Array.isArray(archive.pages)) {
    return null
  }
  const pages = Array.isArray(archive.pages) ? archive.pages : []
  const result: StickyImportedPage[] = []
  for (const page of pages) {
    if (!page || typeof page !== 'object') continue
    const url = resolveArchivePageUrl(page)
    if (!url) continue
    const pageNotes = Array.isArray(page.notes) ? page.notes : []
    const notes = parseArchiveNotes(pageNotes, entries, true)
    if (notes.length === 0) continue
    result.push({ url, notes })
  }
  return result
}

function currentPageUrl(): string {
  if (typeof window === 'undefined') return ''
  return window.location.href
}

function createTextContent(text = ''): StickyTextContent {
  return { id: createId('text'), kind: 'text', text }
}

function createNote(index: number): StickyNote {
  const cascade = index % 6
  const width = NOTE_DEFAULT_WIDTH
  const height = NOTE_DEFAULT_HEIGHT
  const maxX =
    typeof window === 'undefined'
      ? 0
      : window.innerWidth - width - NOTE_VIEWPORT_PADDING
  const maxY =
    typeof window === 'undefined'
      ? 0
      : window.innerHeight - height - NOTE_VIEWPORT_PADDING
  const x = clamp(
    80 + cascade * 28,
    NOTE_VIEWPORT_PADDING,
    Math.max(NOTE_VIEWPORT_PADDING, maxX),
  )
  const y = clamp(
    80 + cascade * 28,
    NOTE_VIEWPORT_PADDING,
    Math.max(NOTE_VIEWPORT_PADDING, maxY),
  )
  return {
    id: createId('note'),
    name: `Записка ${index + 1}`,
    position: { x, y, width, height },
    content: [createTextContent('')],
  }
}

function openStickyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDBUnavailable'))
      return
    }
    const request = indexedDB.open(STICKY_DB_NAME, STICKY_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STICKY_STORE)) {
        db.createObjectStore(STICKY_STORE, { keyPath: 'url' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDBOpenFailed'))
  })
}

async function readPageNotes(url: string): Promise<StickyNote[]> {
  const db = await openStickyDb()
  try {
    return await new Promise<StickyNote[]>((resolve, reject) => {
      const transaction = db.transaction(STICKY_STORE, 'readonly')
      const store = transaction.objectStore(STICKY_STORE)
      const request = store.get(url)
      let notes: StickyNote[] = []
      request.onsuccess = () => {
        const record = request.result as StickyPageRecord | undefined
        notes = record?.notes ?? []
      }
      request.onerror = () =>
        reject(request.error ?? new Error('StickyNotesReadFailed'))
      transaction.oncomplete = () => resolve(notes)
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('StickyNotesReadFailed'))
    })
  } finally {
    db.close()
  }
}

async function writePageNotes(url: string, notes: StickyNote[]): Promise<void> {
  const db = await openStickyDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STICKY_STORE, 'readwrite')
      transaction.objectStore(STICKY_STORE).put({ url, notes })
      transaction.oncomplete = () => resolve()
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('StickyNotesWriteFailed'))
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('StickyNotesWriteAborted'))
    })
  } finally {
    db.close()
  }
}

async function deletePageNotes(url: string): Promise<void> {
  const db = await openStickyDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STICKY_STORE, 'readwrite')
      transaction.objectStore(STICKY_STORE).delete(url)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('StickyNotesDeleteFailed'))
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('StickyNotesDeleteAborted'))
    })
  } finally {
    db.close()
  }
}

const STICKY_CSS_BASE = `
.sticky-note,
.sticky-note *,
.sticky-note *::before,
.sticky-note *::after,
.sticky-notes-trigger,
.sticky-notes-trigger *,
.sticky-notes-trigger *::before,
.sticky-notes-trigger *::after,
.sticky-notes-help-overlay,
.sticky-notes-help-overlay *,
.sticky-notes-help-overlay *::before,
.sticky-notes-help-overlay *::after,
.sticky-notes-toast,
.sticky-notes-toast *,
.sticky-notes-warning,
.sticky-notes-warning * {
  box-sizing: border-box;
}

.sticky-icon {
  display: block;
  flex-shrink: 0;
}

.sticky-notes-file-input {
  display: none !important;
}

.sticky-notes-trigger-wrap {
  position: fixed !important;
  z-index: 2147482500 !important;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.sticky-notes-trigger-wrap .sticky-notes-trigger {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  padding: 0;
  border: 1px solid #404040;
  border-radius: 9999px;
  background: #171717;
  color: #60a5fa;
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
  cursor: pointer;
  line-height: 1;
  transition: color 0.15s, border-color 0.15s;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-notes-trigger-wrap .sticky-notes-trigger:hover {
  border-color: #3b82f6;
  color: #93c5fd;
}
.sticky-notes-trigger-wrap .sticky-notes-trigger:disabled {
  opacity: 0.6;
  cursor: default;
}
.sticky-notes-trigger-count {
  position: absolute;
  top: -6px;
  right: -6px;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 4px;
  border-radius: 9999px;
  background: #3b82f6;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
}
.sticky-notes-trigger-wrap .sticky-notes-clear {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 1px solid #404040;
  border-radius: 9999px;
  background: #171717;
  color: #fb7185;
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  visibility: hidden;
  transform: translateY(4px) scale(0.9);
  pointer-events: none;
  transition: opacity 0.15s, transform 0.15s, color 0.15s, border-color 0.15s, visibility 0.15s;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-notes-trigger-wrap:hover .sticky-notes-clear,
.sticky-notes-trigger-wrap:hover .sticky-notes-utility,
.sticky-notes-trigger-wrap:focus-within .sticky-notes-clear,
.sticky-notes-trigger-wrap:focus-within .sticky-notes-utility {
  opacity: 1;
  visibility: visible;
  transform: none;
  pointer-events: auto;
}
.sticky-notes-trigger-wrap .sticky-notes-utility {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 1px solid #404040;
  border-radius: 9999px;
  background: #171717;
  color: #93c5fd;
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  visibility: hidden;
  transform: translateY(4px) scale(0.9);
  pointer-events: none;
  transition: opacity 0.15s, transform 0.15s, color 0.15s, border-color 0.15s, visibility 0.15s;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-notes-trigger-wrap .sticky-notes-utility:hover {
  border-color: #3b82f6;
  color: #bfdbfe;
}
.sticky-notes-trigger-wrap .sticky-notes-clear:hover {
  border-color: #f43f5e;
  color: #fda4af;
}
.sticky-notes-trigger-wrap .sticky-notes-clear.sticky-is-confirming {
  border-color: #f43f5e;
  background: #be123c;
  color: #ffffff;
}
@media (hover: none) {
  .sticky-notes-trigger-wrap .sticky-notes-clear,
  .sticky-notes-trigger-wrap .sticky-notes-utility {
    opacity: 1;
    visibility: visible;
    transform: none;
    pointer-events: auto;
  }
}
.sticky-notes-warning {
  position: fixed !important;
  left: 12px;
  bottom: 56px;
  z-index: 2147482400 !important;
  max-width: 340px;
  padding: 8px 12px;
  border: 1px solid #f0b4b4;
  border-radius: 8px;
  background: #fff2f2;
  color: #8a1f1f;
  font-family: ui-sans-serif, system-ui, 'Segoe UI', sans-serif;
  font-size: 12px;
  line-height: 1.4;
}
.sticky-notes-toast {
  position: fixed !important;
  left: 12px;
  bottom: 12px;
  z-index: 2147482600 !important;
  max-width: 360px;
  padding: 8px 12px;
  border: 1px solid #bfdbfe;
  border-radius: 8px;
  background: #eff6ff;
  color: #1e3a8a;
  font-family: ui-sans-serif, system-ui, 'Segoe UI', sans-serif;
  font-size: 12px;
  line-height: 1.4;
}
.sticky-notes-toast.sticky-is-error {
  border-color: #fecaca;
  background: #fef2f2;
  color: #991b1b;
}
.sticky-notes-help-overlay {
  position: fixed !important;
  inset: 0;
  z-index: 2147483000 !important;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.45);
}
.sticky-notes-help {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  overflow: auto;
  padding: 18px 20px;
  border-radius: 16px;
  background: #ffffff;
  color: #27272a;
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.4);
  font-family: ui-sans-serif, system-ui, 'Segoe UI', sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
.sticky-notes-help-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.sticky-notes-help-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: #18181b;
}
.sticky-notes-help-overlay .sticky-notes-help-close {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 9999px;
  background: transparent;
  color: #71717a;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-notes-help-overlay .sticky-notes-help-close:hover {
  background: #f4f4f5;
  color: #18181b;
}
.sticky-notes-help-section {
  margin: 0 0 6px;
}
.sticky-notes-help-list {
  margin: 0 0 14px;
  padding-left: 20px;
}
.sticky-notes-help-list > * + * {
  margin-top: 4px;
}
.sticky-notes-help-warning {
  margin: 14px 0 0;
  padding: 10px 12px;
  border: 1px solid #fecaca;
  border-radius: 8px;
  background: #fef2f2;
  color: #991b1b;
}
.sticky-notes-confirm {
  width: min(420px, calc(100vw - 32px));
}
.sticky-notes-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
.sticky-notes-confirm-cancel,
.sticky-notes-confirm-primary {
  padding: 8px 14px;
  border-radius: 8px;
  font: inherit;
  font-size: 13px;
  line-height: 1.2;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-notes-confirm-cancel {
  border: 1px solid #d4d4d8;
  background: #ffffff;
  color: #3f3f46;
}
.sticky-notes-confirm-cancel:hover {
  background: #f4f4f5;
}
.sticky-notes-confirm-primary {
  border: 1px solid #2563eb;
  background: #2563eb;
  color: #ffffff;
  font-weight: 600;
}
.sticky-notes-confirm-primary:hover {
  border-color: #1d4ed8;
  background: #1d4ed8;
}

.sticky-note {
  position: fixed !important;
  display: flex;
  flex-direction: column;
  min-width: 220px;
  min-height: 160px;
  padding: 10px 10px 8px;
  border: 1px solid rgba(120, 100, 20, 0.25);
  border-radius: 3px 14px 5px 12px;
  background-color: var(--sticky-paper, #fff7b0);
  background-image: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent 27px,
    rgba(120, 100, 20, 0.16) 27px,
    rgba(120, 100, 20, 0.16) 28px
  );
  box-shadow: 0 22px 40px -18px rgba(0, 0, 0, 0.45), 0 2px 4px rgba(0, 0, 0, 0.12);
  color: #2b2611;
  font-family: 'Segoe Print', 'Comic Sans MS', 'Bradley Hand', cursive;
  font-size: 14px;
  line-height: 28px;
  transform: rotate(var(--sticky-tilt, 0deg));
  transform-origin: top left;
}
.sticky-note.sticky-is-collapsed {
  min-width: 0;
  min-height: 0;
  padding: 4px 6px;
  transform: rotate(var(--sticky-tilt, 0deg)) scale(0.8);
  transform-origin: top left;
}
.sticky-note.sticky-is-collapsed .sticky-note-header {
  margin-bottom: 0;
}
.sticky-note.sticky-is-collapsed .sticky-note-body,
.sticky-note.sticky-is-collapsed .sticky-note-resize {
  display: none;
}
.sticky-note .sticky-note-header {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 4px;
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.sticky-note .sticky-note-header:active {
  cursor: grabbing;
}
.sticky-note .sticky-note-grip {
  flex-shrink: 0;
  color: rgba(90, 70, 10, 0.45);
  font-size: 14px;
  line-height: 1;
  pointer-events: none;
}
.sticky-note .sticky-note-name,
.sticky-note .sticky-note-name-text {
  flex: 1 1 auto;
  min-width: 0;
  padding: 2px 4px;
  border: none;
  border-bottom: 1px dashed rgba(90, 70, 10, 0.35);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 15px;
  font-weight: 700;
  line-height: 28px;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: grab;
}
.sticky-note .sticky-note-name {
  cursor: text;
}
.sticky-note .sticky-note-name:focus {
  border-bottom-color: #b58b00;
}
.sticky-note .sticky-note-action {
  flex: 0 0 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  min-width: 22px;
  max-width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #6b5a12;
  font: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-action:hover {
  background: rgba(120, 100, 20, 0.15);
}
.sticky-note .sticky-note-color-wrap {
  position: relative;
  flex: 0 0 22px;
  width: 22px;
  min-width: 22px;
  max-width: 22px;
  height: 22px;
  min-height: 22px;
  max-height: 22px;
  border: 1px solid rgba(90, 70, 10, 0.35);
  border-radius: 6px;
  background: transparent;
  overflow: hidden;
  cursor: pointer;
}
.sticky-note .sticky-note-color-swatch {
  position: absolute;
  inset: 0;
  display: block;
  border-radius: 5px;
  pointer-events: none;
}
.sticky-note .sticky-note-color {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  opacity: 0;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-color-wrap:focus-within {
  outline: 2px solid #b58b00;
  outline-offset: 1px;
}
.sticky-note .sticky-note-action.sticky-is-danger:hover {
  background: rgba(180, 40, 40, 0.15);
  color: #9c1c1c;
}
.sticky-note .sticky-note-menu-wrap {
  position: relative;
  flex-shrink: 0;
}
.sticky-note .sticky-note-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  min-width: 190px;
  padding: 4px;
  border: 1px solid #404040;
  border-radius: 8px;
  background: #171717;
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.6);
  font-family: ui-sans-serif, system-ui, 'Segoe UI', sans-serif;
  font-size: 13px;
  line-height: 1.3;
}
.sticky-note .sticky-note-menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #e5e5e5;
  font: inherit;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-menu-item:hover {
  background: #262626;
}
`

const STICKY_CSS_BODY = `
.sticky-note .sticky-note-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow: auto;
}
.sticky-note .sticky-note-text {
  flex: 1;
  min-height: 84px;
  padding: 0 4px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 28px;
  resize: none;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-text::placeholder {
  color: rgba(70, 55, 10, 0.45);
}
.sticky-note .sticky-note-attachment {
  position: relative;
  padding: 4px;
  border: 1px solid rgba(120, 100, 20, 0.25);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.35);
}
.sticky-note .sticky-note-attachment-image {
  display: block;
  max-width: 100%;
  max-height: 180px;
  margin: 0 auto;
  object-fit: contain;
}
.sticky-note .sticky-note-attachment-audio {
  display: block;
  width: 100%;
  max-width: 100%;
}
.sticky-note .sticky-note-attachment-file {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 22px 4px 2px;
  color: #4a3d0f;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  text-decoration: none;
}
.sticky-note .sticky-note-attachment-file:hover {
  text-decoration: underline;
}
.sticky-note .sticky-note-attachment-file-icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  font-size: 16px;
  line-height: 1;
}
.sticky-note .sticky-note-attachment-file-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sticky-note .sticky-note-attachment-file-size {
  flex-shrink: 0;
  color: rgba(70, 55, 10, 0.6);
  font-size: 11px;
}
.sticky-note .sticky-note-error {
  margin: 4px 0 0;
  color: #9c1c1c;
  font-size: 11px;
  line-height: 16px;
}
.sticky-note .sticky-note-attachment-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 9999px;
  background: rgba(0, 0, 0, 0.55);
  color: #ffffff;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
.sticky-note .sticky-note-attachment-remove:hover {
  background: rgba(0, 0, 0, 0.75);
}
.sticky-note .sticky-note-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
.sticky-note .sticky-note-tool {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 1px dashed rgba(90, 70, 10, 0.4);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.35);
  color: #4a3d0f;
  font: inherit;
  font-size: 12px;
  line-height: 22px;
  cursor: pointer;
}
.sticky-note .sticky-note-tool:hover {
  background: rgba(255, 255, 255, 0.7);
}
.sticky-note .sticky-note-resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
  touch-action: none;
}
.sticky-note .sticky-note-resize::after {
  content: '';
  position: absolute;
  right: 4px;
  bottom: 4px;
  width: 8px;
  height: 8px;
  border-right: 2px solid rgba(90, 70, 10, 0.45);
  border-bottom: 2px solid rgba(90, 70, 10, 0.45);
}
`

const STICKY_STYLES = STICKY_CSS_BASE + STICKY_CSS_BODY

function StickyIcon({
  children,
  size = 20,
}: {
  children: React.ReactNode
  size?: number
}) {
  return (
    <svg
      className="sticky-icon"
      style={{ display: 'block', width: size, height: size }}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

function IconNoteAdd({ size = 24 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9l6-6V5a2 2 0 0 0-2-2Z" />
      <path d="M14 21v-5a2 2 0 0 1 2-2h5" />
      <path d="M7 8h8M7 12h6" />
    </StickyIcon>
  )
}

function IconImportNote({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M3.5 5.5h6.7L13 8v10.5H3.5z" />
      <path d="M10.2 5.5V8H13" />
      <path d="M6 11.5h4M6 14h3.5" />
      <path d="M18 4v10.8" />
      <path d="M14.9 11.6 18 14.7l3.1-3.1" />
    </StickyIcon>
  )
}

function IconExportNote({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M3.5 5.5h6.7L13 8v10.5H3.5z" />
      <path d="M10.2 5.5V8H13" />
      <path d="M6 11.5h4M6 14h3.5" />
      <path d="M18 15V4.2" />
      <path d="M14.9 7.3 18 4.2l3.1 3.1" />
    </StickyIcon>
  )
}

function IconImportAll({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <rect x="3.5" y="4.5" width="9.5" height="4" rx="1.2" />
      <rect x="3.5" y="10" width="9.5" height="4" rx="1.2" />
      <rect x="3.5" y="15.5" width="9.5" height="4" rx="1.2" />
      <path d="M18 4v10.8" />
      <path d="M14.9 11.6 18 14.7l3.1-3.1" />
    </StickyIcon>
  )
}

function IconExportAll({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <rect x="3.5" y="4.5" width="9.5" height="4" rx="1.2" />
      <rect x="3.5" y="10" width="9.5" height="4" rx="1.2" />
      <rect x="3.5" y="15.5" width="9.5" height="4" rx="1.2" />
      <path d="M18 15V4.2" />
      <path d="M14.9 7.3 18 4.2l3.1 3.1" />
    </StickyIcon>
  )
}

function IconTrash({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M4.5 7h15" />
      <path d="M9.5 7V5.2a1.2 1.2 0 0 1 1.2-1.2h2.6a1.2 1.2 0 0 1 1.2 1.2V7" />
      <path d="M6.5 7l.8 12.1a1.6 1.6 0 0 0 1.6 1.6h6.2a1.6 1.6 0 0 0 1.6-1.6L17.5 7" />
      <path d="M10 10.5v6M14 10.5v6" />
    </StickyIcon>
  )
}

function IconCheck({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M4.5 12.5 9.5 17.5 19.5 6.5" />
    </StickyIcon>
  )
}

function IconClose({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M6 6l12 12M18 6 6 18" />
    </StickyIcon>
  )
}

function IconInfo({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 10.8V17" />
      <circle cx="12" cy="7.3" r="1" fill="currentColor" stroke="none" />
    </StickyIcon>
  )
}

function IconChevronDown({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M5.5 9 12 15.5 18.5 9" />
    </StickyIcon>
  )
}

function IconChevronRight({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M9 5.5 15.5 12 9 18.5" />
    </StickyIcon>
  )
}

function IconPencil({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M4.5 19.5l.9-4.2L16.6 4.1a1.9 1.9 0 0 1 2.7 0l.6.6a1.9 1.9 0 0 1 0 2.7L8.7 18.6z" />
      <path d="M14.8 5.9l3.3 3.3" />
    </StickyIcon>
  )
}

function IconMore({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </StickyIcon>
  )
}

function IconGrip({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <g fill="currentColor" stroke="none">
        <circle cx="9" cy="7" r="1.1" />
        <circle cx="15" cy="7" r="1.1" />
        <circle cx="9" cy="12" r="1.1" />
        <circle cx="15" cy="12" r="1.1" />
        <circle cx="9" cy="17" r="1.1" />
        <circle cx="15" cy="17" r="1.1" />
      </g>
    </StickyIcon>
  )
}

function IconImage({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M4.5 17 9.5 12l4 3.5 3-2.5 3.5 3.5" />
    </StickyIcon>
  )
}

function IconAudio({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M4.5 14.5v-2a7.5 7.5 0 0 1 15 0v2" />
      <path d="M4.5 13.5h2a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1z" />
      <path d="M19.5 13.5h-2a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1z" />
    </StickyIcon>
  )
}

function IconArchive({ size = 20 }: { size?: number }) {
  return (
    <StickyIcon size={size}>
      <path d="M3.5 7.5h17v12h-17z" />
      <path d="M5.5 7.5 7 4.5h10l1.5 3" />
      <path d="M9.5 12h5" />
    </StickyIcon>
  )
}

function StickyAttachment({
  item,
  onRemove,
}: {
  item: StickyFileContent
  onRemove: () => void
}) {
  const imageRef = useRef<HTMLImageElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const linkRef = useRef<HTMLAnchorElement>(null)

  useEffect(() => {
    const target =
      item.kind === 'archive'
        ? linkRef.current
        : item.kind === 'image'
          ? imageRef.current
          : audioRef.current
    if (!target) return
    const storedType =
      item.mimeType && item.mimeType !== 'image/*' && item.mimeType !== 'audio/*'
        ? item.mimeType
        : guessMimeType(item.name, item.kind)
    const blob = item.blob.type
      ? item.blob
      : new Blob([item.blob], { type: storedType })
    const objectUrl = URL.createObjectURL(blob)
    if (item.kind === 'archive') {
      ;(target as HTMLAnchorElement).href = objectUrl
    } else {
      ;(target as HTMLImageElement | HTMLAudioElement).src = objectUrl
    }
    return () => {
      URL.revokeObjectURL(objectUrl)
      if (item.kind === 'archive') {
        ;(target as HTMLAnchorElement).removeAttribute('href')
      } else {
        ;(target as HTMLImageElement | HTMLAudioElement).removeAttribute('src')
      }
    }
  }, [item.blob, item.kind, item.name, item.mimeType])

  return (
    <div className="sticky-note-attachment">
      {item.kind === 'archive' ? (
        <a
          ref={linkRef}
          className="sticky-note-attachment-file"
          download={item.name}
          title={`Скачать ${item.name}`}
        >
          <span className="sticky-note-attachment-file-icon">
            <IconArchive size={16} />
          </span>
          <span className="sticky-note-attachment-file-name">
            {item.name}
          </span>
          <span className="sticky-note-attachment-file-size">
            {formatBytes(item.blob.size)}
          </span>
        </a>
      ) : item.kind === 'image' ? (
        <img
          ref={imageRef}
          className="sticky-note-attachment-image"
          alt={item.name}
        />
      ) : (
        <audio
          ref={audioRef}
          className="sticky-note-attachment-audio"
          controls
          preload="metadata"
          aria-label={item.name}
        />
      )}
      <button
        type="button"
        className="sticky-note-attachment-remove"
        onClick={onRemove}
        aria-label={`Удалить вложение ${item.name}`}
        title="Удалить вложение"
      >
        <IconClose size={11} />
      </button>
    </div>
  )
}

const StickyNoteCard = React.memo(function StickyNoteCard({
  note,
  zIndex,
  tilt,
  paper,
  onChange,
  onDelete,
  onFocus,
  onExport,
}: {
  note: StickyNote
  zIndex: number
  tilt: number
  paper: string
  onChange: (id: string, patch: Partial<StickyNote>) => void
  onDelete: (id: string) => void
  onFocus: (id: string) => void
  onExport: (note: StickyNote) => void
}) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const confirmTimer = useRef<number | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const noteRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    width: number
    nextX: number
    nextY: number
  } | null>(null)
  const resizeRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    width: number
    height: number
    nextWidth: number
    nextHeight: number
  } | null>(null)

  useEffect(() => {
    return () => {
      if (confirmTimer.current !== null) {
        window.clearTimeout(confirmTimer.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutsideClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)
    return () => document.removeEventListener('mousedown', handleOutsideClick)
  }, [menuOpen])

  const textContent = note.content.find(
    (item): item is StickyTextContent => item.kind === 'text',
  )
  const files = note.content.filter(
    (item): item is StickyFileContent => item.kind !== 'text',
  )
  const collapsed = note.collapsed === true

  function updatePosition(x: number, y: number) {
    onChange(note.id, {
      position: { ...note.position, x, y },
    })
  }

  function updateSize(width: number, height: number) {
    onChange(note.id, {
      position: { ...note.position, width, height },
    })
  }

  function handleTextChange(value: string) {
    const hasText = note.content.some((item) => item.kind === 'text')
    const content: StickyNoteContent[] = hasText
      ? note.content.map((item) =>
          item.kind === 'text' ? { ...item, text: value } : item,
        )
      : [...note.content, createTextContent(value)]
    onChange(note.id, { content })
  }

  function handleFile(
    event: React.ChangeEvent<HTMLInputElement>,
    kind: StickyFileContent['kind'],
  ) {
    const file = event.target.files ? event.target.files[0] : null
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_ATTACHMENT_SIZE) {
      setAttachmentError(
        `Файл «${file.name}» больше 10 МБ и не был добавлен.`,
      )
      return
    }
    const mimeType = file.type || guessMimeType(file.name, kind)
    const blob = file.type ? file : new Blob([file], { type: mimeType })
    const item: StickyFileContent = {
      id: createId(kind),
      kind,
      blob,
      mimeType,
      name: file.name || kind,
    }
    setAttachmentError(null)
    onChange(note.id, { content: [...note.content, item] })
  }

  function removeContent(contentId: string) {
    onChange(note.id, {
      content: note.content.filter((item) => item.id !== contentId),
    })
  }

  function requestDelete() {
    if (confirmDelete) {
      if (confirmTimer.current !== null) {
        window.clearTimeout(confirmTimer.current)
        confirmTimer.current = null
      }
      onDelete(note.id)
      return
    }
    setConfirmDelete(true)
    if (confirmTimer.current !== null) {
      window.clearTimeout(confirmTimer.current)
    }
    confirmTimer.current = window.setTimeout(() => {
      setConfirmDelete(false)
      confirmTimer.current = null
    }, 3000)
  }

  function handleDragStart(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    const target = event.target as Element
    if (target.closest('input, button, textarea, audio, img')) return
    event.preventDefault()
    const displayWidth = collapsed
      ? Math.min(note.position.width, 280)
      : note.position.width
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: note.position.x,
      originY: note.position.y,
      width: displayWidth,
      nextX: note.position.x,
      nextY: note.position.y,
    }
  }

  function handleDragMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    const maxX = Math.max(0, window.innerWidth - drag.width)
    const maxY = Math.max(0, window.innerHeight - 40)
    const nextX = clamp(
      drag.originX + (event.clientX - drag.startX),
      0,
      maxX,
    )
    const nextY = clamp(
      drag.originY + (event.clientY - drag.startY),
      0,
      maxY,
    )
    drag.nextX = nextX
    drag.nextY = nextY
    const element = noteRef.current
    if (element) {
      element.style.left = `${nextX}px`
      element.style.top = `${nextY}px`
    }
  }

  function handleDragEnd(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    if (drag.nextX !== drag.originX || drag.nextY !== drag.originY) {
      updatePosition(drag.nextX, drag.nextY)
    }
  }

  function handleResizeStart(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    onFocus(note.id)
    event.currentTarget.setPointerCapture(event.pointerId)
    resizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      width: note.position.width,
      height: note.position.height,
      nextWidth: note.position.width,
      nextHeight: note.position.height,
    }
  }

  function handleResizeMove(event: React.PointerEvent<HTMLDivElement>) {
    const resize = resizeRef.current
    if (!resize || event.pointerId !== resize.pointerId) return
    const maxWidth = Math.max(
      NOTE_MIN_WIDTH,
      window.innerWidth - note.position.x - NOTE_VIEWPORT_PADDING,
    )
    const maxHeight = Math.max(
      NOTE_MIN_HEIGHT,
      window.innerHeight - note.position.y - NOTE_VIEWPORT_PADDING,
    )
    const nextWidth = clamp(
      resize.width + (event.clientX - resize.startX),
      NOTE_MIN_WIDTH,
      maxWidth,
    )
    const nextHeight = clamp(
      resize.height + (event.clientY - resize.startY),
      NOTE_MIN_HEIGHT,
      maxHeight,
    )
    resize.nextWidth = nextWidth
    resize.nextHeight = nextHeight
    const element = noteRef.current
    if (element) {
      element.style.width = `${nextWidth}px`
      element.style.height = `${nextHeight}px`
    }
  }

  function handleResizeEnd(event: React.PointerEvent<HTMLDivElement>) {
    const resize = resizeRef.current
    if (!resize) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    resizeRef.current = null
    if (
      resize.nextWidth !== resize.width ||
      resize.nextHeight !== resize.height
    ) {
      updateSize(resize.nextWidth, resize.nextHeight)
    }
  }

  const cardStyle = {
    left: note.position.x,
    top: note.position.y,
    width: collapsed
      ? Math.min(note.position.width, 280)
      : note.position.width,
    height: collapsed ? 'auto' : note.position.height,
    zIndex,
    '--sticky-tilt': `${tilt}deg`,
    '--sticky-paper': note.color ?? paper,
  } as CSSProperties

  return (
    <div
      ref={noteRef}
      className={`sticky-note${collapsed ? ' sticky-is-collapsed' : ''}`}
      style={cardStyle}
      onPointerDown={() => onFocus(note.id)}
    >
      <div
        className="sticky-note-header"
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
      >
        <span className="sticky-note-grip" aria-hidden="true">
          <IconGrip size={14} />
        </span>
        {editingName ? (
          <input
            className="sticky-note-name"
            value={note.name}
            autoFocus
            onChange={(event) =>
              onChange(note.id, { name: event.target.value })
            }
            onBlur={() => setEditingName(false)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === 'Escape') {
                setEditingName(false)
              }
            }}
            aria-label="Имя записки"
          />
        ) : (
          <span className="sticky-note-name-text" title={note.name}>
            {note.name}
          </span>
        )}
        <button
          type="button"
          className="sticky-note-action"
          onClick={() => onChange(note.id, { collapsed: !collapsed })}
          title={collapsed ? 'Развернуть записку' : 'Свернуть записку'}
          aria-label={collapsed ? 'Развернуть записку' : 'Свернуть записку'}
        >
          {collapsed ? (
            <IconChevronRight size={15} />
          ) : (
            <IconChevronDown size={15} />
          )}
        </button>
        <span className="sticky-note-color-wrap">
          <span
            className="sticky-note-color-swatch"
            style={{ backgroundColor: note.color ?? paper }}
            aria-hidden="true"
          />
          <input
            type="color"
            className="sticky-note-color"
            value={note.color ?? paper}
            onChange={(event) =>
              onChange(note.id, { color: event.target.value })
            }
            title="Цвет записки"
            aria-label="Цвет записки"
          />
        </span>
        {!editingName && (
          <button
            type="button"
            className="sticky-note-action"
            onClick={() => setEditingName(true)}
            title="Переименовать"
            aria-label="Переименовать записку"
          >
            <IconPencil size={15} />
          </button>
        )}
        <div className="sticky-note-menu-wrap" ref={menuRef}>
          <button
            type="button"
            className="sticky-note-action"
            onClick={() => setMenuOpen((value) => !value)}
            title="Ещё"
            aria-label="Дополнительные действия"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <IconMore size={15} />
          </button>
          {menuOpen && (
            <div
              className="sticky-note-menu"
              role="menu"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="sticky-note-menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  onExport(note)
                }}
              >
                <IconExportNote size={15} />
                Экспорт заметки
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className="sticky-note-action sticky-is-danger"
          onClick={requestDelete}
          title={confirmDelete ? 'Подтвердить удаление' : 'Удалить записку'}
          aria-label={
            confirmDelete ? 'Подтвердить удаление' : 'Удалить записку'
          }
        >
          {confirmDelete ? (
            <IconCheck size={15} />
          ) : (
            <IconClose size={15} />
          )}
        </button>
      </div>
      <div className="sticky-note-body">
        <textarea
          className="sticky-note-text"
          value={textContent ? textContent.text : ''}
          onChange={(event) => handleTextChange(event.target.value)}
          placeholder="Содержимое заметки"
          spellCheck
        />
        {files.map((item) => (
          <StickyAttachment
            key={item.id}
            item={item}
            onRemove={() => removeContent(item.id)}
          />
        ))}
        <div className="sticky-note-tools">
          <label
            className="sticky-note-tool"
            title="Максимальный размер вложения — 10 МБ"
          >
            <IconImage size={14} />
            Изображение
            <input
              className="sticky-notes-file-input"
              type="file"
              accept="image/*"
              onChange={(event) => handleFile(event, 'image')}
            />
          </label>
          <label
            className="sticky-note-tool"
            title="Максимальный размер вложения — 10 МБ"
          >
            <IconAudio size={14} />
            Аудио
            <input
              className="sticky-notes-file-input"
              type="file"
              accept="audio/*"
              onChange={(event) => handleFile(event, 'audio')}
            />
          </label>
          <label
            className="sticky-note-tool"
            title="Максимальный размер вложения — 10 МБ"
          >
            <IconArchive size={14} />
            Архив
            <input
              className="sticky-notes-file-input"
              type="file"
              accept=".zip,.rar,.7z,.tar,.gz,.tgz,.bz2,.xz"
              onChange={(event) => handleFile(event, 'archive')}
            />
          </label>
        </div>
        {attachmentError && (
          <p className="sticky-note-error" role="alert">
            {attachmentError}
          </p>
        )}
      </div>
      <div
        className="sticky-note-resize"
        onPointerDown={handleResizeStart}
        onPointerMove={handleResizeMove}
        onPointerUp={handleResizeEnd}
        onPointerCancel={handleResizeEnd}
        aria-hidden="true"
      />
    </div>
  )
})

export default function StickyNotes({
  position = { bottom: 24, right: 100 },
}: {
  position?: StickyNotesPosition
}) {
  const [pageUrl, setPageUrl] = useState<string>(() => currentPageUrl())
  const [notes, setNotes] = useState<StickyNote[]>([])
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [storageError, setStorageError] = useState<string | null>(null)
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  const clearAllTimer = useRef<number | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const [exportConfirm, setExportConfirm] = useState<{
    pages: StickyPageRecord[]
    noteCount: number
    totalSize: number
  } | null>(null)
  const [ioMessage, setIoMessage] = useState<{
    kind: 'info' | 'error'
    text: string
  } | null>(null)
  const ioTimer = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (clearAllTimer.current !== null) {
        window.clearTimeout(clearAllTimer.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!ioMessage) return
    if (ioTimer.current !== null) {
      window.clearTimeout(ioTimer.current)
    }
    ioTimer.current = window.setTimeout(() => {
      setIoMessage(null)
      ioTimer.current = null
    }, 5000)
    return () => {
      if (ioTimer.current !== null) {
        window.clearTimeout(ioTimer.current)
        ioTimer.current = null
      }
    }
  }, [ioMessage])

  useEffect(() => {
    const notify = () => setPageUrl(currentPageUrl())
    window.addEventListener('popstate', notify)
    window.addEventListener('hashchange', notify)
    return () => {
      window.removeEventListener('popstate', notify)
      window.removeEventListener('hashchange', notify)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    readPageNotes(pageUrl)
      .then((saved) => {
        if (cancelled) return
        setNotes(saved)
        setLoadedUrl(pageUrl)
        setLoadFailed(false)
        setStorageError(null)
      })
      .catch(() => {
        if (cancelled) return
        setNotes([])
        setLoadedUrl(pageUrl)
        setLoadFailed(true)
        setStorageError(
          'IndexedDB недоступен — записки сохраняются только до перезагрузки.',
        )
      })
    return () => {
      cancelled = true
    }
  }, [pageUrl])

  useEffect(() => {
    if (loadedUrl !== pageUrl || loadFailed) return
    const timer = window.setTimeout(() => {
      const task =
        notes.length === 0
          ? deletePageNotes(pageUrl)
          : writePageNotes(pageUrl, notes)
      task.catch(() => {
        setStorageError('Не удалось сохранить записки в IndexedDB.')
      })
    }, NOTE_SAVE_DELAY)
    return () => window.clearTimeout(timer)
  }, [notes, loadedUrl, pageUrl, loadFailed])

  useEffect(() => {
    const handleResize = () => {
      setNotes((prev) =>
        prev.map((note) => ({
          ...note,
          position: {
            ...note.position,
            x: clamp(
              note.position.x,
              0,
              Math.max(0, window.innerWidth - note.position.width),
            ),
            y: clamp(note.position.y, 0, Math.max(0, window.innerHeight - 40)),
            width: Math.min(
              note.position.width,
              Math.max(
                NOTE_MIN_WIDTH,
                window.innerWidth - NOTE_VIEWPORT_PADDING * 2,
              ),
            ),
            height: Math.min(
              note.position.height,
              Math.max(
                NOTE_MIN_HEIGHT,
                window.innerHeight - NOTE_VIEWPORT_PADDING * 2,
              ),
            ),
          },
        })),
      )
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  const addNote = useCallback(() => {
    setNotes((prev) => [...prev, createNote(prev.length)])
  }, [])

  const updateNote = useCallback((id: string, patch: Partial<StickyNote>) => {
    setNotes((prev) =>
      prev.map((note) => (note.id === id ? { ...note, ...patch } : note)),
    )
  }, [])

  const deleteNote = useCallback((id: string) => {
    setNotes((prev) => prev.filter((note) => note.id !== id))
  }, [])

  const bringToFront = useCallback((id: string) => {
    setNotes((prev) => {
      const index = prev.findIndex((note) => note.id === id)
      if (index === -1 || index === prev.length - 1) return prev
      const next = prev.slice()
      const [note] = next.splice(index, 1)
      next.push(note)
      return next
    })
  }, [])

  const requestClearAll = useCallback(() => {
    if (confirmClearAll) {
      if (clearAllTimer.current !== null) {
        window.clearTimeout(clearAllTimer.current)
        clearAllTimer.current = null
      }
      setConfirmClearAll(false)
      setNotes([])
      deletePageNotes(pageUrl).catch(() => {
        setStorageError('Не удалось очистить записки в IndexedDB.')
      })
      return
    }
    setConfirmClearAll(true)
    if (clearAllTimer.current !== null) {
      window.clearTimeout(clearAllTimer.current)
    }
    clearAllTimer.current = window.setTimeout(() => {
      setConfirmClearAll(false)
      clearAllTimer.current = null
    }, 3000)
  }, [confirmClearAll, pageUrl])

  const exportNote = useCallback(
    (note: StickyNote) => {
      const fileName = `sticky-note-${sanitizeFileName(note.name)}.zip`
      exportNotesArchive([note], pageUrl, fileName)
        .then(() => {
          setIoMessage({ kind: 'info', text: 'Архив с заметкой сохранён.' })
        })
        .catch(() => {
          setIoMessage({
            kind: 'error',
            text: 'Не удалось экспортировать заметку.',
          })
        })
    },
    [pageUrl],
  )

  const handleImport = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files ? event.target.files[0] : null
      event.target.value = ''
      if (!file) return
      importNotesArchive(file)
        .then((imported) => {
          if (imported.length === 0) {
            setIoMessage({ kind: 'error', text: 'В архиве не найдено заметок.' })
            return
          }
          setNotes((prev) => [...prev, ...imported])
          setIoMessage({
            kind: 'info',
            text: `Импортировано заметок: ${imported.length}`,
          })
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : ''
          setIoMessage({
            kind: 'error',
            text:
              message === 'ArchiveIsSiteWide'
                ? 'Это архив всех заметок сайта. Используйте кнопку со стопкой карточек и стрелкой вниз для импорта всего сайта.'
                : 'Не удалось прочитать архив. Проверьте notes.json и размер вложений до 10 МБ.',
          })
        })
    },
    [],
  )

  const loaded = loadedUrl === pageUrl
  const visibleNotes = loaded ? notes : []

  const requestExportSite = useCallback(() => {
    readAllPageNotes()
      .then((records) => {
        const pages = records.slice()
        const currentIndex = pages.findIndex((page) => page.url === pageUrl)
        if (loaded) {
          if (currentIndex === -1) {
            if (notes.length > 0) pages.push({ url: pageUrl, notes })
          } else {
            pages[currentIndex] = { url: pageUrl, notes }
          }
        }
        let noteCount = 0
        let totalSize = 0
        for (const page of pages) {
          const pageNotes = Array.isArray(page.notes) ? page.notes : []
          noteCount += pageNotes.length
          for (const note of pageNotes) totalSize += noteBytes(note)
        }
        if (noteCount === 0) {
          setIoMessage({
            kind: 'error',
            text: 'На сайте нет заметок для экспорта.',
          })
          return
        }
        setExportConfirm({ pages, noteCount, totalSize })
      })
      .catch(() => {
        setIoMessage({
          kind: 'error',
          text: 'Не удалось прочитать заметки сайта перед экспортом.',
        })
      })
  }, [pageUrl, notes, loaded])

  const confirmExportSite = useCallback(() => {
    if (!exportConfirm) return
    const pending = exportConfirm
    setExportConfirm(null)
    const stamp = new Date().toISOString().slice(0, 10)
    exportSiteArchive(pending.pages, `sticky-notes-site-${stamp}.zip`)
      .then((total) => {
        if (total === 0) {
          setIoMessage({
            kind: 'error',
            text: 'На сайте нет заметок для экспорта.',
          })
          return
        }
        setIoMessage({
          kind: 'info',
          text: `Экспортировано заметок: ${total}. Архив содержит пути всех страниц.`,
        })
      })
      .catch(() => {
        setIoMessage({
          kind: 'error',
          text: 'Не удалось экспортировать заметки сайта.',
        })
      })
  }, [exportConfirm])

  const handleImportSite = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files ? event.target.files[0] : null
      event.target.value = ''
      if (!file) return
      if (loadFailed) {
        setIoMessage({
          kind: 'error',
          text: 'IndexedDB недоступен — импорт заметок сайта невозможен.',
        })
        return
      }
      importSiteArchive(file)
        .then(async (pages) => {
          if (pages === null) {
            setIoMessage({
              kind: 'error',
              text: 'Это не архив заметок сайта. Для одной записки используйте кнопку с одной карточкой и стрелкой вниз.',
            })
            return
          }
          if (pages.length === 0) {
            setIoMessage({
              kind: 'error',
              text: 'В архиве не найдено заметок сайта.',
            })
            return
          }
          let imported = 0
          let mergedCurrent: StickyNote[] | null = null
          for (const page of pages) {
            const isCurrent = page.url === pageUrl && loaded
            const existing = isCurrent ? notes : await readPageNotes(page.url)
            const merged = [...existing, ...page.notes]
            await writePageNotes(page.url, merged)
            if (isCurrent) mergedCurrent = merged
            imported += page.notes.length
          }
          if (mergedCurrent) {
            setNotes(mergedCurrent)
          }
          setIoMessage({
            kind: 'info',
            text: `Импортировано заметок: ${imported} (страниц: ${pages.length}).`,
          })
        })
        .catch(() => {
          setIoMessage({
            kind: 'error',
            text: 'Не удалось импортировать заметки сайта. Проверьте, что это корректный zip-архив.',
          })
        })
    },
    [pageUrl, notes, loaded, loadFailed],
  )

  const triggerStyle: CSSProperties = {
    top: toCssValue(position.top),
    right: toCssValue(position.right),
    bottom: toCssValue(position.bottom),
    left: toCssValue(position.left),
  }

  return (
    <>
      <style>{STICKY_STYLES}</style>
      {visibleNotes.map((note, index) => {
        const hash = hashText(note.id)
        return (
          <StickyNoteCard
            key={note.id}
            note={note}
            zIndex={2147482000 + index}
            tilt={NOTE_TILTS[hash % NOTE_TILTS.length]}
            paper={NOTE_PAPERS[hash % NOTE_PAPERS.length]}
            onChange={updateNote}
            onDelete={deleteNote}
            onFocus={bringToFront}
            onExport={exportNote}
          />
        )
      })}
      <div className="sticky-notes-trigger-wrap" style={triggerStyle}>
        <label
          className="sticky-notes-utility"
          title="Импортировать заметки всех страниц сайта из zip-архива"
          aria-label="Импортировать заметки всех страниц сайта"
        >
          <IconImportAll size={20} />
          <input
            className="sticky-notes-file-input"
            type="file"
            accept=".zip,application/zip"
            onChange={handleImportSite}
          />
        </label>
        <button
          type="button"
          className="sticky-notes-utility"
          onClick={requestExportSite}
          title="Экспортировать заметки всех страниц сайта в zip-архив"
          aria-label="Экспортировать заметки всех страниц сайта"
        >
          <IconExportAll size={20} />
        </button>
        <label
          className="sticky-notes-utility"
          title="Импортировать заметки текущей страницы из zip-архива"
          aria-label="Импортировать заметки текущей страницы"
        >
          <IconImportNote size={20} />
          <input
            className="sticky-notes-file-input"
            type="file"
            accept=".zip,application/zip"
            onChange={handleImport}
          />
        </label>
        {visibleNotes.length > 0 && (
          <button
            type="button"
            className={`sticky-notes-clear${
              confirmClearAll ? ' sticky-is-confirming' : ''
            }`}
            onClick={requestClearAll}
            title={
              confirmClearAll
                ? 'Подтвердить удаление всех записок'
                : 'Удалить все записки'
            }
            aria-label={
              confirmClearAll
                ? 'Подтвердить удаление всех записок'
                : 'Удалить все записки'
            }
          >
            {confirmClearAll ? (
              <IconCheck size={18} />
            ) : (
              <IconTrash size={18} />
            )}
          </button>
        )}
        <button
          type="button"
          className="sticky-notes-utility"
          onClick={() => setHelpOpen(true)}
          title="Как пользоваться заметками"
          aria-label="Как пользоваться заметками"
        >
          <IconInfo size={20} />
        </button>
        <button
          type="button"
          className="sticky-notes-trigger"
          onClick={addNote}
          disabled={!loaded}
          aria-label="Добавить записку"
          title={
            loaded
              ? `Добавить записку для ${pageUrl}`
              : 'Загрузка записок…'
          }
        >
          <IconNoteAdd />
          {visibleNotes.length > 0 && (
            <span className="sticky-notes-trigger-count">
              {visibleNotes.length}
            </span>
          )}
        </button>
      </div>
      {helpOpen && (
        <div
          className="sticky-notes-help-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Как пользоваться заметками"
          onClick={() => setHelpOpen(false)}
        >
          <div
            className="sticky-notes-help"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sticky-notes-help-header">
              <h3 className="sticky-notes-help-title">Заметки на булавке</h3>
              <button
                type="button"
                className="sticky-notes-help-close"
                onClick={() => setHelpOpen(false)}
                aria-label="Закрыть"
              >
                <IconClose size={16} />
              </button>
            </div>
            <div className="sticky-notes-help-body">
              <p className="sticky-notes-help-section">
                <strong>Как пользоваться</strong>
              </p>
              <ul className="sticky-notes-help-list">
                <li>Круглая кнопка с заметкой создаёт новую записку.</li>
                <li>Перетаскивайте записку за заголовок или булавку.</li>
                <li>Размер меняется за правый нижний угол.</li>
                <li>Кнопки-стрелки в заголовке сворачивают и разворачивают записку.</li>
                <li>
                  Цвет выбирается цветным квадратом, имя меняется кнопкой с
                  карандашом.
                </li>
                <li>
                  Внутрь можно добавлять текст, изображения, аудио и архивы до
                  10 МБ.
                </li>
                <li>
                  Экспорт одной записки — меню с тремя точками в её заголовке.
                  Импорт — кнопка с одной карточкой и стрелкой вниз рядом с
                  кнопкой создания.
                </li>
                <li>
                  Кнопка со стопкой карточек и стрелкой вверх показывает
                  количество и общий размер, затем сохраняет в архив заметки всех
                  страниц сайта вместе с их путями. Ограничение 10 МБ на вложение
                  для архива сайта не действует.
                </li>
                <li>
                  Кнопка со стопкой карточек и стрелкой вниз возвращает заметки
                  всех страниц из архива сайта.
                </li>
                <li>
                  Импорт не заменяет существующие записки, а добавляет архивные
                  к уже созданным на странице.
                </li>
                <li>
                  Записки автоматически сохраняются для текущего адреса
                  страницы.
                </li>
              </ul>
              <p className="sticky-notes-help-section">
                <strong>Ограничения</strong>
              </p>
              <ul className="sticky-notes-help-list">
                <li>
                  Записки хранятся только в этом браузере на этом компьютере.
                </li>
                <li>
                  В другом браузере или на другом устройстве их не будет — так
                  работает локальное хранилище браузера (IndexedDB).
                </li>
                <li>
                  При очистке кэша/данных сайта, в режиме инкогнито или если
                  закончится место на диске записки могут исчезнуть без
                  возможности восстановления.
                </li>
              </ul>
              <p className="sticky-notes-help-warning">
                Не храните здесь важные данные. Для сохранности делайте экспорт
                в архив.
              </p>
            </div>
          </div>
        </div>
      )}
      {exportConfirm && (
        <div
          className="sticky-notes-help-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Экспорт всех заметок сайта"
          onClick={() => setExportConfirm(null)}
        >
          <div
            className="sticky-notes-help sticky-notes-confirm"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sticky-notes-help-header">
              <h3 className="sticky-notes-help-title">
                Экспорт всех заметок сайта
              </h3>
              <button
                type="button"
                className="sticky-notes-help-close"
                onClick={() => setExportConfirm(null)}
                aria-label="Закрыть"
              >
                <IconClose size={16} />
              </button>
            </div>
            <div className="sticky-notes-help-body">
              <p className="sticky-notes-help-section">
                Будет сохранён zip-архив с заметками всех страниц сайта.
              </p>
              <ul className="sticky-notes-help-list">
                <li>
                  Заметок: <strong>{exportConfirm.noteCount}</strong>
                </li>
                <li>
                  Общий размер заметок:{' '}
                  <strong>{formatBytes(exportConfirm.totalSize)}</strong>
                </li>
                <li>
                  Страниц с заметками:{' '}
                  <strong>
                    {
                      exportConfirm.pages.filter(
                        (page) =>
                          Array.isArray(page.notes) && page.notes.length > 0,
                      ).length
                    }
                  </strong>
                </li>
              </ul>
              <p className="sticky-notes-help-section">
                Ограничение 10 МБ на вложение не действует: архив сайта
                сохраняется целиком.
              </p>
            </div>
            <div className="sticky-notes-confirm-actions">
              <button
                type="button"
                className="sticky-notes-confirm-cancel"
                onClick={() => setExportConfirm(null)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="sticky-notes-confirm-primary"
                onClick={confirmExportSite}
              >
                Экспортировать
              </button>
            </div>
          </div>
        </div>
      )}
      {ioMessage && (
        <div
          className={`sticky-notes-toast${
            ioMessage.kind === 'error' ? ' sticky-is-error' : ''
          }`}
          role="status"
        >
          {ioMessage.text}
        </div>
      )}
      {storageError && (
        <div className="sticky-notes-warning" role="status">
          {storageError}
        </div>
      )}
    </>
  )
}
