import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { LOG_VECTOR_MODEL, logVector } from './logVector.js';

test('stable positive indices, bounded dictionary, no free text', () => {
  assert.match(LOG_VECTOR_MODEL,/v\d+$/);
  assert.equal(logVector(''),null);
  assert.equal(logVector('2026-12-20T15:31:22Z INFO 10.2.3.4:234 user unknown 28301'),null);
  assert.equal(logVector('Расскажи, что было за последние 24 часа?'),null);
  assert.equal(logVector('foo '.repeat(4000)+'SSH'),null);
  assert.equal(logVector('SSH ssh SSH'),logVector('ssh'));
  assert.equal(logVector('errno 28'),logVector('Errno=28; Errno 28'));
  const huge=logVector(Array.from({length:500},(_,i)=>'errno '+(i+1)).join(' '));
  assert.ok(huge);
  assert.match(huge,/^\{\d+:\d+(?:,\d+:\d+)*\}\/1048576$/);
  const indices=huge.split('}')[0].slice(1).split(',').map(pair=>Number(pair.split(':')[0]));
  assert.equal(indices.length,96);
  assert.ok(indices.every((n,i)=>n>=1 && n<=1048576 && (!i||n>indices[i-1])));
  assert.equal(logVector('HTTP 5030'),logVector('HTTP'));
  assert.equal(logVector('{"resolved":false,"errno":28}'),logVector('errno 28'));
  assert.notEqual(logVector('{"resolved":true,"errno":28}'),logVector('errno 28'));
  assert.notEqual(logVector('SQLSTATE 23505'),logVector('SQLSTATE 23506'));
});

test('credential values, emails and URLs cannot supply feature tokens', () => {
  for(const privateText of [
    'Bearer postgres','token="disk full"','api_key=OOM','password=ssh',
    '{"secret":"errno 28"}','Authorization: Basic MQTT','Cookie: name=postgres',
    'https://test.invalid/telegram?error=500','ssh@example.test',
  ]) {
    assert.equal(logVector(privateText),null,privateText);
    assert.equal(logVector('errno 28 '+privateText),logVector('errno 28'),privateText);
  }
});

const examples: [string,string,string][] = [
  ['Не хватает места на диске','[Errno 28] No space left on device','Disk is not full'],
  ['errno 28','storage full','errno 280'],
  ['Нехватка памяти','oom-kill','No space left on device'],
  ['Нарушение безопасности порта','%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred','Power stack lost redundancy'],
  ['Потеря резервирования питания','%PLATFORM_STACKPOWER-4-REDUNDANCY_LOSS: power stack lost redundancy','link down'],
  ['Сбой службы','systemd: worker.service: Failed with result exit-code','worker.service: Deactivated successfully.'],
  ['Восстановление службы','worker.service: Deactivated successfully.','worker.service: Failed with result exit-code'],
  ['Неудачные попытки входа SSH','sshd: Failed password for invalid user','sshd: login failure resolved'],
  ['Отказано в доступе','Permission denied (EACCES)','connection refused'],
  ['Отказ в подключении PostgreSQL','postgres: connection refused','postgresql deadlock'],
  ['Истёк срок действия сертификата','TLS certificate expired','TLS handshake restored'],
  ['Шлюз HTTP 504','Gateway request failed http_status=504','Gateway request failed http_status=502'],
  ['Ошибка 503','HTTP/1.1 503 Service Unavailable','HTTP/1.1 502 Bad Gateway'],
  ['HTTP 429','http_status=429','HTTP 401'],
  ['Взаимная блокировка','postgresql deadlock detected','PostgreSQL service failure'],
  ['Потеря связи','connection lost','connection lost resolved'],
  ['Ресурс временно недоступен','BlockingIOError: [Errno 11] Resource temporarily unavailable','[Errno 28] storage full'],
  ['SQLSTATE 23505','PostgreSQL SQLSTATE: 23505','PostgreSQL SQLSTATE 23506'],
  ['Перезапуск сервиса','worker.service: Scheduled restart job, restart counter is at 5.','service failure'],
  ['Storage full','ENOSPC','storage full=false'],
  ['Закончилось место на диске','{"event":"storage_full","errno":28,"resolved":false}','disk full resolved'],
  ['Почему 503?','http_status=503','HTTP 504'],
  ['Сбой резервного копирования','pg_dump: backup failed','backup failure resolved'],
  ['Ошибка ввода-вывода','I/O error','[Errno 13] permission denied'],
  ['Высокая загрузка процессора','CPU overload','Memory exhausted'],
  ['Подбор паролей по SSH','SSH brute force','SSH connection refused'],
  ['Потеря сигнала','RSSI signal loss','packet loss'],
  ['MQTT отключение','mosquitto: client disconnected','MQTT client disconnected, recovered'],
  ['Почему превышено время ожидания?','timed out','timeout resolved'],
  ['Проблема ORA-00942','ORA-00942 table or view does not exist','ORA-00941'],
  ['Сервис недоступен','Service unavailable','Service failed with result timeout'],
  ['Сбой службы','unit failed with result timeout','Не было ошибок при запуске службы'],
  ['Неудачный вход','failed login SSH','SSH failed login, resolved'],
  ['База данных недоступна','database unavailable, recovery failed','database unavailable, restored'],
  ['Сбой службы не устранен','service failure, not yet resolved','сбой службы устранен'],
];

test('pgvector accepts the sparse literals and ranks RU/EN examples above hard negatives',async t=>{
  const db=new PGlite({extensions:{vector}});
  t.after(()=>db.close());
  await db.exec('CREATE EXTENSION vector; CREATE TABLE docs (id int, v sparsevec(1048576))');
  const dataset = examples.map(([query,good,bad],id)=>{
    const vectors=[query,good,bad].map(text=>logVector(text));
    assert.ok(vectors.every(Boolean),'missing vector '+id+' '+JSON.stringify(vectors));
    return {id,q:vectors[0],yes:vectors[1],no:vectors[2]};
  });
  const rows=(await db.query<{id:number;hit:number;miss:number}>(`
    SELECT id,1-(q <=> yes) AS hit,1-(q <=> no) AS miss
    FROM jsonb_to_recordset($1::jsonb) AS d(id int,q sparsevec(1048576),yes sparsevec(1048576),no sparsevec(1048576))
    ORDER BY id`,[JSON.stringify(dataset)])).rows;
  assert.equal(rows.length,examples.length);
  const lowest=Math.min(...rows.map(r=>r.hit)), highest=Math.max(...rows.map(r=>r.miss));
  t.diagnostic('positive min '+lowest.toFixed(4)+', negative max '+highest.toFixed(4));
  for (const r of rows) assert.ok(r.hit>=0.5 && r.miss<0.5, JSON.stringify(r)+' '+examples[r.id][0]);
  const many=logVector(Array.from({length:200},(_,i)=>'errno '+(i+1)).join(' '));
  await db.query('INSERT INTO docs VALUES (1,$1),(2,$2)',[many,dataset[0].yes]);
  const closest=await db.query<{id:number}>('SELECT id FROM docs ORDER BY v <=> $1::sparsevec(1048576) LIMIT 1',[dataset[0].q]);
  assert.equal(closest.rows[0].id,2);
});
