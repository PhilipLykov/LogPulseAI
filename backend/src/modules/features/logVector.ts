// Local retrieval features, not a severity score. Persisted coordinates are
// versioned: bump this key when changing the dictionary, weights or polarity.
export const LOG_VECTOR_MODEL = 'lp-sparse-v1';

// A closed vocabulary avoids indexing arbitrary names, identifiers and words
// from private messages. Distinct dimensions for failures and recoveries let
// a mixed summary retain both kinds of evidence without cancelling either.
const topics: Array<[number, number, RegExp]> = [
  [1, 9, /\b(?:enospc|no space left|out of disk space|(?:disk|storage|volume) (?:is )?full)\b|(?:нет|мало|не хватает|недостаточно|закончилось|кончилось|исчерпано|нехватка) (?:свободного )?(?:мест[ао]|дискового пространства)|(?:диск|хранилищ|раздел)[а-я]* (?:был[а-я]* )?(?:заполн|переполн)|(?:переполн|заполн)[а-я]* (?:диск|хранилищ)/],
  [2, 9, /\b(?:out of memory|oom|oomkill\w*|enomem|memory exhausted)\b|нехватк[а-я]* памяти|(?:не хватает|недостаточно|закончилась|исчерпана) (?:оперативной )?памяти|убит[а-я]* по памяти/],
  [3, 9, /\b(?:psecure violation|port security|security violation occurred)\b|(?:нарушени|защит|безопасност)[а-я]* (?:безопасности )?порт|(?:заблокирован|блокировк)[а-я]* (?:mac |мак )?(?:адрес|порт)/],
  [4, 9, /\b(?:stackpower|power stack|redundancy loss|power supply failed)\b|(?:потер|отказ|сбо)[а-я]* (?:резервировани[а-я]* |блока )?питани|резервировани[а-я]* питани/],
  [5, 8, /\b(?:failed (?:with result|to start)|main process exited|service (?:failed|failure|down|crash\w*)|exit code)\b|(?:падени|сбо|отказ|ошибк|остановк)[а-я]* (?:при )?(?:запуск[а-я]* )?(?:служб|сервис)|(?:служб|сервис)[а-я]* (?:упал|отказ|завершил[а-я]* с ошиб|не (?:запу|старт))|не удалось запустить/],
  [6, 7, /\b(?:restart(?:ed|ing|s)?|restart counter|crashloopbackoff)\b|перезапуск|рестарт|перезапущ/],
  [7, 8, /\b(?:failed (?:password|login|authentication)|authentication fail\w*|login fail\w*|invalid user|invalid credentials|access denied|brute force|unauthorized)\b|неудачн[а-я]* (?:попыт[а-я]* )?(?:вход|авторизац)|ошибк[а-я]* (?:вход|аутентификац|авторизац)|подбор[а-я]* парол|несанкционированн[а-я]* (?:вход|доступ)/],
  [8, 8, /\b(?:permission denied|eacces|insufficient privileges)\b|отказ(?:ано)? в доступе|недостаточно прав/],
  [9, 8, /\b(?:connection refused|econnrefused|could not connect|connection failed)\b|(?:отказ|ошибк)[а-я]* (?:в )?(?:подключен|соединен)|не удалос[ья] (?:подключиться|соединиться)/],
  [10, 7, /\b(?:timed? out|timeout|etimedout)\b|тайм ?аут|превышен[а-я]* (?:лимит )?врем[яе][а-я]* ожидания|истек[а-я]* врем[яе][а-я]* ожидания/],
  [11, 8, /\b(?:certificate (?:has )?expired|certificate verify failed|expired certificate|tls handshake failed)\b|сертификат[а-я]* (?:истек|просроч)|(?:истек|просроч)[а-я]* (?:срок действия )?сертификат/],
  [12, 8, /\b(?:link down|lost carrier|packet loss|network unreachable|network is unreachable|connection lost)\b|потер[а-я]* (?:связ|пакет|соединени)|обрыв[а-я]* (?:связ|соединени)|сеть недоступн/],
  [13, 8, /\b(?:deadlock|lock wait)\b|взаимн[а-я]* блокировк|дедлок/],
  [14, 8, /\b(?:resource temporarily unavailable|eagain|blockingioerror)\b|ресурс временно недоступен/],
  [15, 8, /\b(?:rate limit\w*|too many requests|insufficient quota|quota exceeded)\b|слишком много запросов|исчерпан[а-я]* (?:лимит|квот)/],
  [16, 7, /\b(?:bad gateway|gateway request failed|gateway timeout)\b|(?:ошибк|сбо|таймаут)[а-я]* шлюз/],
  [17, 8, /\b(?:read only file system|erofs)\b|файлов[а-я]* систем[а-я]* (?:доступна )?только для чтения/],
  [18, 7, /\b(?:disconnected|disconnect|broken pipe|connection reset|econnreset)\b|разрыв[а-я]* (?:связ|соединени)|отключен/],
  [19, 8, /\b(?:service unavailable|unavailable service)\b|(?:сервис|служб)[а-я]* (?:временно )?недоступ/],
  [20, 5, /\b(?:service|systemd|unit)\b|служб|сервис/],
  [21, 5, /\b(?:postgresql|postgres|pgsql)\b|постгрес/],
  [22, 5, /\b(?:ssh|sshd)\b/],
  [23, 5, /\b(?:mqtt|mosquitto)\b/],
  [24, 4, /\b(?:tls|ssl|certificate)\b|сертификат/],
  [25, 4, /\b(?:disk|storage|filesystem|volume)\b|диск|хранилищ/],
  [26, 4, /\b(?:memory|ram)\b|памят/],
  [27, 5, /\b(?:telegram|alerting|notification)\b|телеграм|оповещен|уведомлен/],
  [28, 5, /\b(?:gateway|nginx|proxy)\b|шлюз|прокси/],
  [29, 5, /\b(?:cisco|switch)\b|коммутатор/],
  [30, 5, /\b(?:docker|container)\b|контейнер/],
  [31, 5, /\b(?:dns|nxdomain)\b|разрешени[а-я]* имен/],
  [32, 4, /\b(?:http|https)\b/],
  [33, 6, /\b(?:rssi|signal loss)\b|потер[а-я]* сигнал/],
  [34, 8, /\b(?:backup failed|failed to back up|backup failure)\b|(?:ошибк|сбо|отказ)[а-я]* (?:резервного копировани|бэкап)/],
  [35, 7, /\b(?:high cpu|cpu overload|cpu usage high)\b|(?:высок[а-я]* (?:нагрузк|загрузк)[а-я]* (?:на )?|перегрузк[а-я]* )(?:cpu|процессор)/],
  [36, 7, /\b(?:i\/o error|eio|disk failure)\b|ошибк[а-я]* (?:диска|ввода вывода)/],
  [37, 5, /\b(?:backup|pg_dump)\b|резервн[а-я]* копи|бэкап/],
  [38, 8, /\b(?:brute force|password guessing)\b|подбор[а-я]* парол/],
  [39, 8, /\b(?:database (?:is )?(?:unavailable|down)|database connection failed)\b|баз[а-я]* данных (?:временно )?недоступ|недоступн[а-я]* баз[а-я]* данных/],
];

