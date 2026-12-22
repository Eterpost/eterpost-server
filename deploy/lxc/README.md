# Развёртывание в LXC-контейнере (без docker)

Задание на установку mail-server, subscription-facade и mail-sorter в один
LXC-контейнер (или ВМ) с ALT Linux. Docker не нужен: проекты — обычные
приложения Node.js, работают как службы systemd, веб-интерфейс и страницы
подписки отдаёт nginx.

```
                 nginx :80
   внутренняя сеть ──> mailing.<домен>   ── /api ──> mail-server 127.0.0.1:8000 ──> Redis 127.0.0.1:6379
   интернет ─────────> subscribe.<домен> ── /subscribe, /unsubscribe, /t/ ──> subscription-facade 127.0.0.1:8001
                                   mail-server, mail-sorter ── SMTP 587 ──> почтовый сервер организации ──> получатели
   systemd-таймер (раз в 5 мин) ──> mail-sorter ── IMAP ──> ящик noreply@ (тот же почтовый сервер)
```

## 1. Контейнер

- ALT Linux p11 (или Sisyphus): нужны пакеты `node` ≥ 22.23, `npm`, `redis`,
  `nginx`, `git` — в p11 все есть.
- Почта уходит через почтовый сервер организации, локальный MTA не нужен: так
  письма не копятся незаметно в очереди внутри контейнера, а объём исходящей
  почты виден в одном месте.
