import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  matchesGlossaryTagFilter,
  matchesInlineGlossaryTag,
  normalizeTerm,
  parseGlossarySearchQuery,
  parseGlossaryTagFilter,
} from '@core/glossary/index'
import type { GlossaryEntry } from '@contracts/types'

/**
 * SQLite + FTS5 术语检索索引适配器（PROJECT-SPEC.md 6.7.7、AC-16、AC-51）：
 * - 真相源始终为 glossary.jsonl，本索引为可全量重建的派生检索结构
 * - 通过 PRAGMA user_version 管理 FTS schema 版本升级，升级时补充列并重建 FTS 虚拟表与触发器
 * - FTS5 查询自动转义用户特殊符号，并在中文子串未命中 FTS 分词时平滑回退到 LIKE 精确子串匹配
 */

export const SQLITE_INDEX_VERSION = 3

const DROP_FTS_SQL = `
  DROP TRIGGER IF EXISTS entries_ai;
  DROP TRIGGER IF EXISTS entries_ad;
  DROP TRIGGER IF EXISTS entries_au;
  DROP TABLE IF EXISTS entries_fts;
`

const BASE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  term TEXT NOT NULL,
  normalized_term TEXT NOT NULL,
  domain TEXT,
  site TEXT,
  action TEXT NOT NULL,
  kind TEXT NOT NULL,
  core_meaning TEXT NOT NULL,
  evidence_quote TEXT NOT NULL,
  source_url TEXT,
  captured_at TEXT NOT NULL,
  confidence TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_term
  ON entries (normalized_term, domain);

CREATE INDEX IF NOT EXISTS idx_entries_updated
  ON entries (updated_at DESC);
`

const FTS_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts
  USING fts5(term, core_meaning, domain, site, content='entries', content_rowid='rowid');

CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, term, core_meaning, domain, site)
  VALUES (new.rowid, new.term, new.core_meaning, new.domain, new.site);
END;

CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, term, core_meaning, domain, site)
  VALUES ('delete', old.rowid, old.term, old.core_meaning, old.domain, old.site);
END;

CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, term, core_meaning, domain, site)
  VALUES ('delete', old.rowid, old.term, old.core_meaning, old.domain, old.site);
  INSERT INTO entries_fts(rowid, term, core_meaning, domain, site)
  VALUES (new.rowid, new.term, new.core_meaning, new.domain, new.site);
END;
`

/**
 * 将用户搜索词构造为安全的 FTS5 MATCH 表达式（对特殊标点双引号包裹并启用前缀匹配）。
 * 对包含 C++/C#/.NET 等容易被 unicode61 分词器拆碎为单字母前缀的符号词元返回 null，直接走精确 LIKE 回退。
 */