const negated = /\b(?:not (?:an? )?(?:failure|failed|full|down|error)|no (?:signs? of |known )?(?:(?:service|login|authentication|ssh|security) )?(?:errors?|issues?|failures?|violations?)|no evidence of|without (?:errors?|failures?)|false (?:positive|alarm)|simulated|dry run|test mode)\b|(?:нет|без|не было|не обнаружено) (?:ошиб|сбо|отказ|нарушен)|(?:ошиб|сбо|отказ|нарушен)[а-я]* (?:нет|не было|не обнаруж)|не (?:переполн|заполн|упал)|ложн[а-я]* (?:тревог|срабатыван)/;
const recovered = /\b(?:recovered|recovery|resolved|restored|cleared|deactivated successfully|finished|healthy|back online|no longer|retry succeeded)\b|восстанов|устранен|исправлен|снова доступ|успешно заверш/;

// Remove credentials before interpreting even a known code within their value.
// Input is already privacy-filtered by the caller. No free-text feature hashes.
function clean(text: string) {
  return text.slice(0, 8192).toLowerCase().replace(/ё/g,'е')
    .replace(/\b(?:https?|ftp):\/\/[^\s]+|\S{1,128}@[\w.-]+/g,' ')
    .replace(/\b(?:authorization|cookie|set-cookie)["']?\s*[:=][^\r\n;]*/g,' ')
    .replace(/\b(?:bearer|basic)\s+\S+|(?:password|passwd|token|secret|api[_-]?key|пароль)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/g,' ')
    .replace(/\b(?:[0-9a-f]{8,}|[a-z0-9]{36,})\b/g,' ')
    .replace(/\b(?:resolved|recovered|restored|cleared|healthy|simulated)["']?\s*[:=]\s*["']?(?:false|off|no|0)\b/g,' ')
    .replace(/[_-]+/g,' ').replace(/[ \t]+/g,' ');
}

export function logVector(text: string): string | null {
  if (!text) return null;
  const weights = new Map<number,number>();
  for (const clause of clean(text).split(/[!?;\r\n]+|\.(?=\s)|\s+(?:but|однако|но)\s+/, 48)) {
    if (!clause.trim()) continue;
    const state = negated.test(clause) || /\b(?:full|failed|violation)["']?\s*[:=]\s*(?:false|0)\b/.test(clause) ? 2
      : recovered.test(clause) && !/не (?:восстанов|устранен|исправлен)|\b(?:not (?:yet )?(?:resolved|recovered|restored|cleared|healthy)|recovery failed)\b/.test(clause) ? 1 : 0;
    const add = (id:number,weight:number) => {
      const index = state * 262144 + id;
      weights.set(index,Math.max(weights.get(index) ?? 0,weight));
    };
    for (const [id,w,re] of topics) if (re.test(clause)) add(id,w);
    for (const m of clause.matchAll(/\b(?:errno|error errno)["']?[\s:=#"]{1,8}([1-9]\d{0,2})\b/g)) {
      const n=Number(m[1]);
      add(2000+n,9);
      if (n===28) add(1,9);
      if (n===11) add(14,8);
      if (n===13) add(8,8);
      if (n===12) add(2,9);
    }
    for (const m of clause.matchAll(/(?:\b(?:http(?:\/[12](?:\.[01])?)?(?: status)?|status(?: ?code)?|error)|(?:почему|код|ошибк)[а-я]*)["']?[\s:=#"]{1,8}([45]\d\d)\b|^\s*([45]\d\d)\s*$/g)) {
      const n=Number(m[1]??m[2]);
      add(1000+n,12);
      if (n===503) add(19,8);
      if (n===502||n===504) add(16,7);
      if (n===504) add(10,7);
      if (n===429) add(15,8);
    }
    for (const m of clause.matchAll(/\b(sqlstate|ora)[ :=#]{1,8}(\d{5})\b/g)) {
      add((m[1]==='ora'?120000:10000)+Number(m[2]),12);
    }
    if (/\bpsecure violation\b/.test(clause)) add(501,6);
    if (/\bstackpower 4 redundancy loss\b/.test(clause)) add(502,6);
  }
  if (!weights.size) return null;
  const selected=[...weights].sort(([i,a],[j,b])=>b-a || i-j).slice(0,96).sort(([i],[j])=>i-j);
  return '{'+selected.map(([i,w])=>i+':'+w).join(',')+'}/1048576';
}
