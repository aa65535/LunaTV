/* eslint-disable no-console, @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-var-requires */

import fs from 'fs';
import path from 'path';

import { AdminConfig } from './admin.types';
import { hashPassword, isHashed, verifyPassword } from './password';
import { Favorite, IStorage, PlayRecord, SkipConfig } from './types';

// 搜索历史最大条数
const SEARCH_HISTORY_LIMIT = 20;
// 默认数据库文件位置（树莓派安装包中由 systemd 用户 lunatv 拥有 /var/lib/lunatv）
const DEFAULT_DB_PATH = '/var/lib/lunatv/lunatv.db';
// 写盘防抖时间，避免每次播放进度更新都写 SD 卡
const FLUSH_DEBOUNCE_MS = 500;

interface SqlStatement {
  bind(params?: any[]): boolean;
  step(): boolean;
  getAsObject(): Record<string, any>;
  free(): void;
}

interface SqlDatabase {
  run(sql: string, params?: any[]): void;
  prepare(sql: string): SqlStatement;
  export(): Uint8Array;
  close(): void;
}

type SqlJsInit = (config?: {
  locateFile?: (file: string) => string;
}) => Promise<{
  Database: new (data?: Uint8Array | Buffer) => SqlDatabase;
}>;

interface SqliteState {
  db: SqlDatabase | null;
  filePath: string;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface StorageHandle {
  filePath: string;
  state: SqliteState;
  promise: Promise<SqliteState>;
}

const STORAGE_GLOBAL_KEY = Symbol.for('__MOONTV_SQLITE_STORAGE__');
const SHUTDOWN_GLOBAL_KEY = Symbol.for('__MOONTV_SQLITE_SHUTDOWN__');

function parseJsonValue<T>(value: unknown): T | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

// sql.js 为纯 WASM 实现，不依赖任何原生模块，可在 armhf / arm64 上直接运行。
// 已在 next.config.js 的 serverComponentsExternalPackages 中声明为外部包。
const initSqlJs = require('sql.js') as SqlJsInit;

class SqliteDatabase {
  private readonly filePath: string;
  private state: SqliteState | null = null;
  private promise: Promise<SqliteState> | null = null;

  constructor() {
    const configured = (
      process.env.SQLITE_PATH ||
      process.env.SQLITE_DB_PATH ||
      DEFAULT_DB_PATH
    ).trim();
    this.filePath = configured || DEFAULT_DB_PATH;
  }

  private ensureState(): Promise<SqliteState> {
    if (this.promise) return this.promise;

    const existing = (globalThis as any)[STORAGE_GLOBAL_KEY] as
      | StorageHandle
      | undefined;
    if (existing && existing.filePath === this.filePath) {
      this.state = existing.state;
      this.promise = existing.promise;
      return this.promise;
    }

    const state: SqliteState = {
      db: null,
      filePath: this.filePath,
      dirty: false,
      timer: null,
    };
    this.state = state;
    const handle: StorageHandle = {
      filePath: this.filePath,
      state,
      promise: Promise.resolve(state),
    };
    handle.promise = this.initState(state);
    (globalThis as any)[STORAGE_GLOBAL_KEY] = handle;
    this.promise = handle.promise;
    return this.promise;
  }

  private async initState(state: SqliteState): Promise<SqliteState> {
    const wasmDir = path.join(process.cwd(), 'node_modules', 'sql.js', 'dist');
    const SQL = await initSqlJs({
      locateFile: (file: string) => path.join(wasmDir, file),
    });

    const dir = path.dirname(state.filePath);
    fs.mkdirSync(dir, { recursive: true });

    let db: SqlDatabase;
    const existed = fs.existsSync(state.filePath);
    if (existed && fs.statSync(state.filePath).size > 0) {
      const data = fs.readFileSync(state.filePath);
      db = new SQL.Database(data);
    } else {
      db = new SQL.Database();
    }

    state.db = db;
    this.ensureSchema(db);

    if (!existed) {
      state.dirty = true;
      this.flushState(state);
    }

    this.registerShutdownFlush(state);
    return state;
  }