- 2 vCPU, 2 ГБ памяти (сборка клиента webpack'ом; в работе хватает 512 МБ),
  10 ГБ диска.
- Обычный непривилегированный контейнер, вложенная виртуализация не нужна.
- Доступ в интернет при установке: пакеты ALT, npm-реестр, GitHub (или GitLab
  eterfund через `REPO_BASE`).
- Входящие соединения — только на 80 (и 443, если HTTPS завершается здесь).

## 2. Исходные данные (заполнить до установки)

| Что | Пример | Куда |
|---|---|---|
| Имя для веб-интерфейса (внутреннее) | `mailing.office.example` | `server_name` первого блока в nginx-конфиге |
| Подсети, из которых доступен интерфейс | `10.0.0.0/8` | `allow` в nginx-конфиге (второй рубеж: доступ к API — по ключам, см. [«Ключи API»](#ключи-api)) |
| Публичное имя страниц подписки | `subscribe.example.com` | `server_name` второго блока; `server.subscription.url` в `mail-server.json` (ссылка в письме подтверждения); `server.tracking.url` (отслеживание открытий и переходов, если нужно); ссылки отписки в тексте рассылок |
| Адрес отправителя рассылок | `noreply@example.com` | `server.mail.from` в `mail-server.json`, `mailer.from` в `mail-sorter.json` |
| Домен для `List-Id` | `example.com` | `server.mail.listIdDomain` |
| Почтовый сервер для отправки | `mail.example.com:587` (STARTTLS), логин и пароль, если нужны | `server.smtp` в `mail-server.json` и `mailer` в `mail-sorter.json`, пароль — `SMTP_PASSWORD` в `mail-server.env` и `mail-sorter.env` |
| Имя контейнера для EHLO (полное) | `mailing.example.com` | `server.smtp.name`, `mailer.name` |
| Адрес для кнопки «Отписаться» в почтовых программах | `<mailto:noreply@example.com?subject=unsubscribe>` | `server.mail.listUnsubscribe` (mail-sorter разбирает такие письма) |
| IMAP-ящик для ответов (тот же `noreply@`) | `imap.example.com:993`, логин, пароль | `imapConnection` в `mail-sorter.json`, пароль — `IMAP_PASSWORD` в `mail-sorter.env` |
| Куда пересылать письма от людей | `support@example.com` | `forwardTo` в `mail-sorter.json` |
| Сервис картинок для редактора (если есть) | `https://images.example.com` | `client.imageServiceUrl` в `mail-server.json` |
| HTTPS для страниц подписки | внешний обратный прокси или сертификат здесь | nginx; на внешнем прокси нужны те же пути, что в публичном блоке: `/subscribe`, `/unsubscribe` и `/t/` (отслеживание), иначе снаружи они отвечают 404 |

## 3. Установка

```
# в контейнере, от root
# пакеты ставит epm (пакет eepm) — одинаково с apt и с dnf
epm install --auto git
git clone https://github.com/Eterpost/eterpost-server.git /root/mail-server
cd /root/mail-server/deploy/lxc
./install.sh --no-start
```

Скрипт ставит пакеты, создаёт пользователей `mailing` (от него работают службы)
и `mailing-build` (владелец кода, от него идёт сборка), кладёт примеры
конфигурации в `/etc/eterfund-mail/`, собирает три проекта через `update.sh`
(см. [раздел 5](#5-обновление-и-откат)), устанавливает юниты systemd и сайт
nginx, включает журнал AOF в Redis.

Затем:

1. Заполнить `/etc/eterfund-mail/mail-server.json`, `mail-server.env`,
   `mail-sorter.json`, `mail-sorter.env` (значения из таблицы выше; описание
   параметров — в README проектов). Если почтовый сервер принимает письма без
   авторизации, убрать `auth` из обоих конфигов.
2. Поправить `server_name` и `allow` в
   `/etc/nginx/sites-available.d/eterfund-mail.conf`.
3. На почтовом сервере: разрешить контейнеру отправку (доверенная сеть или
   авторизация SMTP) с адреса `noreply@`; SPF и DKIM для домена отправителя
   настраиваются там же. Сервер, который проверяет получателей сразу
   (`reject_unverified_recipient`), отказывает несуществующим адресам на
   `RCPT TO`: mail-server записывает такой отказ в ошибки доставки адреса и
   продолжает рассылку.
4. При необходимости поправить шаблоны: письмо подтверждения подписки
   `/etc/eterfund-mail/templates/confirm-subscription.hbs` (ссылку
   `{{confirmUrl}}` сервер строит из `server.subscription.url`) и страницы
   `/etc/eterfund-mail/templates/subscription-facade/*.hbs`.
5. Пересобрать mail-server: значения `client.*` встраиваются в клиент при
   сборке. Затем запустить службы:

   ```
   ./update.sh --no-restart mail-server
   ./install.sh
   ```

Другая ветка или тег: `REF=v1.0 ./install.sh`; установка из GitLab eterfund:
`REPO_BASE=git@gitlab.eterfund.ru:eterfund ./install.sh` (нужен SSH-ключ).
`install.sh` настраивает систему (пакеты, Redis, nginx), поэтому для
обновлений его не запускают — для них есть `update.sh`.

## 4. Проверка

```
systemctl status mail-server subscription-facade mail-sorter.timer
curl -s -H 'Host: mailing.office.example' http://127.0.0.1/api/mailings     # {"success":true,...}
curl -s -H 'Host: subscribe.example.com' 'http://127.0.0.1/subscribe?mailingId=1&email=a@b.c&code=x' | grep Ошибка
ss -ltn | grep -E ':(8000|8001|6379) '     # только 127.0.0.1
```

- В веб-интерфейсе создать рассылку на свой адрес, нажать «Отправить пробное
  письмо», затем запустить; письмо должно прийти с заголовком `List-Id`.
- mail-sorter: в `mail-sorter.json` сначала стоит `"readonly": true` — ничего не
  меняется. Запустить вручную и посмотреть журнал:

  ```
  systemctl start mail-sorter && journalctl -u mail-sorter -n 50
  ```

  Если письма классифицируются правильно, поставить `"readonly": false`.

## 5. Обновление и откат

```
cd /root/mail-server && git pull        # свежие deploy/lxc/*.sh
deploy/lxc/update.sh all                # все три проекта до master
deploy/lxc/update.sh mail-server v1.2   # один проект, ветка, тег или коммит
deploy/lxc/update.sh --list             # релизы, * — текущий
deploy/lxc/update.sh --rollback mail-server   # на предыдущий релиз, без сборки
```

Как устроено:

```
/opt/eterfund-mail/                         root 755
  mail-server -> releases/mail-server/20261030-184500-e5cee89a1b   ссылка, её меняет только root
  releases/mail-server/<дата>-<коммит>/     mailing-build, 755/644: код, node_modules, сборка
      config.json -> /etc/eterfund-mail/mail-server.json
      templates/confirm-subscription.hbs -> /etc/eterfund-mail/templates/...
      REVISION                               полный хеш коммита
/var/lib/eterfund-mail-build/               HOME mailing-build: git-зеркала (repos/), кэш npm
```

- Службы работают от `mailing`, который код только читает: он не владеет ни
  релизами, ни `/opt/eterfund-mail`, поэтому не может ни изменить код, ни
  переключить ссылку.
- Сборка идёт от `mailing-build`, не от root: `npm ci` (с `--ignore-scripts`),
  `tsc` и webpack исполняют код зависимостей. `mailing-build` не читает
  `/etc/eterfund-mail`; для сборки клиента ему передаётся только раздел `client`
  из `mail-server.json`.
- Релиз собирается в `<имя>.tmp` рядом с работающим кодом; если сборка не
  удалась, каталог удаляется, ссылка и службы не меняются. Готовый релиз
  подключается атомарным переименованием ссылки, затем перезапускается только
  служба этого проекта (`systemctl try-restart`; mail-sorter не перезапускается —
  следующий запуск по таймеру возьмёт новый релиз).
- Пути в юнитах и в nginx (`/opt/eterfund-mail/<проект>`) остаются прежними —
  это ссылка на текущий релиз.
- Хранятся 3 последних релиза (`KEEP=5 update.sh ...` — больше), текущий не
  удаляется.
- `update.sh` не трогает пакеты, Redis, nginx и `/etc/eterfund-mail`.
  Службы перезапускаются `systemctl restart`, если они включены; невключённая
  служба пропускается с подсказкой.
  Новые шаблоны из примеров создаёт `install.sh`; юниты systemd тоже обновляет
  он (`update.sh` их не меняет). Если в новой версии появился шаблон, которого
  нет в `/etc/eterfund-mail/templates/`, `update.sh` его не подключает и пишет
  `NOTE: no ...`: скопируйте пример по указанному пути и запустите `update.sh`
  ещё раз.

Выполняющиеся рассылки при перезапуске mail-server не теряются. Перед
перезапуском `update.sh` запоминает рассылки в состоянии RUNNING
(`GET /mailings`); после перезапуска те из них, что оказались на паузе,
запускает снова (`PUT /mailings/<id> {"state": 2}`) и продолжает с того же
получателя. Это нужно для версий mail-server до «Resume mailings after a server
restart» (и при откате на них): они при запуске переводят все рассылки в паузу.
Новые версии продолжают рассылки сами, и `update.sh` только сообщает об этом.
Письмо, которое отправлялось в момент перезапуска, может уйти этому получателю
повторно.

### Переход со старой схемы

Установки до появления `update.sh` (клоны в `/opt/eterfund-mail/<проект>`,
владелец `mailing`) переводятся один раз:

```
cd /root/mail-server && git pull
deploy/lxc/migrate.sh        # mailing-build, права, клоны -> первые релизы
deploy/lxc/update.sh all     # собрать новые релизы и перезапустить службы
deploy/lxc/update.sh --list
```

`migrate.sh` создаёт `mailing-build` и `/var/lib/eterfund-mail-build`, отдаёт
`/opt/eterfund-mail` root, удаляет кэш `/opt/eterfund-mail/.npm` и переносит
каждый клон в `releases/<проект>/00000000-000000-<коммит>` (владелец
`mailing-build`), оставляя на старом месте ссылку. Службы при этом не
перезапускаются и работают дальше; на перенесённый релиз можно откатиться
(`update.sh --rollback <проект>`). Конфигурация и nginx не меняются.
Повторный запуск ничего не делает. В конце скрипт проверяет, что `mailing` не
может писать в код, и предупреждает, если может.

Проверка после перехода:

```
ls -l /opt/eterfund-mail                      # ссылки на releases/..., владелец root
runuser -u mailing -- touch /opt/eterfund-mail/mail-server/x   # Permission denied
systemctl status mail-server subscription-facade mail-sorter.timer
curl -s http://127.0.0.1:8000/mailings | head -c 100
systemctl start mail-sorter && journalctl -u mail-sorter -n 20
```

### Переход с локального postfix

Установки, где mail-server и mail-sorter отправляли почту через postfix в
контейнере (`127.0.0.1:25`):

1. Создать `/etc/eterfund-mail/mail-server.env` (пример —
   `deploy/lxc/config/mail-server.env`, права `640`, группа `mailing`) и
   дописать `SMTP_PASSWORD` в `mail-sorter.env`, если серверу нужна авторизация.
2. В `mail-server.json` указать в `server.smtp` почтовый сервер организации,
   `name`, при необходимости `auth`; добавить `server.subscription.url` и
   `server.mail.listUnsubscribe`. В `mail-sorter.json` — то же в `mailer`.
3. Заменить шаблон письма подтверждения новым примером (ссылка теперь
   `{{confirmUrl}}`) и обновить юнит, чтобы он читал `mail-server.env`:

   ```
   install -m 644 deploy/lxc/systemd/mail-server.service /etc/systemd/system/
   systemctl daemon-reload && systemctl restart mail-server
   ```

4. Когда очередь postfix опустеет (`mailq`), его можно остановить:
   `systemctl disable --now postfix`.

### Ключи API

Каждый, кто обращается к API mail-server, передаёт свой ключ
(`Authorization: Bearer <ключ>`), описание — в README mail-server, раздел
«API keys». Ключи хранятся в Redis (только sha256), управляются на сервере от
root:

```
cd /opt/eterfund-mail/mail-server
node server/dist/src/apiKeysCli.js add subscription-facade   # ключ выводится один раз
node server/dist/src/apiKeysCli.js list                      # имя, тип, создан, последнее использование
node server/dist/src/apiKeysCli.js revoke site-example
```

Включение (и переход для установок, где API был открыт по адресу):

1. При `"auth": {"required": false}` в `mail-server.json` (так в примере)
   запросы без ключа проходят, а сервер пишет в журнал
   `Request without API key: <адрес> <метод> <путь>`.
2. Выдать ключи:
   - subscription-facade — `add subscription-facade`, ключ в `apiKey` в
     `subscription-facade.json`, `systemctl restart subscription-facade`;
   - mail-sorter — `add mail-sorter`, ключ в `MAIL_SERVER_API_KEY` в
     `mail-sorter.env` (в `mail-sorter.json` уже стоит
     `"apiKey": "%{MAIL_SERVER_API_KEY}"`; в старом конфиге — дописать в
     `database.options`), применится при следующем запуске по таймеру;
   - фронту, через который в веб-интерфейс входят люди, — ключ прокси
     `add front-<имя> --proxy`. Фронт добавляет его к каждому запросу и
     передаёт имя вошедшего пользователя, заменяя одноимённые заголовки клиента:

     ```
     proxy_set_header Authorization "Bearer <ключ>";
     proxy_set_header X-Remote-User $remote_user;
     ```

     Без такого фронта то же можно сделать в nginx контейнера (пример — в
     комментарии в `eterfund-mail.conf`), если вход проверяется там;
   - сайтам и скриптам — по ключу на каждого (`add site-<имя>`).
3. Убедиться по журналу (`journalctl -u mail-server | grep 'without API key'`),
   что запросов без ключа больше нет, и в `list` у всех ключей есть последнее
   использование.
4. Поставить `"auth": {"required": true}` и `systemctl restart mail-server`.
   Теперь без ключа API отвечает `401`; открыты только `/openapi.json` и
   `/docs/` (в Swagger UI ключ вводится кнопкой Authorize). Ограничение `allow`
   в nginx можно оставить вторым рубежом.

Изменяющие запросы mail-server пишет в журнал с именем ключа и пользователя:
`PUT /mailings/5 by ivan via front-intfront from 10.0.0.7: state=running`.

### Переход на пространства рассылок

Рассылки делятся на пространства, ключи получают роли (описание — в README
mail-server, раздел «Mailing spaces»). Обновление не ломает работающую
установку: рассылки без пространства попадают в `default`, ключи без роли
работают как раньше, а пока ни у одного пространства нет участников,
пользователь ключа прокси видит `default`. Порядок важен: mail-sorter
обновляется раньше, чем в адрес отписки добавляется `{id}`. Порядок перехода:

0. Перечислить администраторов, которые видят все пространства, в
   `server.auth.admins` в `mail-server.json` (читается при запуске: если
   добавили после обновления, перезапустить mail-server).
1. Обновить mail-server (`update.sh`). При первом запуске все рассылки
   переносятся в `default` (в журнале — сколько).
2. Завести пространства и участников (логины — те, что фронт передаёт в
   `X-Remote-User`), при необходимости адрес отправителя пространства.

   Сначала создать пространство `default`, где лежат существующие рассылки, и
   добавить в него всех, кто сейчас работает с веб-интерфейсом
   (`add-member default <логин>`), и только потом заводить участников других
   пространств: пока участников нет нигде, все пользователи видят `default`, но
   с первым же участником включается проверка, и тот, кого нет ни в одном
   пространстве, перестанет видеть существующие рассылки.

   ```
   cd /opt/eterfund-mail/mail-server
   node server/dist/src/spacesCli.js add default --title "Общее"
   node server/dist/src/spacesCli.js add-member default lav
   node server/dist/src/spacesCli.js add sales --title "Продажи" --from "Sales <sales@example.com>"
   node server/dist/src/spacesCli.js add-member sales ivan
   node server/dist/src/spacesCli.js list
   ```

   Существующие рассылки лежат в `default`: добавьте в него участников,
   которые с ними работают.
3. Назначить роли ключам (`list` показывает текущие):

   ```
   node server/dist/src/apiKeysCli.js set-role mail-sorter --system
   node server/dist/src/apiKeysCli.js set-role subscription-facade --system
   node server/dist/src/spacesCli.js move 7 sales    # рассылки сайта: все его номера
   node server/dist/src/apiKeysCli.js set-role site-example --space sales
   ```

   Ключ пространства видит только рассылки своего пространства, а существующие
   рассылки лежат в `default`. Поэтому сначала перенесите рассылки сайта
   (`spaces move <номер> sales`, по одной; номера — в веб-интерфейсе), и только
   потом назначайте ключу `--space sales`. Иначе сайт получит `404` на свои
   рассылки, в том числе на долгоживущие рассылки подписки. Ключ фронта
   остаётся `--proxy`. Сами ключи не меняются, перенастраивать
   клиентов не нужно.
4. Обновить mail-sorter (`update.sh`). Новый mail-sorter узнаёт оба вида
   адреса отписки — `unsubscribe` и `unsubscribe-<номер>` — и номер рассылки
   передаёт в mail-server, поэтому письма, уже отправленные со старым
   адресом, отписываются по-прежнему.
5. Только после этого добавить `{id}` в `server.mail.listUnsubscribe` в
   `mail-server.json`: `<mailto:noreply+unsubscribe-{id}@example.com>`, и
   перезапустить mail-server. Старый mail-sorter распознаёт только точное
   слово `unsubscribe` после `+`, поэтому при включённом `{id}` отписки из
   новых писем он молча не обработает. По той же причине после включения
   `{id}` mail-sorter нельзя откатывать на старую версию: проблема вернётся.
   Письма, отправленные без номера, отписывают из всех пространств, как раньше.
6. Убедиться по журналу, что не осталось ни ключей без роли, ни запросов без
   ключа: `journalctl -u mail-server | grep -e 'has no role' -e 'Request without API key'`
   — после последнего перезапуска пусто (предупреждение о ключе без роли
   пишется не чаще раза в 10 минут на ключ). Затем поставить
   `"auth": {"required": true}` и перезапустить mail-server: изоляция
   пространств действует, только когда ключ обязателен и нет ключей без роли —
   запрос без ключа и старый ключ видят все пространства.

Откат: перед тем как вернуть старый mail-server, уберите `{id}` из
`server.mail.listUnsubscribe` и перезапустите службу: старая версия не
подставляет номер и отправила бы в письмо буквальное `{id}`.

### Переход на вложения рассылок

Файлы вложений лежат в `/var/lib/eterfund-mail/attachments`: каталог создаёт
systemd (`StateDirectory=eterfund-mail` в юните mail-server), иначе при
`ProtectSystem=strict` писать на диск нельзя. `update.sh` юниты не меняет,
поэтому до обновления mail-server:

1. Обновить юнит:

   ```
   install -m 644 deploy/lxc/systemd/mail-server.service /etc/systemd/system/
   systemctl daemon-reload
   ```

2. Добавить в `/etc/eterfund-mail/mail-server.json` (сохранив копию
   `mail-server.json.bak-<дата>`):

   ```
   "attachments": { "dir": "/var/lib/eterfund-mail/attachments" }
   ```

   в раздел `server`. Без него сервер возьмёт `data/attachments` в каталоге
   релиза, недоступном для записи: вложения будут выключены (503), в журнале —
   `Attachment directory ... is not writable`.
3. Обновить mail-server (`update.sh`).

Размер загрузки ограничивает и nginx: `client_max_body_size` в `location /api/`
(в примере — 50m) должен быть не меньше `server.attachments.maxSize`.

### Картинки в письмах (ipfs-images)

Картинки, вставленные в редакторе рассылки, хранит
[ipfs-images](https://github.com/Eterpost/ipfs-images): служба `ipfs-images` на
`127.0.0.1:8002`, файлы в `/var/lib/eterfund-mail/images`, метаданные в том же
Redis (ключи `IMAGES_*`). Редактор загружает картинку через веб-интерфейс
(`/images/` во внутреннем сервере nginx), а в письмо вставляет публичный адрес
`client.imagePublicUrl` (`https://<имя страниц подписки>/images/dl/...`).

Превью (`/images/dl/thumb/...`) делает sharp из пакета ALT `node-sharp`
(`/usr/lib/node_modules/sharp`, собран с системной libvips): готовые сборки
sharp из npm не ставятся. Без пакета превью отключены и отдаётся исходная
картинка; в журнале службы — «sharp is not installed».

Подключение на работающей установке:

1. Конфиг: `install -m 640 -g mailing deploy/lxc/config/ipfs-images.json
   /etc/eterfund-mail/` (порт, каталог, `headers.origin` — адрес веб-интерфейса).
2. Юнит: `install -m 644 deploy/lxc/systemd/ipfs-images.service
   /etc/systemd/system/ && systemctl daemon-reload && systemctl enable ipfs-images`.
3. nginx: в сервер веб-интерфейса — `location /images/`, в сервер страниц
   подписки — только `location /images/dl/` (см. `deploy/lxc/nginx/eterfund-mail.conf`);
   `nginx -t && systemctl reload nginx`. Если страницы подписки открыты наружу
   через отдельный фронт, путь `/images/dl/` нужно добавить и там.
4. `update.sh ipfs-images` — сборка и запуск службы (включённая служба
   запускается и при первой выкладке; без юнита `update.sh` только собирает
   релиз и напоминает установить юнит).
5. В `/etc/eterfund-mail/mail-server.json` — `client.imagePublicUrl`, затем
   `update.sh mail-server` (значения `client.*` встраиваются при сборке).

Проверка: `curl -sI https://<имя страниц подписки>/images/dl/<id>/x.png` — 200
с `X-Content-Type-Options: nosniff`, а `POST .../images/ul` снаружи — 404.

## 6. Эксплуатация

- Журналы: `journalctl -u mail-server`, `-u subscription-facade`, `-u mail-sorter`, `-u ipfs-images`.
- Резервное копирование: данные рассылок — в Redis, `/var/lib/redis/`
  (AOF и RDB), файлы вложений и картинок — в `/var/lib/eterfund-mail/`; плюс
  `/etc/eterfund-mail/`.
- Расписание mail-sorter: `systemctl edit mail-sorter.timer` (`OnCalendar=`).

## 7. Безопасность

- Доступ к API mail-server — по ключам ([«Ключи API»](#ключи-api)), пока не
  включён `server.auth.required` — без проверки. Наружу открыты только
  `/subscribe` и `/unsubscribe` на публичном имени; веб-интерфейс ограничен
  `allow` в nginx, mail-server, subscription-facade и Redis слушают только
  127.0.0.1.
- Заголовку `X-Remote-User` (кто вошёл на фронте) mail-server верит только
  вместе с ключом прокси (`--proxy`). Ключ прокси даёт полный доступ — он должен
  быть только в конфиге фронта, который сам проверяет пользователей.
- Службы работают от пользователя `mailing` с `ProtectSystem=strict` и не могут
  менять свой код: он принадлежит `mailing-build` (см. раздел 5).
