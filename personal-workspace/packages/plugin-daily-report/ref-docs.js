/**
 * 批注参考文档解析与多格式读取。
 *
 * 通过批注独立的 `refPaths` 引用单个文档或文件夹：
 *   - 单文件：读取常见文本/代码/Markdown/CSV/JSON、Word（.docx/.doc/.rtf/.odt）、PDF（.pdf）、
 *     PPT（.pptx）、Excel（.xlsx）、XMind（.xmind）、OpenDocument（.ods/.odp）、iWork 及 HTML；
 *   - 文件夹：递归扫描（最多 3 层），跳过隐藏目录、构建依赖与二进制杂项，按修改时间倒序取最新文档。
 */
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_FILE_BYTES = 25 * 1024 * 1024
export const MAX_DIR_DEPTH = 3
export const MAX_FILES_PER_DIR = 12
export const MAX_TOTAL_DOCS = 20
export const TOTAL_REF_BUDGET = 24000
export const SINGLE_REF_MAX = 10000

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage',
  '__pycache__', 'venv', '.venv', 'vendor', '.git', '.svn', '.hg', '.review',
])

const SKIP_BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg', '.heic', '.tif', '.tiff', '.psd',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.mp3', '.wav', '.m4a', '.flac', '.ogg', '.aac',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.dmg', '.pkg', '.iso',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.pyo', '.class', '.o', '.a',
  '.db', '.sqlite', '.sqlite3', '.woff', '.woff2', '.ttf', '.otf', '.eot',
])

const TEXTUTIL_EXTS = new Set(['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.webarchive', '.wordml'])
const PACKAGE_DOC_EXTS = new Set(['.rtfd', '.pages', '.key', '.numbers'])

const PDF_JXA_SCRIPT = [
  'function run(argv) {',
  '  ObjC.import("PDFKit");',
  '  ObjC.import("Foundation");',
  '  var url = $.NSURL.fileURLWithPath(argv[0]);',
  '  var doc = $.PDFDocument.alloc.initWithURL(url);',
  '  if (!doc || doc.isNil()) throw new Error("pdf-open-failed");',
  '  if (doc.isLocked) throw new Error("pdf-locked");',
  '  var count = Math.min(doc.pageCount, 150);',
  '  var out = [];',
  '  for (var i = 0; i < count; i++) {',
  '    var page = doc.pageAtIndex(i);',
  '    var text = page ? ObjC.unwrap(page.string) : "";',
  '    if (text && text.trim()) out.push(text.trim());',
  '  }',
  '  return out.join("\\n\\n");',
  '}',
].join('\n')

function expandPath(raw) {
  const cleaned = String(raw || '').trim()
  if (!cleaned) return ''
  if (cleaned === '~') return homedir()
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) return resolve(homedir(), cleaned.slice(2))
  return resolve(cleaned)
}

function unescapeShellPath(text) {
  return String(text || '').replace(/\\([ \t'"()[\]&;#])/g, '$1')
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function normalizeExtractedText(text) {
  return String(text || '')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function decodeTextBuffer(buffer) {
  if (!buffer || buffer.length === 0) return ''
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(buffer.subarray(2))
  }
  if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(buffer.subarray(2))
  }
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192))
  let suspicious = 0
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]
    if (b === 0) {
      const error = new Error('binary-file')
      error.code = 'BINARY_FILE'
      throw error
    }
    if (b < 9 || (b > 13 && b < 32)) suspicious++
  }
  if (sample.length > 0 && suspicious / sample.length > 0.15) {
    const error = new Error('binary-file')
    error.code = 'BINARY_FILE'
    throw error
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buffer)
    } catch {
      return buffer.toString('utf8')
    }
  }
}

function stripHtml(html) {
  return decodeXmlEntities(
    String(html || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)>/gi, '\n')
      .replace(/<\/(?:td|th)>/gi, '\t')
      .replace(/<[^>]+>/g, ''),
  )
}

async function execText(cmd, args, timeout = 15000) {
  const { stdout } = await execFileAsync(cmd, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout,
    encoding: 'utf8',
  })
  return stdout
}