function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((tok) => tok.replace(/"/g, '').trim())
    .filter((tok) => tok.length > 0)
  if (tokens.length === 0) return null
  if (tokens.some((tok) => /[+#@./\\$%^&*=<>!?~]/.test(tok))) {
    return null
  }
  return tokens.map((tok) => `"${tok}"*`).join(' AND ')
}

export class SqliteGlossaryIndex {
  private readonly dbPath: string
  private db: Database.Database | null = null
  private available = false
  private indexVersion = 0
  private needsFtsRebuild = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
  }

  getPath(): string {
    return this.dbPath
  }

  isAvailable(): boolean {
    return this.available && this.db !== null
  }

  getIndexVersion(): number {
    return this.indexVersion
  }

  /**
   * 打开数据库并初始化表结构；返回 needsRebuild 表示版本落后需要从 JSONL 全量同步。
   */
  open(): { ok: boolean; needsRebuild: boolean } {
    if (this.db && this.available) {
      return { ok: true, needsRebuild: this.needsFtsRebuild }
    }
    let db: Database.Database | null = null
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
      db = new Database(this.dbPath)
      db.pragma('busy_timeout = 3000')
      db.pragma('journal_mode = WAL')
      db.exec(BASE_TABLE_SQL)
      // 兼容旧版 v1 数据库：若 entries 尚未含 site 列则平滑补充
      const cols = db.prepare('PRAGMA table_info(entries)').all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === 'site')) {
        db.exec('ALTER TABLE entries ADD COLUMN site TEXT;')
      }

      const currentVersion = Number(db.pragma('user_version', { simple: true }) ?? 0)
      let needsRebuild = false

      if (currentVersion !== SQLITE_INDEX_VERSION) {
        // 6.7.7：索引版本升级时先删除并重建 entries_fts 及触发器，保留原 user_version 直到 rebuild() 事务提交
        db.exec(DROP_FTS_SQL)
        db.exec(FTS_SCHEMA_SQL)
        needsRebuild = true
      } else {
        db.exec(FTS_SCHEMA_SQL)
      }

      this.db = db
      this.available = true
      this.indexVersion = currentVersion
      this.needsFtsRebuild = needsRebuild
      return { ok: true, needsRebuild }
    } catch {
      if (db && db !== this.db) {
        try {
          db.close()
        } catch {
          // ignore close error on corrupt database
        }
      }
      this.close()
      return { ok: false, needsRebuild: false }
    }
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // ignore close error
      }
      this.db = null
    }
    this.available = false
    this.needsFtsRebuild = false
  }

  /**
   * 写入或更新单条术语快照（按 id 覆盖，不产生重复行，AC-27 / AC-37）。
   */
  upsert(entry: GlossaryEntry): void {
    if (!this.db || !this.available) {
      const opened = this.open()
      if (!opened.ok || !this.db) {
        throw new Error('SQLite 索引不可用')
      }
    }
    // 索引版本升级后若尚未完成 rebuild() 即收到 upsert，先同步回填历史行防止触发器更新旧行报 SQLITE_CORRUPT_VTAB
    if (this.needsFtsRebuild) {
      this.db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild');")
      this.db.pragma(`user_version = ${SQLITE_INDEX_VERSION}`)
      this.indexVersion = SQLITE_INDEX_VERSION
      this.needsFtsRebuild = false
    }

    const stmt = this.db.prepare(`
      INSERT INTO entries (
        id, term, normalized_term, domain, site, action, kind,
        core_meaning, evidence_quote, source_url, captured_at,
        confidence, reviewed_at, updated_at, payload_json
      ) VALUES (
        @id, @term, @normalized_term, @domain, @site, @action, @kind,
        @core_meaning, @evidence_quote, @source_url, @captured_at,
        @confidence, @reviewed_at, @updated_at, @payload_json
      )
      ON CONFLICT(id) DO UPDATE SET
        term = excluded.term,
        normalized_term = excluded.normalized_term,
        domain = excluded.domain,
        site = excluded.site,
        action = excluded.action,
        kind = excluded.kind,
        core_meaning = excluded.core_meaning,
        evidence_quote = excluded.evidence_quote,
        source_url = excluded.source_url,
        captured_at = excluded.captured_at,
        confidence = excluded.confidence,
        reviewed_at = excluded.reviewed_at,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `)

    stmt.run(this.toRowParams(entry))
  }

  /**
   * 损坏数据库文件自愈：关闭当前句柄，将损坏的 glossary.db 备份后移除主库及 -wal/-shm，再重新打开建库。
   */
  resetCorruptDatabase(): { ok: boolean; needsRebuild: boolean } {
    this.close()
    try {
      if (fs.existsSync(this.dbPath)) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-')
        const backupPath = `${this.dbPath}.corrupt-${ts}`
        try {
          fs.copyFileSync(this.dbPath, backupPath)
        } catch {
          // 忽略备份失败，继续移除可由 JSONL 全量重建的派生索引库
        }
        fs.unlinkSync(this.dbPath)
      }
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${this.dbPath}${suffix}`
        if (fs.existsSync(sidecar)) {
          try {
            fs.unlinkSync(sidecar)
          } catch {
            // 若 -wal 残留无法删除，放弃就地重建以免新库立即加载旧 WAL 再次损坏
            if (suffix === '-wal') {
              return { ok: false, needsRebuild: false }
            }
          }
        }
      }
    } catch {
      return { ok: false, needsRebuild: false }
    }
    return this.open()
  }

  /**
   * 6.7.7 全量重建：先删除触发器与 FTS5 虚表（避免损坏 FTS5 上 DELETE 触发 SQLITE_CORRUPT_VTAB），
   * 再清空并按最新 JSONL 快照重灌 entries，最后重建 entries_fts 与触发器。
   */
  rebuild(entries: readonly GlossaryEntry[]): void {
    if (!this.db || !this.available) {
      const opened = this.open()
      if (!opened.ok || !this.db) {
        throw new Error('无法打开 SQLite 数据库执行索引重建')
      }
    }

    const db = this.db
    const insertStmt = db.prepare(`
      INSERT INTO entries (
        id, term, normalized_term, domain, site, action, kind,
        core_meaning, evidence_quote, source_url, captured_at,
        confidence, reviewed_at, updated_at, payload_json
      ) VALUES (
        @id, @term, @normalized_term, @domain, @site, @action, @kind,
        @core_meaning, @evidence_quote, @source_url, @captured_at,
        @confidence, @reviewed_at, @updated_at, @payload_json
      )
    `)

    const runTx = db.transaction((items: readonly GlossaryEntry[]) => {
      db.exec(DROP_FTS_SQL)
      db.exec('DELETE FROM entries;')
      for (const item of items) {
        insertStmt.run(this.toRowParams(item))
      }
      db.exec(FTS_SCHEMA_SQL)
      db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild');")
      db.pragma(`user_version = ${SQLITE_INDEX_VERSION}`)
    })

    runTx(entries)
    this.indexVersion = SQLITE_INDEX_VERSION
    this.needsFtsRebuild = false
  }

  /**
   * 全文检索（FTS5 优先，中文子串无分词命中时补充 LIKE 匹配），支持按领域过滤与分页。
   */
  search(params: {
    query?: string
    domain?: string
    limit?: number
    offset?: number
  }): GlossaryEntry[] {
    if (!this.db || !this.available) {
      throw new Error('SQLite 索引当前不可用')
    }

    const parsedQuery = parseGlossarySearchQuery(params.query)
    const primary = this.executeSearchInternal({
      trimmedQuery: parsedQuery.textQuery,
      inlineTags: parsedQuery.inlineTags,
      domain: params.domain,
      limit: params.limit ?? 200,
      offset: params.offset ?? 0,
    })
    // 若 #/@ 词元被解析为内联标签但无命中，回退按原输入执行字面全文检索，避免劫持 #define / @Override / @types/node 等前缀术语
    if (primary.length === 0 && parsedQuery.inlineTags.length > 0 && params.query?.trim()) {
      return this.executeSearchInternal({
        trimmedQuery: params.query.trim(),
        inlineTags: [],
        domain: params.domain,
        limit: params.limit ?? 200,
        offset: params.offset ?? 0,
      })
    }
    return primary
  }

  private executeSearchInternal(params: {
    trimmedQuery: string
    inlineTags: ReturnType<typeof parseGlossarySearchQuery>['inlineTags']
    domain?: string
    limit: number
    offset: number
  }): GlossaryEntry[] {
    if (!this.db || !this.available) {
      throw new Error('SQLite 索引当前不可用')
    }

    const { trimmedQuery, inlineTags, limit, offset } = params
    const tagFilter = parseGlossaryTagFilter(params.domain)
    const hasPostFilter = Boolean(tagFilter || inlineTags.length > 0)

    // 支持领域标签、站点标签及带类型前缀（domain:xxx / site:xxx / #领域 / @站点）的精确与子串筛选，
    // 并在 SQL 层先做预过滤以避免词库超过 500 条时被提前截断。
    const filterKind = tagFilter?.mode ?? 'any'
    const filterTag = tagFilter?.lower ?? ''

    const filterDomainEntries = (items: GlossaryEntry[]): GlossaryEntry[] => {
      if (!hasPostFilter) return items
      return items.filter((entry) => {
        if (tagFilter && !matchesGlossaryTagFilter(entry, tagFilter)) return false
        for (const inlineTag of inlineTags) {
          if (!matchesInlineGlossaryTag(entry, inlineTag)) return false
        }
        return true
      })
    }

    const applyDomainSlice = (items: GlossaryEntry[]): GlossaryEntry[] => {
      if (!hasPostFilter) return items
      return filterDomainEntries(items).slice(offset, offset + limit)
    }

    const escapeLike = (raw: string): string => raw.replace(/[\\%_]/g, '\\$&')
    const domainScanLimit = Math.min(Math.max((limit + offset) * 5, 500), 10_000)

    const whereClauses: string[] = []
    const tagBindArgs: string[] = []
    if (filterTag) {
      const tagLikeArg = `%${escapeLike(filterTag)}%`
      if (filterKind === 'domain') {
        whereClauses.push("LOWER(COALESCE(e.domain, '')) LIKE ? ESCAPE '\\'")
        tagBindArgs.push(tagLikeArg)
      } else if (filterKind === 'site') {
        whereClauses.push("LOWER(COALESCE(e.site, '')) LIKE ? ESCAPE '\\'")
        tagBindArgs.push(tagLikeArg)
      } else {
        whereClauses.push(
          "(LOWER(COALESCE(e.domain, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(e.site, '')) LIKE ? ESCAPE '\\')",
        )
        tagBindArgs.push(tagLikeArg, tagLikeArg)
      }
    }
    for (const inlineTag of inlineTags) {
      const inlineLikeArg = `%${escapeLike(inlineTag.lower)}%`
      if (inlineTag.mode === 'domain') {
        whereClauses.push("LOWER(COALESCE(e.domain, '')) LIKE ? ESCAPE '\\'")
        tagBindArgs.push(inlineLikeArg)
      } else if (inlineTag.mode === 'site') {
        whereClauses.push("LOWER(COALESCE(e.site, '')) LIKE ? ESCAPE '\\'")
        tagBindArgs.push(inlineLikeArg)
      }
    }
    const tagWhereSql = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''

    if (!trimmedQuery) {
      if (!hasPostFilter) {
        const sql = `SELECT payload_json FROM entries ORDER BY updated_at DESC LIMIT ? OFFSET ?`
        const rows = this.db.prepare(sql).all(limit, offset) as Array<{ payload_json: string }>
        return this.parseRows(rows)
      }
      const sql = `SELECT e.payload_json FROM entries e WHERE 1=1 ${tagWhereSql} ORDER BY e.updated_at DESC LIMIT ?`
      const rows = this.db.prepare(sql).all(...tagBindArgs, domainScanLimit) as Array<{
        payload_json: string
      }>
      return applyDomainSlice(this.parseRows(rows))
    }

    const ftsQuery = buildSafeFtsQuery(trimmedQuery)
    let ftsTotalMatched = false
    if (ftsQuery) {
      try {
        const sql = hasPostFilter
          ? `
            SELECT e.payload_json
            FROM entries_fts f
            JOIN entries e ON e.rowid = f.rowid
            WHERE entries_fts MATCH ? ${tagWhereSql}
            ORDER BY bm25(entries_fts), e.updated_at DESC
            LIMIT ?
          `
          : `
            SELECT e.payload_json
            FROM entries_fts f
            JOIN entries e ON e.rowid = f.rowid
            WHERE entries_fts MATCH ?
            ORDER BY bm25(entries_fts), e.updated_at DESC
            LIMIT ? OFFSET ?
          `
        const rows = (
          hasPostFilter
            ? this.db.prepare(sql).all(ftsQuery, ...tagBindArgs, domainScanLimit)
            : this.db.prepare(sql).all(ftsQuery, limit, offset)
        ) as Array<{ payload_json: string }>
        const parsedRows = this.parseRows(rows)
        const postFiltered = hasPostFilter ? filterDomainEntries(parsedRows) : parsedRows
        const matched = hasPostFilter ? postFiltered.slice(offset, offset + limit) : postFiltered
        if (matched.length > 0) {
          return matched
        }
        // 分页偏移越界时精确确认 FTS5 在后置标签过滤后是否确实存在命中，避免宽松 SQL LIKE 探针误短路
        if (offset > 0) {
          if (hasPostFilter) {
            if (postFiltered.length > 0) {
              ftsTotalMatched = true
            }
          } else {
            const probeSql = `SELECT 1 AS hit FROM entries_fts WHERE entries_fts MATCH ? LIMIT 1`
            const probe = this.db.prepare(probeSql).get(ftsQuery)
            if (probe) {
              ftsTotalMatched = true
            }
          }
        }
      } catch {
        // FTS5 匹配语法异常时继续走下方的 LIKE 子串查询
      }
    }

    if (ftsTotalMatched) {
      return []
    }

    // 针对 CJK 子串或多词查询的回退匹配：将空白分隔的多关键词拆分为 AND 条件，避免中文多词因保留空格零命中
    const terms = trimmedQuery.split(/\s+/).filter(Boolean).slice(0, 6)
    const perTermClauses = terms.map(
      () =>
        "(e.term LIKE ? ESCAPE '\\' OR e.core_meaning LIKE ? ESCAPE '\\' OR COALESCE(e.domain, '') LIKE ? ESCAPE '\\' OR COALESCE(e.site, '') LIKE ? ESCAPE '\\')",
    )
    const likeBindArgs: string[] = []
    for (const token of terms) {
      const pattern = `%${escapeLike(token)}%`
      likeBindArgs.push(pattern, pattern, pattern, pattern)
    }
    const likeWhere = perTermClauses.join(' AND ')
    const likeSql = hasPostFilter
      ? `
        SELECT e.payload_json FROM entries e
        WHERE (${likeWhere})
        ${tagWhereSql}
        ORDER BY e.updated_at DESC
        LIMIT ?
      `
      : `
        SELECT e.payload_json FROM entries e
        WHERE (${likeWhere})
        ORDER BY e.updated_at DESC
        LIMIT ? OFFSET ?
      `
    const likeRows = (
      hasPostFilter
        ? this.db.prepare(likeSql).all(...likeBindArgs, ...tagBindArgs, domainScanLimit)
        : this.db.prepare(likeSql).all(...likeBindArgs, limit, offset)
    ) as Array<{ payload_json: string }>
    return applyDomainSlice(this.parseRows(likeRows))
  }

  /**
   * 6.7.5 术语回灌：按 normalized_term 查全部领域匹配条目，按 updated_at 降序。
   */
  lookupByNormalizedTerm(normalizedTerm: string): GlossaryEntry[] {
    if (!this.db || !this.available) {
      throw new Error('SQLite 索引当前不可用')
    }
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM entries WHERE normalized_term = ? ORDER BY updated_at DESC`,
      )
      .all(normalizedTerm) as Array<{ payload_json: string }>
    return this.parseRows(rows)
  }

  count(): number {
    if (!this.db || !this.available) return 0
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM entries').get() as
      { cnt: number } | undefined
    return row?.cnt ?? 0
  }

  /**
   * 返回索引同步指纹（条目总数 + 最大 updated_at），用于准确检测停用期间的改词/合并漂移。
   */
  getSyncFingerprint(): { count: number; maxUpdatedAt: string | null } {
    if (!this.db || !this.available) {
      return { count: 0, maxUpdatedAt: null }
    }
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_updated_at FROM entries')
      .get() as { cnt: number; max_updated_at: string | null } | undefined
    return {
      count: row?.cnt ?? 0,
      maxUpdatedAt: row?.max_updated_at ?? null,
    }
  }

  private toRowParams(entry: GlossaryEntry) {
    const canonicalNormalized = normalizeTerm(entry.term) || entry.normalizedTerm
    return {
      id: entry.id,
      term: entry.term,
      normalized_term: canonicalNormalized,
      domain: entry.domain,
      site: entry.site ?? null,
      action: entry.action,
      kind: entry.kind,
      core_meaning: entry.coreMeaning,
      evidence_quote: entry.evidenceQuote,
      source_url: entry.sourceUrl,
      captured_at: entry.capturedAt,
      confidence: entry.confidence,
      reviewed_at: entry.reviewedAt,
      updated_at: entry.updatedAt,
      payload_json: JSON.stringify(entry),
    }
  }

  private parseRows(rows: Array<{ payload_json: string }>): GlossaryEntry[] {
    const out: GlossaryEntry[] = []
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.payload_json) as GlossaryEntry)
      } catch {
        // skip corrupt row
      }
    }
    return out
  }
}
