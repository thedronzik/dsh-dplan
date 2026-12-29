# Правила работы над dsh-dplan

## Репозиторий

- `origin`: `https://github.com/thedronzik/dsh-dplan.git`, основная ветка — `master`.
- Не коммитить секреты, `node_modules/`, логи, локальные `docs/plan/`, `.dplan/`, `.dspec/`, `context/spec/`.
- Не добавлять `@deepseek-ai/*` в `dependencies`: рантайм DSH предоставляет приложение, вторая копия ломает профиль.

## Релиз

1. Релиз выпускается на зелёных тестах и готовой верхней записи `CHANGELOG.md`.
   Версия в `package.json` должна совпадать с версией релиза.
2. `scripts/release.mjs <версия>` проверяет это, обновляет бейджи version/changelog
   в README, коммитит их, ставит аннотированный тег `v<версия>`, пушит ветку и тег
   и создаёт опубликованный GitHub Release с тем же описанием. Нужен `gh` с
   авторизацией — скрипт проверяет это до тестов, тега и пуша. `--dry-run`
   показывает запись и тег, ничего не меняя.
3. Пуш ветки и тега — часть релиза, а не повседневной правки: обычные изменения
   не пушить. Перед релизом поднимите версию в `package.json` и добавьте запись
   в `CHANGELOG.md`; сам скрипт версию в `package.json` не меняет.

## Установка

После установки или обновления плагина в профиле — проверить целостность:

```powershell
pwsh -File D:\YandexDisk\deepseek-harness\default-workspace\scripts\check-profile.ps1 -Profile <name>
```

Если скрипта нет в рабочем пространстве, проверить вручную: в
`~/.dsh/profiles/<name>/package.json` нет зависимостей `@deepseek-ai/*`, а в
`node_modules/@deepseek-ai` нет второго рантайма DSH.

## Тесты

`node --test test/*.test.mjs`. Node нет в PATH:
`$env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE --test test/*.test.mjs`.

## Контракт поведения

- Влияние плагина на модель описано в `contract/agent-behavior.json`; `docs/AGENT-CONTRACT.md` и блок в `README.md` генерируются командой `npm run docs:contract` — не редактировать их вручную.
- При изменении guard, политик, команд, инструментов, гейтов или логики уточнений обновить правило в источнике и выполнить `npm run docs:contract`. Тест `test/contract.test.mjs` и `npm run check:contract` не пропускают устаревший контракт.