async function unzipList(filePath) {
  const stdout = await execText('unzip', ['-Z1', filePath])
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

async function unzipEntryText(filePath, entry) {
  return execText('unzip', ['-p', filePath, entry])
}

async function extractPdfText(filePath) {
  if (process.platform === 'darwin') {
    try {
      const text = await execText('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PDF_JXA_SCRIPT, filePath], 20000)
      return normalizeExtractedText(text)
    } catch (error) {
      const msg = String(error?.stderr || error?.message || '')
      if (/pdf-locked/i.test(msg)) {
        const err = new Error('PDF 已加密，无法读取文字')
        err.code = 'UNSUPPORTED_FORMAT'
        throw err
      }
      // 尝试回退到 pdftotext
    }
  }
  try {
    const text = await execText('pdftotext', [filePath, '-'], 20000)
    return normalizeExtractedText(text)
  } catch {
    const err = new Error('无法解析 PDF 文件')
    err.code = 'UNSUPPORTED_FORMAT'
    throw err
  }
}

function extractWordXmlText(xml) {
  const prepared = String(xml || '')
    .replace(/<w:tab\b[^>]*\/>/gi, '\t')
    .replace(/<w:br\b[^>]*\/>/gi, '\n')
    .replace(/<\/w:tc>/gi, '\t')
    .replace(/<\/w:tr>/gi, '\n')
    .replace(/<\/w:p>/gi, '\n')
  const parts = []
  for (const match of prepared.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|([\t\n])/gi)) {
    parts.push(match[2] ? match[2] : decodeXmlEntities(match[1]))
  }
  return normalizeExtractedText(parts.join(''))
}

async function extractDocxFallback(filePath) {
  const entries = await unzipList(filePath)
  const targets = [
    ...entries.filter((name) => /^word\/header\d*\.xml$/i.test(name)).sort(),
    ...entries.filter((name) => /^word\/document\.xml$/i.test(name)),
    ...entries.filter((name) => /^word\/footer\d*\.xml$/i.test(name)).sort(),
  ]
  const blocks = []
  for (const entry of targets) {
    const text = extractWordXmlText(await unzipEntryText(filePath, entry))
    if (text) blocks.push(text)
  }
  return normalizeExtractedText(blocks.join('\n\n'))
}

async function extractOdfText(filePath) {
  const xml = await unzipEntryText(filePath, 'content.xml')
  const prepared = xml
    .replace(/<text:tab\b[^>]*\/>/gi, '\t')
    .replace(/<text:line-break\b[^>]*\/>/gi, '\n')
    .replace(/<\/table:table-cell>/gi, '\t')
    .replace(/<\/table:table-row>/gi, '\n')
    .replace(/<\/text:(?:p|h)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return normalizeExtractedText(decodeXmlEntities(prepared))
}

async function extractPptxText(filePath) {
  const entries = await unzipList(filePath)
  const slides = entries
    .map((name) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name)
      return m ? { index: Number(m[1]), name } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index)
  const notesMap = new Map()
  for (const name of entries) {
    const m = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i.exec(name)
    if (m) notesMap.set(Number(m[1]), name)
  }
  const extractSlideXml = (xml) => {
    const paragraphs = []
    for (const p of String(xml || '').matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi)) {
      const runs = [...p[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi)].map((r) => decodeXmlEntities(r[1])).join('').trim()
      if (runs) paragraphs.push(runs)
    }
    return paragraphs.join('\n')
  }
  const out = []
  for (const slide of slides) {
    const slideText = extractSlideXml(await unzipEntryText(filePath, slide.name))
    const noteEntry = notesMap.get(slide.index)
    const noteText = noteEntry ? extractSlideXml(await unzipEntryText(filePath, noteEntry)) : ''
    if (!slideText && !noteText) continue
    const block = [`【第 ${slide.index} 页】`]
    if (slideText) block.push(slideText)
    if (noteText) block.push(`备注：${noteText}`)
    out.push(block.join('\n'))
  }
  return normalizeExtractedText(out.join('\n\n'))
}

