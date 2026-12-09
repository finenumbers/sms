# Продакшен-деплой Finenumbers SMS Service (`https://sms.finenumbers.com`)

Целевая схема развёртывания:
- **CI/CD и реестр образов**: GitHub Actions + GitHub Container Registry (`ghcr.io`).
- **Docker-хост**: Portainer Stack на базе [`docker-compose.prod.yml`](../docker-compose.prod.yml) (**строго 1 реплика `app`**, PostgreSQL 16 в приватной сети без публикации порта на хост).
- **Reverse Proxy и HTTPS**: внешняя инсталляция **Nginx Proxy Manager (NPM)**, проксирующая `https://sms.finenumbers.com` на `APP_BIND_IP:APP_PORT` Docker-хоста.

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
   - Публикация нового **GitHub Release** (`v1.0.0`, `v1.0.1`, ... — через GitHub UI или `gh release create vX.Y.Z --generate-notes`) собирает и публикует `ghcr.io/finenumbers/sms:vX.Y.Z`, `:X.Y.Z` и обновляет `:latest`, после чего вызывает `PORTAINER_WEBHOOK_URL` для автоматического обновления стека в Portainer (с `pull_policy: always`).
   - Pre-release и draft релизы не обновляют `:latest` и не выкатываются в прод.
3. Пакет GHCR `ghcr.io/finenumbers/sms` публичный и привязан к репозиторию `finenumbers/sms`, поэтому настраивать авторизацию GHCR в Portainer не требуется.

---

## 2. Генерация боевых секретов

Выполните на локальной машине или сервере, чтобы сгенерировать криптостойкие значения (hex-строки безопасны для URL в `DATABASE_URL`):

```bash
printf "POSTGRES_PASSWORD=%s\nSESSION_SECRET=%s\nAPP_ENCRYPTION_KEY=%s\nWEBHOOK_SECRET=%s\n" \
  "$(openssl rand -hex 24)" \
  "$(openssl rand -hex 32)" \
  "$(openssl rand -hex 32)" \
  "$(openssl rand -hex 24)"
```

Также подготовьте сильный пароль для `ADMIN_PASSWORD` (менеджер паролей, от 16 символов).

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
   - `APP_BIND_IP` — приватный IP интерфейса (или `0.0.0.0`, если ограничиваете доступ фаерволом)
   - `APP_PORT=3000` (или свободный порт хоста)
   - `COOKIE_SECURE=true`
   - `PUBLIC_BASE_URL=https://sms.finenumbers.com`
   - сгенерированные `POSTGRES_PASSWORD`, `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `WEBHOOK_SECRET`, `ADMIN_PASSWORD`
4. Нажмите **Deploy the stack** и дождитесь статуса `healthy` у сервисов `postgres` и `app`.
5. **Подключение автодеплоя через Stack Webhook**:
   - В настройках созданного стека включите **Stack webhook** (если доступно в вашей версии Portainer, включите опцию *Re-pull image* / *Update stack* — в Portainer BE/CE 2.19+ webhook автоматически перетягивает тег `latest`).
   - Скопируйте сгенерированный Webhook URL.
   - В GitHub откройте **Settings → Secrets and variables → Actions → New repository secret**:
     - Name: `PORTAINER_WEBHOOK_URL`
     - Secret: вставленный URL вебхука Portainer.

---

## 4. Настройка внешнего Nginx Proxy Manager (NPM)

### Сетевой доступ и фаервол
На Docker-хосте разрешите входящий трафик на `APP_PORT` (по умолчанию `3000/tcp`) **только с IP-адреса сервера Nginx Proxy Manager**, чтобы никто не обращался к `app` напрямую в обход HTTPS и `X-Forwarded-For`:

```bash
# Пример для UFW на Docker-хосте
sudo ufw allow from <NPM_SERVER_IP> to any port 3000 proto tcp
sudo ufw deny 3000/tcp
```

### Proxy Host в Nginx Proxy Manager
1. Откройте **Hosts → Proxy Hosts → Add Proxy Host**:
   - **Domain Names**: `sms.finenumbers.com`
   - **Scheme**: `http`
   - **Forward Hostname / IP**: `<DOCKER_HOST_IP>`
   - **Forward Port**: `3000` (или ваш `APP_PORT`)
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
Найдите имя контейнера БД (`docker ps --filter name=postgres`), например `finenumbers-sms-postgres-1`:

```bash
mkdir -p /var/backups/finenumbers-sms
docker exec finenumbers-sms-postgres-1 \
  pg_dump -U finenumbers -d finenumbers_sms -Fc \
  > "/var/backups/finenumbers-sms/finenumbers_sms_$(date +%Y%m%d_%H%M%S).dump"
```

### Ежедневный cron-бэкап с хранением 14 дней
Добавьте в `crontab -e` на Docker-хосте (запуск в 03:30):

```cron
30 3 * * * mkdir -p /var/backups/finenumbers-sms && docker exec finenumbers-sms-postgres-1 pg_dump -U finenumbers -d finenumbers_sms -Fc > /var/backups/finenumbers-sms/finenumbers_sms_$(date +\%Y\%m\%d_\%H\%M\%S).dump && find /var/backups/finenumbers-sms -name '*.dump' -mtime +14 -delete
```

### Восстановление из бэкапа
1. Остановите контейнер `app` (чтобы воркеры не писали в БД во время восстановления).
2. Восстановите дамп:
   ```bash
   cat /var/backups/finenumbers-sms/finenumbers_sms_YYYYMMDD_HHMMSS.dump | \
     docker exec -i finenumbers-sms-postgres-1 \
     pg_restore -U finenumbers -d finenumbers_sms --clean --if-exists
   ```
3. Запустите контейнер `app` и проверьте `/health`.

### Выпуск новой версии и откат
- **Выпуск нового релиза в прод**: создайте GitHub Release с тегом `vX.Y.Z` (через GitHub UI → **Releases → Draft a new release** или `gh release create vX.Y.Z --generate-notes`). CI прогонит тесты, обновит `ghcr.io/finenumbers/sms:vX.Y.Z`, `:X.Y.Z`, `:latest` и дёрнет `PORTAINER_WEBHOOK_URL` → Portainer подтянет свежий `:latest` (`pull_policy: always`).
- **Откат на предыдущий релиз**: в Portainer Stack замените переменную `APP_IMAGE` с `:latest` на конкретный тег релиза, например `ghcr.io/finenumbers/sms:v1.0.0`, и нажмите **Update the stack**.
