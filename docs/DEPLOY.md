# Продакшен-деплой Finenumbers SMS Service (`https://sms.finenumbers.com`)

Целевая схема развёртывания:
- **CI/CD и реестр образов**: GitHub Actions + GitHub Container Registry (`ghcr.io`).
- **Docker-хост**: Portainer Stack на базе [`docker-compose.prod.yml`](../docker-compose.prod.yml) (**строго 1 реплика `app`**, без публикации портов на хост: PostgreSQL 16 в приватной сети `internal`, `app` дополнительно подключён к внешней Docker-сети `proxy`). Для локальной разработки используется [`docker-compose.yml`](../docker-compose.yml) с `NODE_ENV:-development`.
- **Reverse Proxy и HTTPS**: **Nginx Proxy Manager (NPM)** в общей Docker-сети `proxy`, проксирующий `https://sms.finenumbers.com` на `<stack>-app-1:3000` (при имени стека `finenumbers-sms` — `finenumbers-sms-app-1:3000`).

> [!IMPORTANT]
> Запускайте ровно **1 реплику** контейнера `app`: буфер загрузок XLSX (`uploadStore`), лимитер попыток входа и троттлер скорости отправки SMS хранятся в памяти процесса.

---

## 1. Подключение GitHub-репозитория и первый запуск CI

1. Привяжите удалённый репозиторий и отправьте ветку `main`:
   ```bash
   git remote add origin https://github.com/finenumbers/sms.git
   git push -u origin main
   ```
2. Модель деплоя через **GitHub Releases**:
   - Каждый `push` / `pull_request` в `main` запускает только CI-проверки (`verify`: сборка, `typecheck`, white-label проверка, unit + PostgreSQL integration тесты) и **не перезаписывает** продовый `:latest`.
   - Публикация нового **GitHub Release** (`v1.0.0`, `v1.0.1`, ... — через GitHub UI или `gh release create vX.Y.Z --target main --title vX.Y.Z --generate-notes`) собирает и публикует `ghcr.io/finenumbers/sms:vX.Y.Z`, `:X.Y.Z` и обновляет `:latest` (только если коммит релиза строго совпадает с `origin/main` и тег не содержит пререлизного суффикса), после чего вызывает `PORTAINER_WEBHOOK_URL` для автоматического обновления стека в Portainer (с `pull_policy: always`).
   - Pre-release, draft релизы и релизы от устаревших коммитов не обновляют `:latest` и не выкатываются в прод.
3. Пакет GHCR `ghcr.io/finenumbers/sms` публичный и привязан к репозиторию `finenumbers/sms`, поэтому настраивать авторизацию GHCR в Portainer не требуется.

---

## 2. Генерация боевых секретов

Выполните на локальной машине или сервере, чтобы сгенерировать криптостойкие значения (hex-строки безопасны для URL в `DATABASE_URL`):

```bash
printf "POSTGRES_PASSWORD=%s\nAPP_ENCRYPTION_KEY=%s\nWEBHOOK_SECRET=%s\n" \
  "$(openssl rand -hex 24)" \
  "$(openssl rand -hex 32)" \
  "$(openssl rand -hex 24)"
```

Также подготовьте сильный пароль для `ADMIN_PASSWORD` (менеджер паролей, от 16 до 128 символов).
В production сервер блокирует старт (`getFatalProductionConfigErrors`), если:
- `APP_ENCRYPTION_KEY` короче 32 символов или содержит dev/placeholder-значение;
- `WEBHOOK_SECRET` короче 16 символов или содержит placeholder (`REPLACE_WITH_...`);
- `ADMIN_PASSWORD` содержит dev-значение или превышает 128 символов;
- `COOKIE_SECURE` не равен `true`.

---

## 3. Создание Stack в Portainer

1. В Portainer откройте **Stacks → Add stack** и задайте имя, например `finenumbers-sms`.
2. Выберите способ подключения compose-файла:
   - **Вариант A (рекомендуется — Repository)**:
     - Укажите URL репозитория `https://github.com/finenumbers/sms`, ветку `refs/heads/main` и путь `docker-compose.prod.yml` (авторизация не нужна, т.к. репозиторий публичный).
   - **Вариант B (Web editor)**:
     - Скопируйте содержимое [`docker-compose.prod.yml`](../docker-compose.prod.yml) в редактор.