async function extractXlsxText(filePath) {
  const entries = await unzipList(filePath)
  const sharedStrings = []
  if (entries.includes('xl/sharedStrings.xml')) {
    const ssXml = await unzipEntryText(filePath, 'xl/sharedStrings.xml')
    for (const si of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
      const text = [...si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1])).join('')
      sharedStrings.push(text)
    }
  }
  const sheetNames = []
  if (entries.includes('xl/workbook.xml')) {
    const wbXml = await unzipEntryText(filePath, 'xl/workbook.xml')
    for (const m of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"[^>]*\/?>/gi)) {
      sheetNames.push(decodeXmlEntities(m[1]))
    }
  }
  const sheets = entries
    .map((name) => {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name)
      return m ? { index: Number(m[1]), name } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index)
  const out = []
  let totalChars = 0
  for (let i = 0; i < sheets.length; i++) {
    if (totalChars > 60000) break
    const sheet = sheets[i]
    const xml = await unzipEntryText(filePath, sheet.name)
    const rows = []
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = []
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1]
        const body = cellMatch[2]
        const typeMatch = /\bt="([^"]+)"/.exec(attrs)
        const cellType = typeMatch ? typeMatch[1] : ''
        let value = ''
        if (cellType === 's') {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body)
          const idx = v ? Number(v[1]) : -1
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : ''
        } else if (cellType === 'inlineStr') {
          value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1])).join('')
        } else {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body)
          if (v) value = cellType === 'b' ? (v[1] === '1' ? 'TRUE' : 'FALSE') : decodeXmlEntities(v[1])
        }
        cells.push(value.replace(/\s+/g, ' ').trim())
      }
      if (cells.some(Boolean)) {
        const line = cells.join('\t')
        rows.push(line)
        totalChars += line.length + 1
        if (totalChars > 60000) break
      }
    }
    if (rows.length) {
      const label = sheetNames[i] || `Sheet${sheet.index}`
      out.push(`【工作表：${label}】\n${rows.join('\n')}`)
    }
  }
  return normalizeExtractedText(out.join('\n\n'))
}

async function extractXmindText(filePath) {
  const entries = await unzipList(filePath)
  if (entries.includes('content.json')) {
    const raw = await unzipEntryText(filePath, 'content.json')
    const sheets = JSON.parse(raw)
    const out = []
    const walk = (topic, depth) => {
      if (!topic || typeof topic !== 'object') return
      const title = String(topic.title || '').replace(/\s+/g, ' ').trim()
      if (title) out.push('  '.repeat(Math.min(depth, 6)) + (depth === 0 ? '# ' : '- ') + title)
      const note = topic.notes?.plain?.content
      if (note && String(note).trim()) out.push('  '.repeat(Math.min(depth + 1, 6)) + String(note).trim())
      const attached = topic.children?.attached
      if (Array.isArray(attached)) for (const child of attached) walk(child, depth + 1)
    }
    for (const sheet of Array.isArray(sheets) ? sheets : [sheets]) {
      if (sheet?.title) out.push(`【画布：${sheet.title}】`)
      walk(sheet?.rootTopic || sheet, 0)
    }
    return normalizeExtractedText(out.join('\n'))
  }
  if (entries.includes('content.xml')) {
    const xml = await unzipEntryText(filePath, 'content.xml')
    const titles = [...xml.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)]
      .map((m) => decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    return normalizeExtractedText(titles.map((t) => '- ' + t).join('\n'))
  }
  const err = new Error('无法识别 XMind 内容结构')
  err.code = 'UNSUPPORTED_FORMAT'
  throw err
}

