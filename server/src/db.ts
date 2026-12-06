// Хранилище аккаунтов в PostgreSQL. Сервер держит аккаунты в памяти (игровой цикл читает их
// синхронно), а изменения пачками записывает сюда — база остаётся источником правды.

import pg from 'pg';

export interface AccountRow {
  id: string;
  login: string;
  loginLower: string;
  pass: string;
  recovery: string;
  created: number;
  lastLogin: number;
  banned?: string;
  avatar?: string;
  loadout: unknown;
  settings: unknown;
  stats?: unknown;
  ratings?: unknown;
}

export interface SessionRow {
  hash: string;
  accountId: string;
  expires: number;
}

export interface Snapshot {
  accounts: AccountRow[];
  sessions: SessionRow[];
  bannedIps: string[];
}

/** Что изменилось с прошлой записи: ключи есть в памяти — записать, нет — удалить. */
export interface Changes {
  accounts: Map<string, AccountRow | null>;
  sessions: Map<string, SessionRow | null>;
  bannedIps: string[];
}

/**
 * Миграции схемы: применяются по порядку при старте сервера, каждая — один раз (номер пишется
 * в schema_migrations). Новые таблицы и колонки для будущих обновлений — только новой миграцией
 * в конце списка; уже выпущенные миграции не менять, иначе на сервере они не применятся заново.
 * Миграции только добавляют (CREATE / ADD COLUMN), данные игроков не удаляют.
 */
const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: 'аккаунты, сессии, баны по IP',
    sql: `
CREATE TABLE IF NOT EXISTS accounts (
  id          text PRIMARY KEY,
  login       text NOT NULL,
  login_lower text NOT NULL UNIQUE,
  pass        text NOT NULL,
  recovery    text NOT NULL,
  created     bigint NOT NULL,
  last_login  bigint NOT NULL,
  banned      text,
  avatar      text,
  loadout     jsonb NOT NULL,
  settings    jsonb NOT NULL,
  stats       jsonb,
  ratings     jsonb
);
CREATE TABLE IF NOT EXISTS sessions (
  hash       text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
CREATE TABLE IF NOT EXISTS banned_ips (
  ip text PRIMARY KEY
);
`,
  },
  {
    id: 2,
    name: 'инвентарь: скины оружия, стикеры, скины агентов',
    // Один экземпляр предмета у игрока — одна строка. kind — вид предмета ('weapon_skin', 'sticker',
    // 'agent_skin', …), def_key — ключ описания предмета в коде, attrs — свойства экземпляра
    // (износ, номер паттерна, позиция стикера). Стикер, наклеенный на оружие, ссылается на него
    // через parent_id. Что надето — в loadout аккаунта (id предметов), как сейчас со стволами.
    sql: `
CREATE TABLE IF NOT EXISTS inventory_items (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  def_key    text NOT NULL,
  attrs      jsonb NOT NULL DEFAULT '{}'::jsonb,
  parent_id  bigint REFERENCES inventory_items(id) ON DELETE SET NULL,
  created    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS inventory_account_idx ON inventory_items(account_id, kind);
CREATE INDEX IF NOT EXISTS inventory_parent_idx ON inventory_items(parent_id) WHERE parent_id IS NOT NULL;
`,
  },
];

const UPSERT_ACCOUNT = `
INSERT INTO accounts (id, login, login_lower, pass, recovery, created, last_login, banned, avatar, loadout, settings, stats, ratings)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
ON CONFLICT (id) DO UPDATE SET
  login = EXCLUDED.login, login_lower = EXCLUDED.login_lower, pass = EXCLUDED.pass, recovery = EXCLUDED.recovery,
  last_login = EXCLUDED.last_login, banned = EXCLUDED.banned, avatar = EXCLUDED.avatar, loadout = EXCLUDED.loadout,
  settings = EXCLUDED.settings, stats = EXCLUDED.stats, ratings = EXCLUDED.ratings`;

const INSERT_ACCOUNT_IF_NEW = UPSERT_ACCOUNT.slice(0, UPSERT_ACCOUNT.indexOf('ON CONFLICT')) + 'ON CONFLICT DO NOTHING';

function accountParams(a: AccountRow): unknown[] {
  const j = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
  return [a.id, a.login, a.loginLower, a.pass, a.recovery, a.created, a.lastLogin, a.banned ?? null, a.avatar ?? null, j(a.loadout), j(a.settings), j(a.stats), j(a.ratings)];
}

/** Предмет инвентаря игрока (скин оружия, стикер, скин агента…). */
export interface InventoryItem {
  id: number;
  accountId: string;
  kind: string;
  defKey: string;
  attrs: Record<string, unknown>;
  parentId: number | null;
  created: number;
}

function itemFromRow(r: Record<string, unknown>): InventoryItem {
  return {
    id: Number(r.id),
    accountId: String(r.account_id),
    kind: String(r.kind),
    defKey: String(r.def_key),
    attrs: (r.attrs as Record<string, unknown>) ?? {},
    parentId: r.parent_id === null || r.parent_id === undefined ? null : Number(r.parent_id),
    created: Number(r.created),
  };
}