3. В блоке **Environment variables** переключитесь в **Advanced mode** и вставьте заполненные значения по шаблону [`.env.production.example`](../.env.production.example). Обязательно проверьте:
   - `APP_IMAGE=ghcr.io/finenumbers/sms:latest`
   - `PROXY_NETWORK=proxy` (имя существующей внешней Docker-сети, в которой работает Nginx Proxy Manager)
   - `COOKIE_SECURE=true` и `TRUST_PROXY=1`
   - `PUBLIC_BASE_URL=https://sms.finenumbers.com`
   - `ENABLE_WORKERS=true`
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (при первом запуске создаётся начальный админ, если таблица `admins` пуста)
   - `PSTN_ENABLED=true` и при необходимости `PSTN_API_KEY`
   - сгенерированные `POSTGRES_PASSWORD`, `APP_ENCRYPTION_KEY`, `WEBHOOK_SECRET`
4. Нажмите **Deploy the stack** и дождитесь статуса `healthy` у сервисов `postgres` и `app`.
5. **Подключение автодеплоя через Stack Webhook**:
   - В настройках созданного стека включите **Stack webhook** (если доступно в вашей версии Portainer, включите опцию *Re-pull image* / *Update stack* — в Portainer BE/CE 2.19+ webhook автоматически перетягивает тег `latest`).
   - Скопируйте сгенерированный Webhook URL.
   - В GitHub откройте **Settings → Secrets and variables → Actions → New repository secret**:
     - Name: `PORTAINER_WEBHOOK_URL`
     - Secret: вставленный URL вебхука Portainer.

---

## 4. Настройка Nginx Proxy Manager (NPM)

### Сетевая изоляция
Ни `app`, ни `postgres` не публикуют портов на внешний интерфейс хоста: `postgres` доступен только в приватной сети `internal`, а `app` подключён к общей внешней Docker-сети `proxy`, в которой работает `nginx-proxy-manager`. Благодаря этому обращение к приложению в обход HTTPS и заголовков `X-Forwarded-*` невозможно.

### Proxy Host в Nginx Proxy Manager
1. Откройте **Hosts → Proxy Hosts → Add Proxy Host**:
   - **Domain Names**: `sms.finenumbers.com`
   - **Scheme**: `http`
   - **Forward Hostname / IP**: `<stack>-app-1` (например, `finenumbers-sms-app-1`, если стек назван `finenumbers-sms`; уточнить можно через `docker ps --filter name=app`)
   - **Forward Port**: `3000`
   - **Cache Assets**: **выключить** (чтобы API и HTML-страницы не кэшировались прокси)
   - **Block Common Exploits**: **выключить** (правила WAF в NPM иногда режут JSON-вебхуки или загрузку XLSX)
   - **Websockets Support**: можно оставить выключенным