  private ensureSchema(db: SqlDatabase): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS play_records (
        user_name TEXT NOT NULL,
        record_key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_name, record_key)
      )`,
      `CREATE TABLE IF NOT EXISTS favorites (
        user_name TEXT NOT NULL,
        record_key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_name, record_key)
      )`,
      `CREATE TABLE IF NOT EXISTS skip_configs (
        user_name TEXT NOT NULL,
        record_key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_name, record_key)
      )`,
      `CREATE TABLE IF NOT EXISTS users (
        user_name TEXT PRIMARY KEY,
        password TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS search_history (
        user_name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS admin_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      )`,
    ];
    for (const sql of statements) {
      db.run(sql);
    }
  }

  private registerShutdownFlush(state: SqliteState): void {
    const globalAny = globalThis as any;
    if (globalAny[SHUTDOWN_GLOBAL_KEY]) return;
    globalAny[SHUTDOWN_GLOBAL_KEY] = true;

    const flush = () => this.flushState(state);

    process.once('SIGTERM', () => {
      flush();
      process.exit(0);
    });
    process.once('SIGINT', () => {
      flush();
      process.exit(0);
    });
    process.once('exit', flush);
  }

  async ready(): Promise<SqliteState> {
    return this.ensureState();
  }

  markDirty(state: SqliteState): void {
    state.dirty = true;
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.flushState(state);
    }, FLUSH_DEBOUNCE_MS);
    if (typeof (state.timer as any).unref === 'function') {
      (state.timer as any).unref();
    }
  }

  flushState(state: SqliteState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (!state.dirty || !state.db) return;

    state.dirty = false;
    try {
      const tmpPath = `${state.filePath}.tmp-${process.pid}`;
      const data = Buffer.from(state.db.export());
      fs.writeFileSync(tmpPath, data);
      fs.renameSync(tmpPath, state.filePath);
    } catch (error) {
      state.dirty = true;
      console.error('保存 SQLite 数据库失败:', error);
    }
  }

  private one<T = Record<string, any>>(
    state: SqliteState,
    sql: string,
    params: any[] = []
  ): T | null {
    const stmt = state.db!.prepare(sql);
    try {
      stmt.bind(params);
      if (!stmt.step()) return null;
      return stmt.getAsObject() as T;
    } finally {
      stmt.free();
    }
  }

  private all<T = Record<string, any>>(
    state: SqliteState,
    sql: string,
    params: any[] = []
  ): T[] {
    const stmt = state.db!.prepare(sql);
    const rows: T[] = [];
    try {
      stmt.bind(params);
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T);
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  private execute(state: SqliteState, sql: string, params: any[] = []): void {
    state.db!.run(sql, params);
    this.markDirty(state);
  }

  // ---------- 播放记录 ----------
  async getPlayRecord(
    userName: string,
    key: string
  ): Promise<PlayRecord | null> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT value FROM play_records WHERE user_name = ? AND record_key = ?',
      [userName, key]
    );
    return row ? parseJsonValue<PlayRecord>(row.value) : null;
  }

  async setPlayRecord(
    userName: string,
    key: string,
    record: PlayRecord
  ): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'INSERT OR REPLACE INTO play_records (user_name, record_key, value) VALUES (?, ?, ?)',
      [userName, key, JSON.stringify(record)]
    );
  }

  async getAllPlayRecords(
    userName: string
  ): Promise<{ [key: string]: PlayRecord }> {
    const state = await this.ready();
    const rows = this.all(
      state,
      'SELECT record_key, value FROM play_records WHERE user_name = ?',
      [userName]
    );
    const result: { [key: string]: PlayRecord } = {};
    for (const row of rows) {
      const parsed = parseJsonValue<PlayRecord>(row.value);
      if (parsed) result[row.record_key] = parsed;
    }
    return result;
  }

  async deletePlayRecord(userName: string, key: string): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'DELETE FROM play_records WHERE user_name = ? AND record_key = ?',
      [userName, key]
    );
  }

  async deleteAllPlayRecords(userName: string): Promise<void> {
    const state = await this.ready();
    this.execute(state, 'DELETE FROM play_records WHERE user_name = ?', [
      userName,
    ]);
  }

  // ---------- 收藏 ----------
  async getFavorite(userName: string, key: string): Promise<Favorite | null> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT value FROM favorites WHERE user_name = ? AND record_key = ?',
      [userName, key]
    );
    return row ? parseJsonValue<Favorite>(row.value) : null;
  }

  async setFavorite(
    userName: string,
    key: string,
    favorite: Favorite
  ): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'INSERT OR REPLACE INTO favorites (user_name, record_key, value) VALUES (?, ?, ?)',
      [userName, key, JSON.stringify(favorite)]
    );
  }

  async getAllFavorites(
    userName: string
  ): Promise<{ [key: string]: Favorite }> {
    const state = await this.ready();
    const rows = this.all(
      state,
      'SELECT record_key, value FROM favorites WHERE user_name = ?',
      [userName]
    );
    const result: { [key: string]: Favorite } = {};
    for (const row of rows) {
      const parsed = parseJsonValue<Favorite>(row.value);
      if (parsed) result[row.record_key] = parsed;
    }
    return result;
  }

  async deleteFavorite(userName: string, key: string): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'DELETE FROM favorites WHERE user_name = ? AND record_key = ?',
      [userName, key]
    );
  }

  async deleteAllFavorites(userName: string): Promise<void> {
    const state = await this.ready();
    this.execute(state, 'DELETE FROM favorites WHERE user_name = ?', [
      userName,
    ]);
  }

  // ---------- 用户注册 / 登录 ----------
  async registerUser(userName: string, password: string): Promise<void> {
    const state = await this.ready();
    const hashed = hashPassword(password);
    this.execute(
      state,
      'INSERT OR REPLACE INTO users (user_name, password) VALUES (?, ?)',
      [userName, hashed]
    );
  }

  async verifyUser(userName: string, password: string): Promise<boolean> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT password FROM users WHERE user_name = ?',
      [userName]
    );
    if (!row || typeof row.password !== 'string') return false;

    const storedStr = row.password;
    const ok = verifyPassword(password, storedStr);
    // 平滑迁移：如果是明文密码且验证通过，自动升级为加盐哈希
    if (ok && !isHashed(storedStr)) {
      const hashed = hashPassword(password);
      this.execute(state, 'UPDATE users SET password = ? WHERE user_name = ?', [
        hashed,
        userName,
      ]);
    }
    return ok;
  }

  async checkUserExist(userName: string): Promise<boolean> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT 1 AS found FROM users WHERE user_name = ?',
      [userName]
    );
    return !!row;
  }

  async changePassword(userName: string, newPassword: string): Promise<void> {
    const state = await this.ready();
    const hashed = hashPassword(newPassword);
    this.execute(
      state,
      'INSERT OR REPLACE INTO users (user_name, password) VALUES (?, ?)',
      [userName, hashed]
    );
  }

  async deleteUser(userName: string): Promise<void> {
    const state = await this.ready();
    state.db!.run('BEGIN');
    try {
      state.db!.run('DELETE FROM users WHERE user_name = ?', [userName]);
      state.db!.run('DELETE FROM play_records WHERE user_name = ?', [userName]);
      state.db!.run('DELETE FROM favorites WHERE user_name = ?', [userName]);
      state.db!.run('DELETE FROM skip_configs WHERE user_name = ?', [userName]);
      state.db!.run('DELETE FROM search_history WHERE user_name = ?', [
        userName,
      ]);
      state.db!.run('COMMIT');
      this.markDirty(state);
    } catch (error) {
      state.db!.run('ROLLBACK');
      throw error;
    }
  }

  // ---------- 搜索历史 ----------
  async getSearchHistory(userName: string): Promise<string[]> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT value FROM search_history WHERE user_name = ?',
      [userName]
    );
    const list = row ? parseJsonValue<unknown>(row.value) : null;
    if (!Array.isArray(list)) return [];
    return list.map((item) => String(item));
  }

  async addSearchHistory(userName: string, keyword: string): Promise<void> {
    const state = await this.ready();
    const history = await this.getSearchHistory(userName);
    const next = [
      String(keyword),
      ...history.filter((item) => item !== String(keyword)),
    ].slice(0, SEARCH_HISTORY_LIMIT);
    this.execute(
      state,
      'INSERT OR REPLACE INTO search_history (user_name, value) VALUES (?, ?)',
      [userName, JSON.stringify(next)]
    );
  }

  async deleteSearchHistory(userName: string, keyword?: string): Promise<void> {
    const state = await this.ready();
    if (!keyword) {
      this.execute(state, 'DELETE FROM search_history WHERE user_name = ?', [
        userName,
      ]);
      return;
    }
    const history = await this.getSearchHistory(userName);
    const next = history.filter((item) => item !== keyword);
    this.execute(
      state,
      'INSERT OR REPLACE INTO search_history (user_name, value) VALUES (?, ?)',
      [userName, JSON.stringify(next)]
    );
  }

  // ---------- 用户列表 ----------
  async getAllUsers(): Promise<string[]> {
    const state = await this.ready();
    const rows = this.all(
      state,
      'SELECT user_name FROM users ORDER BY rowid ASC'
    );
    return rows
      .map((row) => (row.user_name == null ? '' : String(row.user_name)))
      .filter(Boolean);
  }

  // ---------- 管理员配置 ----------
  async getAdminConfig(): Promise<AdminConfig | null> {
    const state = await this.ready();
    const row = this.one(state, 'SELECT value FROM admin_config WHERE id = 1');
    return row ? parseJsonValue<AdminConfig>(row.value) : null;
  }

  async setAdminConfig(config: AdminConfig): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'INSERT OR REPLACE INTO admin_config (id, value) VALUES (1, ?)',
      [JSON.stringify(config)]
    );
  }

  // ---------- 跳过片头片尾配置 ----------
  async getSkipConfig(
    userName: string,
    source: string,
    id: string
  ): Promise<SkipConfig | null> {
    const state = await this.ready();
    const row = this.one(
      state,
      'SELECT value FROM skip_configs WHERE user_name = ? AND record_key = ?',
      [userName, `${source}+${id}`]
    );
    return row ? parseJsonValue<SkipConfig>(row.value) : null;
  }

  async setSkipConfig(
    userName: string,
    source: string,
    id: string,
    config: SkipConfig
  ): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'INSERT OR REPLACE INTO skip_configs (user_name, record_key, value) VALUES (?, ?, ?)',
      [userName, `${source}+${id}`, JSON.stringify(config)]
    );
  }

  async deleteSkipConfig(
    userName: string,
    source: string,
    id: string
  ): Promise<void> {
    const state = await this.ready();
    this.execute(
      state,
      'DELETE FROM skip_configs WHERE user_name = ? AND record_key = ?',
      [userName, `${source}+${id}`]
    );
  }

  async getAllSkipConfigs(
    userName: string
  ): Promise<{ [key: string]: SkipConfig }> {
    const state = await this.ready();
    const rows = this.all(
      state,
      'SELECT record_key, value FROM skip_configs WHERE user_name = ?',
      [userName]
    );
    const configs: { [key: string]: SkipConfig } = {};
    for (const row of rows) {
      const parsed = parseJsonValue<SkipConfig>(row.value);
      if (parsed) configs[row.record_key] = parsed;
    }
    return configs;
  }

  // ---------- 数据清理 ----------
  async clearAllData(): Promise<void> {
    const state = await this.ready();
    const tables = [
      'play_records',
      'favorites',
      'skip_configs',
      'users',
      'search_history',
      'admin_config',
    ];
    state.db!.run('BEGIN');
    try {
      for (const table of tables) {
        state.db!.run(`DELETE FROM ${table}`);
      }
      state.db!.run('COMMIT');
      this.markDirty(state);
      console.log('所有数据已清空');
    } catch (error) {
      state.db!.run('ROLLBACK');
      console.error('清空数据失败:', error);
      throw new Error('清空数据失败');
    }
  }
}

export class SqliteStorage extends SqliteDatabase implements IStorage {}
