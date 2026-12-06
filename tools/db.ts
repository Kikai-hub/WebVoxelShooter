// Проверка хранилища аккаунтов на настоящем PostgreSQL (npm run test:db).
// Нужна ПУСТАЯ тестовая база: DATABASE_URL=postgres://vts:vts@localhost:5432/vts_test
// (docker compose -f docker-compose.dev.yml up -d db; createdb: docker compose -f docker-compose.dev.yml exec db createdb -U vts vts_test).
// Тест удаляет все таблицы в этой базе — не запускать на рабочей.

import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { AccountStore } from '../server/src/accounts';

const URL = process.env.DATABASE_URL;
if (!URL || !/test/.test(URL)) {
  console.error('Укажите DATABASE_URL тестовой базы (в имени должно быть «test») — тест очищает её');
  process.exit(1);
}
let ok = true;
const check = (cond: boolean, what: string) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${what}`);
  if (!cond) ok = false;
};

async function main() {
  const raw = new pg.Client({ connectionString: URL });
  await raw.connect();
  await raw.query('DROP TABLE IF EXISTS inventory_items, sessions, banned_ips, accounts, schema_migrations CASCADE');

  // 1. «Новый» игрок, зарегистрированный уже в базе
  const dir1 = mkdtempSync(join(tmpdir(), 'vts-db-'));
  const s1 = await AccountStore.open(dir1, URL);
  const fresh = await s1.register('newplayer', 'password123', '10.0.0.1');
  if ('error' in fresh) throw new Error(fresh.error);
  await s1.close();

  // 2. Старый файл: тот же логин «newplayer» с другим паролем + два старых игрока
  const dir2 = mkdtempSync(join(tmpdir(), 'vts-db-'));
  const legacy = new AccountStore(dir2);
  const a = await legacy.register('oldone', 'password123', '1.1.1.1');
  const b = await legacy.register('oldtwo', 'password123', '1.1.1.2');
  const clash = await legacy.register('NewPlayer', 'otherpass99', '1.1.1.3');
  if ('error' in a || 'error' in b || 'error' in clash) throw new Error('legacy');
  legacy.addStats(a.account.id, { kills: 7, weapon: 'ak' });
  legacy.ban('oldtwo', 'читы', '6.6.6.6');
  const snap = (legacy as any).db;
  snap.sessions = [...(legacy as any).sessions.values()];
  writeFileSync(join(dir2, 'accounts.json'), JSON.stringify(snap));

  const s2 = await AccountStore.open(dir2, URL);
  check(s2.count === 3, `после переноса 3 аккаунта (есть ${s2.count})`);
  check(!existsSync(join(dir2, 'accounts.json')) && existsSync(join(dir2, 'accounts.json.migrated')), 'файл переименован в accounts.json.migrated');
  check(s2.get(fresh.account.id)?.login === 'newplayer', 'новый игрок из базы не тронут');
  check('token' in (await s2.login('newplayer', 'password123', '10.0.0.9')), 'пароль нового игрока не перезаписан файлом');
  check(s2.get(a.account.id)?.stats?.kills === 7 && s2.get(a.account.id)?.stats?.weapons.ak === 1, 'статистика старого игрока перенесена');
  check(!!s2.byToken(a.token), 'старая сессия работает после переноса');
  check(s2.isIpBanned('6.6.6.6') && !!s2.get(b.account.id)?.banned, 'баны перенесены');

  // 3. Изменения переживают перезапуск
  const acc = s2.get(a.account.id)!;
  s2.setSettings(acc, { sens: 2.5, fov: 100 });
  s2.addStats(acc.id, { kills: 3, playSeconds: 60 });
  s2.ratings(acc).mm.elo = 1234;
  s2.touch([acc.id]);
  const item = await s2.grantItem(acc.id, 'weapon_skin', 'ak_redline', { wear: 0.07, seed: 661 });
  await s2.grantItem(fresh.account.id, 'agent_skin', 'agent_ghost');
  check(!!item && item.id > 0, 'предмет выдан и сразу записан');
  await s2.close();

  const s3 = await AccountStore.open(dir2, URL);
  const acc3 = s3.get(a.account.id)!;
  check(acc3.settings.sens === 2.5 && acc3.settings.fov === 100, 'настройки сохранились');
  check(acc3.stats?.kills === 10 && acc3.stats?.playSeconds === 60, 'статистика сохранилась (вместе со временем в игре)');
  check(s3.ratings(acc3).mm.elo === 1234, 'рейтинг сохранился');
  const inv = await s3.inventory(acc.id);
  check(inv.length === 1 && inv[0].defKey === 'ak_redline' && inv[0].attrs.seed === 661, 'скин принадлежит своему игроку и сохранился');
  check((await s3.inventory(fresh.account.id)).length === 1, 'у другого игрока — свой инвентарь');

  // 4. Удаление аккаунта убирает его сессии и предметы
  const del = await s3.deleteAccount(acc3, 'password123');
  check(del === null, 'аккаунт удалён');
  await s3.flush();
  const left = await raw.query('SELECT (SELECT count(*) FROM accounts WHERE id=$1) a, (SELECT count(*) FROM sessions WHERE account_id=$1) s, (SELECT count(*) FROM inventory_items WHERE account_id=$1) i', [acc.id]);
  check(left.rows[0].a === '0' && left.rows[0].s === '0' && left.rows[0].i === '0', 'в базе не осталось его сессий и предметов');
  const total = await raw.query('SELECT count(*) FROM accounts');
  check(total.rows[0].count === '2', 'остальные аккаунты на месте');
  const mig = await raw.query('SELECT id FROM schema_migrations ORDER BY id');
  check(mig.rows.map((r) => r.id).join(',') === '1,2', 'миграции записаны');
  await s3.close();
  await raw.end();
}

main()
  .catch((e) => {
    console.error(e);
    ok = false;
  })
  .finally(() => {
    console.log(ok ? '\nВсе проверки пройдены' : '\nЕсть ошибки');
    process.exit(ok ? 0 : 1);
  });