2. Вкладка **SSL**:
   - **SSL Certificate**: Request a new SSL Certificate (Let's Encrypt) для `sms.finenumbers.com`
   - **Force SSL**: включить
   - **HTTP/2 Support**: включить
   - **HSTS Enabled**: включить (после подтверждения, что HTTPS работает)
3. Вкладка **Advanced → Custom Nginx Configuration**:
   ```nginx
   client_max_body_size 30m;
   proxy_read_timeout 120s;
   proxy_send_timeout 120s;
   proxy_set_header X-Real-IP $remote_addr;
   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
   proxy_set_header X-Forwarded-Proto $scheme;
   ```
   > `client_max_body_size 30m` необходим для загрузки XLSX-файлов рассылок (лимит сервера — 25 МБ).

---

## 5. Проверка перед переключением вебхуков

1. **Healthcheck по HTTPS**:
   ```bash
   curl -fsSI https://sms.finenumbers.com/health
   curl -fsS https://sms.finenumbers.com/health
   ```
   Ожидается `HTTP/2 200`, security-заголовки (`x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy: same-origin`) и JSON `{"ok":true,...}`.
2. **Логи контейнера `app` в Portainer**:
   - Убедитесь, что нет предупреждений `[SECURITY WARNING]`.
   - Убедитесь, что миграции, seed и `pg-boss` воркеры стартовали без ошибок.
3. **Авторизация и `Secure`-куки**:
   - Откройте `https://sms.finenumbers.com/admin/login` и войдите с `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
   - В DevTools → Application → Cookies убедитесь, что у `fn_admin_sid` стоят флаги `HttpOnly`, `Secure`, `SameSite=Lax`.
4. **Подключение Runexis и синхронизация номеров**:
   - Откройте `https://sms.finenumbers.com/admin#settings`.
   - Введите учётные данные Runexis DIDAPI (если не задавали через env) и сохраните.
   - Нажмите **«Синхронизировать номера»** и убедитесь, что пул номеров загрузился в разделе «Номера».
   - Создайте тариф(ы) и нужных клиентов, пополните баланс тестового/пилотного клиента.

---

## 6. Отключение `sms-api.finenumbers.com` и переключение вебхуков Runexis

> [!WARNING]
> Глобальные `dlr-url` и `hook-url` в Runexis едины на весь аккаунт. Переключайте их только после готовности остановить старый сервис `sms-api.finenumbers.com`.

1. Убедитесь в `/admin#settings`, что целевые URL вебхуков сформированы корректно:
   - DLR: `https://sms.finenumbers.com/api/hooks/delivery/<WEBHOOK_SECRET>`
   - Входящие: `https://sms.finenumbers.com/api/hooks/inbound/<WEBHOOK_SECRET>`
2. Остановите/отключите старый сервис `sms-api.finenumbers.com`.
3. В `/admin#settings` нажмите **«Применить вебхуки в Runexis»** и подтвердите действие в модальном окне.
4. Выполните контрольную проверку:
   - Отправьте тестовое одиночное SMS из кабинета клиента → убедитесь, что статус перешёл в «Доставлено», деньги списались (`Capture`), а в логах вебхуков появилась запись `delivery` (`processed = true`).
   - Отправьте ответное SMS на номер из пула → убедитесь, что оно появилось в разделе «Входящие» и в логах вебхуков (`inbound`).

---

## 7. Резервное копирование PostgreSQL и обслуживание

### Разовый бэкап (на Docker-хосте)
Найдите имя контейнера БД (`docker ps --filter name=postgres`), например `PG_CONTAINER=finenumbers-sms-postgres-1` (имя зависит от имени стека в Portainer):

```bash
set -euo pipefail
umask 077
PG_CONTAINER="${PG_CONTAINER:-finenumbers-sms-postgres-1}"
mkdir -p /var/backups/finenumbers-sms
OUT="/var/backups/finenumbers-sms/finenumbers_sms_$(date +%Y%m%d_%H%M%S).dump"
TMP="${OUT}.tmp"
docker exec "${PG_CONTAINER}" \
  pg_dump -U finenumbers -d finenumbers_sms -Fc > "${TMP}"
test -s "${TMP}"
mv "${TMP}" "${OUT}"
chmod 600 "${OUT}"
```

### Ежедневный бэкап с хранением 14 дней
Рекомендуется вынести команду в `/usr/local/sbin/backup-finenumbers-sms.sh` (`chmod 700`) с атомарной записью во временный файл и `set -euo pipefail` + `umask 077`, а запуск оформить через `systemd`-таймер (или `crontab -e`, запуск в 03:30):

```bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
PG_CONTAINER="${PG_CONTAINER:-finenumbers-sms-postgres-1}"
BACKUP_DIR="/var/backups/finenumbers-sms"
mkdir -p "${BACKUP_DIR}"
OUT="${BACKUP_DIR}/finenumbers_sms_$(date +%Y%m%d_%H%M%S).dump"
TMP="${OUT}.tmp"
trap 'rm -f "${TMP}"' ERR
docker exec "${PG_CONTAINER}" \
  pg_dump -U finenumbers -d finenumbers_sms -Fc > "${TMP}"
test -s "${TMP}"
mv "${TMP}" "${OUT}"
find "${BACKUP_DIR}" -maxdepth 1 -name '*.dump' -type f -mtime +14 -delete
```

### Восстановление из бэкапа
1. Остановите контейнер `app` (чтобы воркеры не писали в БД во время восстановления).
2. Проверьте целостность архива и восстановите дамп в одной транзакции (подставьте имя вашего контейнера БД в `PG_CONTAINER`):
   ```bash
   PG_CONTAINER="${PG_CONTAINER:-finenumbers-sms-postgres-1}"
   docker exec -i "${PG_CONTAINER}" \
     pg_restore --list < /var/backups/finenumbers-sms/finenumbers_sms_YYYYMMDD_HHMMSS.dump > /dev/null
   docker exec -i "${PG_CONTAINER}" \
     pg_restore -U finenumbers -d finenumbers_sms --clean --if-exists --single-transaction --exit-on-error \
     < /var/backups/finenumbers-sms/finenumbers_sms_YYYYMMDD_HHMMSS.dump
   ```
3. Запустите контейнер `app` и проверьте `/health`.

### Выпуск новой версии и откат
- **Выпуск нового релиза в прод**: создайте GitHub Release с тегом `vX.Y.Z` (через GitHub UI → **Releases → Draft a new release** или `gh release create vX.Y.Z --generate-notes`). CI прогонит тесты, обновит `ghcr.io/finenumbers/sms:vX.Y.Z`, `:X.Y.Z`, `:latest` и дёрнет `PORTAINER_WEBHOOK_URL` → Portainer подтянет свежий `:latest` (`pull_policy: always`).
- **Откат на предыдущий релиз**: в Portainer Stack замените переменную `APP_IMAGE` с `:latest` на конкретный тег релиза, например `ghcr.io/finenumbers/sms:v1.0.0`, и нажмите **Update the stack**.