async function extractIworkText(filePath, isDir) {
  // 现代 Pages/Keynote/Numbers 通常内置 QuickLook/Preview.pdf 或可由 Spotlight 提取正文。
  if (isDir) {
    for (const candidate of [join(filePath, 'QuickLook', 'Preview.pdf'), join(filePath, 'preview.pdf')]) {
      const info = await stat(candidate).catch(() => null)
      if (info && info.isFile()) return extractPdfText(candidate)
    }
  } else {
    const entries = await unzipList(filePath).catch(() => [])
    const preview = entries.find((entry) => /^QuickLook\/Preview\.pdf$/i.test(entry) || /^preview\.pdf$/i.test(entry))
    if (preview) {
      const dir = await mkdtemp(join(tmpdir(), 'dsh-ref-iwork-'))
      try {
        const { stdout } = await execFileAsync('unzip', ['-p', filePath, preview], { maxBuffer: 20 * 1024 * 1024, encoding: 'buffer', timeout: 15000 })
        const pdfFile = join(dir, 'preview.pdf')
        await writeFile(pdfFile, stdout)
        return await extractPdfText(pdfFile)
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
  if (process.platform === 'darwin') {
    const spotlight = await execText('/usr/bin/mdls', ['-raw', '-name', 'kMDItemTextContent', filePath]).catch(() => '')
    const cleaned = spotlight.trim()
    if (cleaned && cleaned !== '(null)') return normalizeExtractedText(cleaned)
  }
  const err = new Error('暂无法提取该 iWork 文档的文字内容')
  err.code = 'UNSUPPORTED_FORMAT'
  throw err
}

/** 读取任意常见文档或文本文件内容；返回清洗后的纯文本。 */
export async function readDocumentText(filePath) {
  const info = await stat(filePath)
  const ext = extname(filePath).toLowerCase()
  if (info.isDirectory()) {
    if (ext === '.rtfd' && process.platform === 'darwin') {
      return normalizeExtractedText(await execText('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath]))
    }
    if (ext === '.pages' || ext === '.key' || ext === '.numbers') {
      return extractIworkText(filePath, true)
    }
    const err = new Error('目标为文件夹')
    err.code = 'IS_DIRECTORY'
    throw err
  }
  if (info.size > MAX_FILE_BYTES) {
    const err = new Error('文件过大（超过 25 MB）')
    err.code = 'TOO_LARGE'
    throw err
  }
  if (ext === '.pdf') {
    const text = await extractPdfText(filePath)
    if (!text) {
      const err = new Error('PDF 中未提取到文字（可能是扫描件或纯图片）')
      err.code = 'EMPTY_DOCUMENT'
      throw err
    }
    return text
  }
  if (TEXTUTIL_EXTS.has(ext)) {
    if (process.platform === 'darwin') {
      try {
        return normalizeExtractedText(await execText('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath]))
      } catch (error) {
        if (ext === '.docx') return extractDocxFallback(filePath)
        if (ext === '.odt') return extractOdfText(filePath)
        throw error
      }
    }
    if (ext === '.docx') return extractDocxFallback(filePath)
    if (ext === '.odt') return extractOdfText(filePath)
  }
  if (ext === '.pptx') return extractPptxText(filePath)
  if (ext === '.xlsx') return extractXlsxText(filePath)
  if (ext === '.xmind') return extractXmindText(filePath)
  if (ext === '.ods' || ext === '.odp') return extractOdfText(filePath)
  if (ext === '.pages' || ext === '.key' || ext === '.numbers') return extractIworkText(filePath, false)
  if (ext === '.html' || ext === '.htm') {
    const buf = await readFile(filePath)
    return normalizeExtractedText(stripHtml(decodeTextBuffer(buf)))
  }
  if (SKIP_BINARY_EXTS.has(ext)) {
    const err = new Error('暂不支持读取该二进制格式文件')
    err.code = 'BINARY_FILE'
    throw err
  }
  const buffer = await readFile(filePath)
  return normalizeExtractedText(decodeTextBuffer(buffer))
}

async function listDirectoryDocs(rootDir, currentDir = rootDir, depth = 0, out = []) {
  if (depth > MAX_DIR_DEPTH) return out
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(currentDir, entry.name)
    const link = await lstat(full).catch(() => null)
    if (!link || link.isSymbolicLink()) continue
    const ext = extname(entry.name).toLowerCase()
    if (link.isDirectory()) {
      if (PACKAGE_DOC_EXTS.has(ext)) {
        out.push({ path: full, rel: relative(rootDir, full), mtimeMs: link.mtimeMs })
        continue
      }
      if (SKIP_DIRS.has(entry.name)) continue
      await listDirectoryDocs(rootDir, full, depth + 1, out)
      continue
    }
    if (!link.isFile() || link.size === 0 || link.size > MAX_FILE_BYTES) continue
    if (SKIP_BINARY_EXTS.has(ext)) continue
    out.push({ path: full, rel: relative(rootDir, full), mtimeMs: link.mtimeMs })
  }
  return out
}

function clipDocumentContent(text, budget) {
  if (text.length <= budget) return { content: text, truncated: false }
  const notice = '\n［该文档超出长度预算，已截断后续内容］'
  const limit = Math.max(200, budget - notice.length)
  let cut = text.slice(0, limit)
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > limit * 0.6) cut = cut.slice(0, lastBreak)
  return { content: cut.trimEnd() + notice, truncated: true }
}

function stripWrappingQuotes(text) {
  const s = String(text || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('“') && s.endsWith('”'))) {
    return s.slice(1, -1).trim()
  }
  return s
}

/** 规范化用户在独立路径输入框粘贴的单个路径（兼容引号、转义空格与 ~/）。 */
export function normalizeReferencePath(raw) {
  let value = stripWrappingQuotes(raw)
  value = unescapeShellPath(value).trim()
  if (!value) return ''
  return expandPath(value)
}

async function resolveReferenceTargets(refPaths) {
  const targets = []
  const seen = new Set()
  for (const raw of Array.isArray(refPaths) ? refPaths : []) {
    const expanded = normalizeReferencePath(raw)
    if (!expanded || seen.has(expanded)) continue
    seen.add(expanded)
    const info = await stat(expanded).catch(() => null)
    targets.push({ raw: String(raw || '').trim(), path: expanded, stat: info })
  }
  return targets
}

/**
 * 轻量检查参考路径列表状态（仅读元数据与目录文件数，不提取大文档正文）。
 */
export async function inspectAnnotationReferences(refPaths = []) {
  const targets = await resolveReferenceTargets(refPaths)
  if (!targets.length) return []
  const results = []
  for (const target of targets) {
    const name = basename(target.path) || target.path
    if (!target.stat) {
      results.push({ raw: target.raw, path: target.path, name, kind: 'missing', readable: false, reason: '路径不存在' })
      continue
    }
    const ext = extname(target.path).toLowerCase()
    const treatAsPackage = target.stat.isDirectory() && PACKAGE_DOC_EXTS.has(ext)
    if (target.stat.isDirectory() && !treatAsPackage) {
      const candidates = await listDirectoryDocs(target.path)
      if (!candidates.length) {
        results.push({ raw: target.raw, path: target.path, name, kind: 'dir', count: 0, readable: false, reason: '目录内无可读文档' })
      } else {
        const sorted = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES_PER_DIR)
        results.push({
          raw: target.raw,
          path: target.path,
          name,
          kind: 'dir',
          count: sorted.length,
          total: candidates.length,
          readable: true,
          files: sorted.map((file) => ({ path: file.path, name: file.rel || basename(file.path) })),
        })
      }
      continue
    }
    if (!treatAsPackage && target.stat.size > MAX_FILE_BYTES) {
      results.push({ raw: target.raw, path: target.path, name, kind: 'file', readable: false, reason: '文件超过 25 MB' })
      continue
    }
    if (!treatAsPackage && SKIP_BINARY_EXTS.has(ext)) {
      results.push({ raw: target.raw, path: target.path, name, kind: 'file', readable: false, reason: '不支持的二进制格式' })
      continue
    }
    results.push({ raw: target.raw, path: target.path, name, kind: 'file', readable: true })
  }
  return results
}

/**
 * 解析并读取本轮所有待处理批注引用的文档与目录。
 * 任何显式引用的路径不存在、不可读或目录内无可读文档时直接返回失败，避免模型盲改。
 */
export async function loadAnnotationReferences(items) {
  const commentDocIds = new Map()
  const docsByPath = new Map()
  const orderedDocs = []
  const registerDoc = (filePath, label, content) => {
    const existing = docsByPath.get(filePath)
    if (existing) return existing.id
    if (orderedDocs.length >= MAX_TOTAL_DOCS) return null
    const id = 'D' + (orderedDocs.length + 1)
    const entry = { id, path: filePath, name: label, rawContent: content }
    docsByPath.set(filePath, entry)
    orderedDocs.push(entry)
    return id
  }

  for (const item of Array.isArray(items) ? items : []) {
    const targets = await resolveReferenceTargets(item && item.refPaths)
    if (!targets.length) continue
    const ids = []
    for (const target of targets) {
      if (!target.stat) {
        return { ok: false, error: 'ref-doc-not-found', message: `找不到参考文档或目录：${target.path}` }
      }
      const ext = extname(target.path).toLowerCase()
      const treatAsPackage = target.stat.isDirectory() && PACKAGE_DOC_EXTS.has(ext)
      if (target.stat.isDirectory() && !treatAsPackage) {
        const candidates = (await listDirectoryDocs(target.path)).sort((a, b) => b.mtimeMs - a.mtimeMs)
        let loadedFromDir = 0
        const folderBase = basename(target.path)
        for (const candidate of candidates) {
          if (loadedFromDir >= MAX_FILES_PER_DIR) break
          if (!docsByPath.has(candidate.path) && orderedDocs.length >= MAX_TOTAL_DOCS) break
          try {
            const existing = docsByPath.get(candidate.path)
            if (existing) {
              if (!ids.includes(existing.id)) ids.push(existing.id)
              loadedFromDir++
              continue
            }
            const text = await readDocumentText(candidate.path)
            if (!text) continue
            const id = registerDoc(candidate.path, join(folderBase, candidate.rel), text)
            if (id && !ids.includes(id)) ids.push(id)
            loadedFromDir++
          } catch {
            // 目录扫描时跳过单个损坏或二进制文件，确保其余可读文档正常载入。
          }
        }
        if (loadedFromDir === 0) {
          return { ok: false, error: 'ref-doc-empty', message: `参考目录内没有可读取的文档：${target.path}` }
        }
      } else {
        const existing = docsByPath.get(target.path)
        if (existing) {
          if (!ids.includes(existing.id)) ids.push(existing.id)
          continue
        }
        try {
          const text = await readDocumentText(target.path)
          if (!text) {
            return { ok: false, error: 'ref-doc-empty', message: `参考文档内容为空：${target.path}` }
          }
          const id = registerDoc(target.path, basename(target.path), text)
          if (id && !ids.includes(id)) ids.push(id)
        } catch (error) {
          const reason = error?.code === 'BINARY_FILE'
            ? '暂不支持读取该二进制格式文件'
            : error?.message || '读取失败'
          return { ok: false, error: 'ref-doc-unreadable', message: `参考文档读取失败（${reason}）：${target.path}` }
        }
      }
    }
    if (ids.length && item && item.id) commentDocIds.set(item.id, ids)
  }

  if (!orderedDocs.length) {
    return { ok: true, docs: [], commentDocIds }
  }

  const perDocCap = Math.min(SINGLE_REF_MAX, Math.max(1200, Math.floor(TOTAL_REF_BUDGET / orderedDocs.length)))
  let remaining = TOTAL_REF_BUDGET
  const docs = orderedDocs.map((doc, index) => {
    const leftCount = orderedDocs.length - index
    const budget = Math.min(SINGLE_REF_MAX, Math.max(perDocCap, Math.floor(remaining / leftCount)))
    const clipped = clipDocumentContent(doc.rawContent, Math.min(budget, remaining))
    remaining = Math.max(0, remaining - clipped.content.length)
    return {
      id: doc.id,
      name: doc.name,
      content: clipped.content,
      truncated: clipped.truncated,
    }
  })

  return { ok: true, docs, commentDocIds }
}