export class PgBackend {
  private pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 4 });
    this.pool.on('error', (e) => console.error('PostgreSQL: ошибка соединения', e.message));
  }

  /** Подключиться (база в Docker может стартовать дольше игры — ждём до минуты) и применить миграции. */
  async init() {
    for (let i = 1; ; i++) {
      try {
        await this.pool.query('SELECT 1');
        break;
      } catch (e) {
        if (i >= 30) throw e;
        console.warn(`PostgreSQL недоступна (${(e as Error).message}), повтор через 2 с…`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    await this.migrate();
  }

  private async migrate() {
    const client = await this.pool.connect();
    try {
      // блокировка: два процесса не применят одну миграцию одновременно
      await client.query('SELECT pg_advisory_lock(727001)');
      await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (id int PRIMARY KEY, name text NOT NULL, applied bigint NOT NULL)');
      const done = new Set((await client.query('SELECT id FROM schema_migrations')).rows.map((r) => Number(r.id)));
      for (const m of MIGRATIONS) {
        if (done.has(m.id)) continue;
        await client.query('BEGIN');
        try {
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (id, name, applied) VALUES ($1,$2,$3)', [m.id, m.name, Date.now()]);
          await client.query('COMMIT');
          console.log(`PostgreSQL: миграция ${m.id} — ${m.name}`);
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
      client.release();
    }
  }

  /** Прямой запрос — для будущих модулей (инвентарь) и проверок. */
  async query(sql: string, params: unknown[] = []) {
    return this.pool.query(sql, params);
  }

  async load(): Promise<Snapshot> {
    const now = Date.now();
    await this.pool.query('DELETE FROM sessions WHERE expires <= $1', [now]);
    const [acc, ses, ips] = await Promise.all([
      this.pool.query('SELECT * FROM accounts'),
      this.pool.query('SELECT hash, account_id, expires FROM sessions'),
      this.pool.query('SELECT ip FROM banned_ips'),
    ]);
    return {
      accounts: acc.rows.map((r) => ({
        id: r.id,
        login: r.login,
        loginLower: r.login_lower,
        pass: r.pass,
        recovery: r.recovery,
        created: Number(r.created),
        lastLogin: Number(r.last_login),
        banned: r.banned ?? undefined,
        avatar: r.avatar ?? undefined,
        loadout: r.loadout,
        settings: r.settings,
        stats: r.stats ?? undefined,
        ratings: r.ratings ?? undefined,
      })),
      sessions: ses.rows.map((r) => ({ hash: r.hash, accountId: r.account_id, expires: Number(r.expires) })),
      bannedIps: ips.rows.map((r) => r.ip),
    };
  }

  /** Записать изменения одной транзакцией. */
  async apply(c: Changes) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // сначала удаления (освобождают логины для новых аккаунтов), сессии удалённых уходят каскадом
      const delAcc = [...c.accounts].filter(([, a]) => !a).map(([id]) => id);
      if (delAcc.length) await client.query('DELETE FROM accounts WHERE id = ANY($1)', [delAcc]);
      for (const a of c.accounts.values()) if (a) await client.query(UPSERT_ACCOUNT, accountParams(a));
      const delSes = [...c.sessions].filter(([, s]) => !s).map(([h]) => h);
      if (delSes.length) await client.query('DELETE FROM sessions WHERE hash = ANY($1)', [delSes]);
      for (const s of c.sessions.values()) {
        if (s)
          await client.query(
            'INSERT INTO sessions (hash, account_id, expires) VALUES ($1,$2,$3) ON CONFLICT (hash) DO UPDATE SET expires = EXCLUDED.expires',
            [s.hash, s.accountId, s.expires],
          );
      }
      for (const ip of c.bannedIps) await client.query('INSERT INTO banned_ips (ip) VALUES ($1) ON CONFLICT DO NOTHING', [ip]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Перенос старого файла accounts.json: только добавляет. Аккаунт, чей id или логин уже есть
   * в базе, пропускается — данные в базе (в т.ч. новые игроки) не перезаписываются и не удаляются.
   */
  async importSnapshot(s: Snapshot): Promise<{ added: number; skipped: number }> {
    const client = await this.pool.connect();
    let added = 0,
      skipped = 0;
    try {
      await client.query('BEGIN');
      const addedIds = new Set<string>();
      for (const a of s.accounts) {
        if (!a || typeof a.id !== 'string' || typeof a.loginLower !== 'string') {
          skipped++;
          continue;
        }
        const r = await client.query(INSERT_ACCOUNT_IF_NEW, accountParams(a));
        if (r.rowCount) {
          added++;
          addedIds.add(a.id);
        } else skipped++;
      }
      const now = Date.now();
      for (const x of s.sessions ?? []) {
        if (x && addedIds.has(x.accountId) && x.expires > now)
          await client.query('INSERT INTO sessions (hash, account_id, expires) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [x.hash, x.accountId, x.expires]);
      }
      for (const ip of s.bannedIps ?? []) if (typeof ip === 'string') await client.query('INSERT INTO banned_ips (ip) VALUES ($1) ON CONFLICT DO NOTHING', [ip]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return { added, skipped };
  }

  // ---------- Инвентарь: пишется в базу сразу, без очереди ----------

  async addItem(accountId: string, kind: string, defKey: string, attrs: Record<string, unknown>): Promise<InventoryItem> {
    const r = await this.pool.query(
      'INSERT INTO inventory_items (account_id, kind, def_key, attrs, created) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [accountId, kind, defKey, JSON.stringify(attrs), Date.now()],
    );
    return itemFromRow(r.rows[0]);
  }

  async listItems(accountId: string): Promise<InventoryItem[]> {
    const r = await this.pool.query('SELECT * FROM inventory_items WHERE account_id = $1 ORDER BY id', [accountId]);
    return r.rows.map(itemFromRow);
  }

  async close() {
    await this.pool.end().catch(() => {});
  }
}
