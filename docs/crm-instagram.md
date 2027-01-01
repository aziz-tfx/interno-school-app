# Instagram в CRM: проверка 5.0

**Дата проверки:** 1 января 2027
**Что это:** ответы на вопросы раздела 10 из [ТЗ](ТЗ_CRM.md), инструкция по настройке в Meta, тексты и сценарий видео для App Review.
**Состояние:** раздел «Чаты» написан по этому документу и проверен на записанных событиях. Всё ниже взято из документации Meta и ничего из этого ещё не проверено на живом аккаунте. Где документация противоречит сама себе, так и написано.

---

## 1. Главное

1. **Подключаться нужно через новый вход Meta — Unified Login.** Прежний вариант «вход через Instagram» для новых приложений закрыт: [«Newly created apps can't set up the Instagram API with Instagram Login»](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide). Из-за этого меняются названия разрешений и правила ключа. Другая страница Meta [всё ещё описывает старый вход](https://developers.facebook.com/documentation/development/create-an-app/instagram-use-case), похоже, её не обновили. Точно покажет кабинет.
2. **Планируем Advanced Access, то есть проверку приложения (App Review).** Для комментариев он обязателен точно. Для личных сообщений документация противоречива, и это можно проверить за полчаса, до подачи заявки (раздел 7).
3. **Подать на App Review до разработки нельзя.** Meta проверяет готовое приложение, требует видео и успешный запрос за последние 30 дней. Сейчас можно сделать другое: подтвердить бизнес, создать приложение, опубликовать политику конфиденциальности.
4. **amo и CRM на одном аккаунте мешают друг другу.** По умолчанию обе получают сообщения и обе могут ответить, поэтому ИИ ответит клиенту дважды. Переключаться нужно в один день; до этого CRM может только читать.
5. **Политики конфиденциальности на сайте школы нет.** `internoedu.uz/privacy` и `/privacy-policy` отвечают «не найдено». Без неё App Review не пройти.

---

## 2. Ответы на вопросы проверки

### 2.1. Какой уровень доступа нужен, чтобы отвечать обычным клиентам

| Что говорит Meta | Где |
|---|---|
| Если приложение обслуживает только ваш аккаунт, «Standard Access is all your app needs» | [Обзор платформы](https://developers.facebook.com/documentation/instagram-platform/overview) |
| Приложение только для своего бизнеса: Standard Access, App Review «Not required» | [App Review для Instagram API](https://developers.facebook.com/documentation/instagram-platform/app-review) |
| Со Standard Access можно общаться только с людьми, у которых есть роль в приложении | [Обзор Instagram Messaging](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview) |
| Без одобрения события приходят, только если у человека, использующего приложение, есть роль | [Webhooks для сообщений](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/webhooks) |
| Для событий `comments` и `live_comments` обязателен Advanced Access | [Настройка webhooks](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup) |
| Для Unified Login уровень «depends on the requested API and webhook field»; подтверждение бизнеса «required for production access» | Там же |
| Есть отдельная инструкция App Review для приложений, которые обслуживают только свой аккаунт | [Apps For Your Own Business](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/app-review/apps-for-your-own-business) |

**Вывод**

- Комментарии: нужен Advanced Access, сомнений нет.
- Ответы живого сотрудника от 24 часов до 7 дней (Human Agent): [нужны App Review и подтверждение бизнеса](https://developers.facebook.com/documentation/development/features-reference/human-agent).
- Личные сообщения: возможно, заработают и без одобрения, но рассчитывать на это нельзя.

Полный объём из ТЗ требует App Review. Advanced Access, в свою очередь, [требует подтверждённого бизнеса](https://developers.facebook.com/documentation/development/graph-api/overview/access-levels).

### 2.2. Точные разрешения

Для [Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions):

| Разрешение | Зачем CRM |
|---|---|
| `instagram_basic` | Имя и номер аккаунта |
| `instagram_manage_messages` | Принимать и отправлять личные сообщения |
| `instagram_manage_comments` | Читать комментарии, отвечать, скрывать, удалять |
| Human Agent (функция, не разрешение) | Ответ сотрудника от 24 часов до 7 дней |

Личный ответ на комментарий требует сразу [трёх разрешений](https://developers.facebook.com/documentation/instagram-platform/private-replies) из таблицы.

- **Убрать из настройки по умолчанию:** `instagram_content_publish`, `ads_management`, `ads_read`. Meta добавляет их сама, CRM они не нужны, а за лишние разрешения [заявку отклоняют](https://developers.facebook.com/documentation/instagram-platform/app-review).
- **Может попросить форма:** `pages_show_list`, `pages_read_engagement`, `business_management`. В [справочнике разрешений](https://developers.facebook.com/docs/permissions) они указаны как связанные с сообщениями, хотя Unified Login страницу Facebook не требует. Запасные тексты — в разделе 5.5.
- **`public_profile` с Advanced Access:** [нужен до публикации](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) приложения с этим типом входа.

### 2.3. Срок и продление ключа

- Unified Login выдаёт системный ключ. Он [принадлежит бизнесу, а не сотруднику](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication), и продолжает работать, если подключавший человек уволился.
- Срок выбирается при создании настройки. Для такого ключа [по умолчанию он бессрочный](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business). Можно выбрать 60 дней.
- **Берём бессрочный.** Так нечему истечь ночью, и не нужно лишнее разрешение `business_management`, без которого ключ не продлить.
- Ключ перестанет работать, если приложение удалили из бизнеса или аккаунт Instagram перенесли в другой бизнес. Тогда нужно подключить заново.
- Поэтому вместо «предупредить за 7 дней» CRM должна **регулярно проверять ключ** и сразу сообщать, если он не работает. Предупреждение за 7 дней остаётся для ключа со сроком.

Для сведения: в старом варианте ключ жил 60 дней, и его [нужно было продлевать](https://developers.facebook.com/documentation/instagram-platform/reference/refresh_access_token). Нам это не подходит (пункт 1 раздела 1).

### 2.4. Какие события приходят

Для Unified Login в [таблице событий](https://developers.facebook.com/documentation/instagram-platform/webhooks/fields) перечислены:

| Событие | Что это |
|---|---|
| `messages` | Сообщение клиента: текст, фото, видео, голосовое, ответ на историю, упоминание в истории, переход с рекламы. Сюда же приходят удаление сообщения клиентом и [наши ответы из приложения Instagram с меткой `is_echo`](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/webhooks) |
| `messaging_seen` | Клиент прочитал |
| `message_reactions` | Реакция на сообщение |
| `messaging_postbacks` | Нажатие кнопки |
| `messaging_referral` | Переход по ссылке ig.me с меткой |
| `comments`, `live_comments` | Комментарии |
| `mentions` | Упоминания аккаунта |

Чего нет или что важно:

- **События «доставлено» нет.** В ТЗ оно было. Можно показать только «отправляется», «отправлено», «прочитано», «ошибка».
- Сообщения с GIF и некоторыми стикерами [не приходят совсем](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/webhooks). Исчезающие фото приходят без файла.
- События приходят, только если приложение **опубликовано**.
- Каждое событие [подписано](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup); подпись проверяем, повторы отбрасываем. Старые события запросить нельзя.
- Если сервер не отвечает **час**, Meta [отписывает приложение](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks) от событий. Нужны проверка подписки и повторная подписка. В общей инструкции написано про повторы в течение 36 часов, для сообщений берём более строгий срок.
- Пропущенное можно дочитать запросом, но подробно видны только [20 последних сообщений](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/conversations-api) каждого чата. Запросы без активности 30 дней не отдаются.

### 2.5. Сроки и ограничения ответов

| Правило | Источник |
|---|---|
| Свободный ответ — 24 часа после сообщения клиента | [Политика](https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy) |
| После рекламы «написать в Direct» — до 7 дней от первого сообщения (новое, сентябрь 2026) | Там же |
| Сотрудник с Human Agent — до 7 дней. ИИ этим пользоваться нельзя | [Human Agent](https://developers.facebook.com/documentation/development/features-reference/human-agent) |
| На комментарий — одно личное сообщение за 7 дней. Дальше только если человек ответил | [Private replies](https://developers.facebook.com/documentation/instagram-platform/private-replies) |
| Текст — до **1000 байт**, это примерно **500 русских букв** | [Отправка сообщений](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/send-message) |
| Написать первым нельзя | [Обзор Messenger Platform](https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview) |
| Автоматический бот отвечает за 30 секунд, должен быть путь к живому человеку | [Политика](https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy) |
| Рекомендуется предупреждать, что отвечает бот | Там же |

---

## 3. Если amo подключена к тому же аккаунту

**Что говорит Meta.** Если главное приложение не назначено, [события получают все подключённые приложения](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/conversation-routing), и «all connected applications can respond to the same user message without restrictions». Если главное приложение назначено, чат ведёт одно, а остальные могут только наблюдать.

**Что говорит Kommo** (международная версия amoCRM). В списке ошибок есть код 2113: [«Another app is handling messages for this Instagram account»](https://support.kommo.com/docs/troubleshoot-instagram-kommo), решение — отключить мешающее приложение. Страница самой [amoCRM](https://www.amocrm.ru/support/messengers/instagram) про два приложения ничего не говорит. Что у российской версии всё так же, — моё предположение.

**Дополнительное ограничение.** Unified Login [пока не поддерживает передачу чата между приложениями](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide). Разделить чаты между amo и CRM не получится.

**Вывод для плана**

| Период | amo | CRM |
|---|---|---|
| Сейчас | Отвечает | Не подключена |
| Пробный | Отвечает | Только принимает и показывает, отправка выключена в настройках |
| День переключения | Отключается от Instagram | Включается отправка, затем ИИ |
| Откат | Подключается обратно | Отправка выключается |

- Две отвечающие системы одновременно не включаем ни на минуту: клиент получит два разных ответа.
- Перед пробным периодом нужно посмотреть **Meta Business Suite → Настройки → Conversation routing**. Если amo назначена главным приложением, CRM событий может не получить.
- **Meta Business Agent** (собственный ИИ Meta) не включать. Он [забирает чаты себе](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/conversation-routing/meta-business-agent-partner-apps), и другие приложения отвечать не могут.

---

## 4. Пошаговая инструкция

Кнопки в кабинете Meta могут называться немного иначе: названия взяты из документации, кабинета я не видел.

### Часть А. Можно сделать сейчас

**Шаг 1. Выяснить, чей аккаунт.**
Meta Business Suite → Настройки → Аккаунты → Аккаунты Instagram. Нужно узнать:
- есть ли там `interno.school` и в каком бизнес-портфеле;
- у кого полный доступ к этому портфелю;
- сколько всего аккаунтов нужно подключить (вопрос В8 из ТЗ);
- тип аккаунта — «Бизнес». Личный не подойдёт.

**Шаг 2. Подтвердить бизнес.**
[Делает администратор портфеля](https://developers.facebook.com/documentation/development/release/business-verification): Настройки бизнеса → Центр безопасности → начать подтверждение. Название и адрес должны совпадать с документами. Точный список документов покажет форма: страница справки Meta с этим списком мне не открылась. **Начните с этого шага**, он зависит только от Meta.

**Шаг 3. Политика конфиденциальности.**
Черновик готов: [политика](legal/privacy-policy.ru.md), [условия](legal/terms.ru.md), [вопросы юристу](legal/questions.md). Публиковать после проверки юристом.

Нужна открытая страница на `internoedu.uz`. [Требования Meta](https://developers.facebook.com/docs/development/terms-and-policies/privacy-policy): какие данные собираем, зачем, как попросить их удалить; страница своя, открывается без входа и из любой страны. Там же нужны условия использования. Тексты должен посмотреть юрист. Страницы могу подготовить отдельной задачей.

**Шаг 4. Создать приложение.**
1. Открыть [developers.facebook.com/apps](https://developers.facebook.com/apps/), войти в Facebook под администратором портфеля и нажать Create App.
2. Название: `Interno School CRM`. Слова Instagram, Facebook, FB в названии [запрещены](https://developers.facebook.com/documentation/development/create-an-app/app-dashboard/basic-settings).
3. Почта: рабочая, которую читают. Туда приходят решения Meta.
4. Сценарий использования: **Manage messaging & content on Instagram**.
5. Бизнес: портфель школы. Без него [вкладка Unified Login не появится](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/eligibility-and-troubleshooting).
6. Посмотреть, какие вкладки «API setup with…» есть внутри сценария, и прислать мне их названия. Так подтвердится вывод про Unified Login.

**Шаг 5. Заполнить App settings → Basic.**

| Поле | Значение |
|---|---|
| App icon | 1024×1024, логотип школы без значков Meta |
| Privacy Policy URL | Страница из шага 3 |
| Terms of Service URL | Страница условий |
| User data deletion | Раздел политики про удаление данных |
| Category | Ближайшее к образованию или бизнесу |
| App purpose | [Yourself or your own business](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide) |

**Шаг 6. Разрешить доступ к сообщениям.**
В приложении Instagram: Настройки → Сообщения и ответы на истории → Управление сообщениями → Подключённые инструменты → [«Разрешить доступ к сообщениям»](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/get-started). Если amo работает, переключатель, скорее всего, уже включён.

**Шаг 7. Дать второму человеку доступ администратора** к портфелю и приложению. Иначе при потере одного аккаунта Facebook школа потеряет и Instagram в CRM.

> **Секрет приложения (App Secret) и ключи никому не пересылать и не вставлять в чат.** На этапе разработки они вводятся прямо на сервере.

### Часть Б. Когда раздел «Чаты» выложен на рабочий сайт

Сначала включите в CRM «Настройки CRM» → «Правила» → «Чаты». Появится вкладка «Каналы», а в ней блок «Приложение Meta»: там вводятся данные из кабинета и показаны значения, которые нужно вставить в кабинет Meta.

**Шаг 8. Настройка входа.** Use cases → Manage messaging & content on Instagram → Customize → **API setup with Unified login** → [Create new configuration](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started):
- оставить `instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, остальное убрать;
- срок ключа — без ограничения;
- Redirect URL — `https://api.internoedu.uz/api/channels/instagram/callback`.

Потом вставить в CRM («Каналы» → «Приложение Meta») App ID, Configuration ID и App Secret и сохранить. Секрет вводится только там.

**Шаг 9. Пробный ключ.** Generate access tokens → добавить аккаунт → принять приглашение в Instagram через браузер: Настройки → Разрешения для сайтов → Приложения и сайты → Приглашения тестировщика.

**Шаг 10. События.** Configure webhooks → адрес и проверочное слово из «Каналы» → «Приложение Meta» → включить `messages`, `message_reactions`, `messaging_postbacks`, `messaging_referral`, `messaging_seen`, `comments`, `live_comments`, `mentions`.

**Шаг 11. Опубликовать приложение** (Publish в меню слева). Без этого [события не приходят](https://developers.facebook.com/documentation/development/create-an-app/instagram-use-case). Возможны два препятствия, документация о них пишет по-разному:
- одна страница требует [подтверждённый бизнес до публикации](https://developers.facebook.com/documentation/instagram-platform/create-an-instagram-app), другая говорит, что [публиковать можно и без него](https://developers.facebook.com/documentation/development/create-an-app/app-dashboard/basic-settings);
- общая инструкция советует публиковать [после App Review](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide), но без публикации не снять видео с настоящими сообщениями.

Порядок такой: публикуем, проверяем, при сбое возвращаем режим разработки.

**Шаг 12. Подключить аккаунт и проверить доступ.** В CRM: «Каналы» → Instagram → «Подключить», войти и разрешить доступ. «Отвечать из CRM» пока не включать: amo продолжает работать. Затем проверка из раздела 7.

**В день перехода с amo:** отключить аккаунт от amoCRM → включить «Отвечать из CRM» → при желании включить «ИИ-агент отвечает здесь» в правиле «Чаты». Иначе клиенту ответят дважды.

**Шаг 13. App Review.** Review → App Review → Edit → запросить Advanced Access для разрешений из 2.2 и Human Agent → вставить тексты из раздела 5 → загрузить видео из раздела 6 → отправить. До этого каждым разрешением нужно сделать хотя бы один успешный запрос за последние 30 дней; он [учитывается до двух суток](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide). Решение Meta обещает в течение недели.

**Шаг 14. Раз в год** проходить [Data Use Checkup](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/data-use-checkup). Пропуск грозит потерей доступа.

---

## 5. Тексты для App Review

Вставлять на английском. Каждое разрешение должно иметь **свой** текст, копировать один в другой [нельзя](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide).

Перед отправкой сверить с готовой CRM: **всё написанное должно уже работать.** Если ИИ в новом канале ещё выключен, удалить абзацы с пометкой `[AI]`.

### 5.1. Общие сведения и проверка

*Смысл: это внутренняя CRM школы для одного аккаунта; как начать разговор; вход для проверяющих не нужен.*

Platform: **Website**, `https://internoedu.uz`. Поле с логином в инструкции для своего бизнеса велено [оставить пустым](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/app-review/apps-for-your-own-business). Общие правила строже: [без доступа к приложению заявку отклоняют](https://developers.facebook.com/docs/app-review/submission-guide/common-mistakes). Поэтому начинаем с пустого поля, а на случай отказа держим готовым вход в **тестовую** CRM с выдуманными клиентами. Доступ в настоящую CRM не давать никогда.

```text
Interno School CRM is an internal customer relationship management tool used only by
the staff of Interno School, an education business in Uzbekistan. It serves only our own
Instagram professional account, @interno.school. It is not offered to other businesses.

The app is a custom inbox. Prospective and current students write to our Instagram
account, and our managers read and answer these messages inside the CRM.

How to test:
1. Open Instagram and go to the profile @interno.school.
2. Tap "Message" and send any text, for example: "Hello, how much is the course?"
3. Our manager receives the message in the CRM and replies. The reply appears in the same
   Instagram conversation.
4. To test comments, leave a comment under any post of @interno.school.

Managers answer during working hours, Tashkent time (UTC+5).
The CRM interface is in Russian and Uzbek. The screen recordings contain English captions
that explain every button. The CRM contains personal data of our students, so access is
limited to our staff; the recordings show the complete workflow.
```

```text
[AI] The app also includes an automated assistant that answers common questions about
courses, schedule and prices. It introduces itself as an automated assistant. A person can
ask for a human at any time, and a manager takes over the conversation in the CRM.
```

### 5.2. `instagram_basic`

*Смысл: показать, какой аккаунт подключён, и не перепутать аккаунты.*

```text
We use instagram_basic to read the username, ID and profile picture of our own Instagram
professional account, @interno.school.

After an administrator connects the account, the CRM settings page shows its username and
connection status, so the administrator can confirm that the correct account is connected.
The account ID is used to match incoming notifications to this account and to send replies
from it. Without this permission the CRM could not tell which account is connected.

We do not use this data for advertising and do not share it with third parties.
```

### 5.3. `instagram_manage_messages`

*Смысл: менеджеры читают и отвечают в одном окне; история у клиента. Поле Instagram account: `interno.school`. Primary experience: **Live Agent**; если к подаче ИИ включён — **Automated**.*

```text
We use instagram_manage_messages to receive and answer direct messages sent to our own
Instagram account. Our app is a custom inbox solution.

People write to us to ask about courses, prices, schedules and enrolment. Each message
appears in the "Chats" section of the CRM next to the person's contact card. A manager
reads it, types an answer and sends it. The answer is delivered to the same Instagram
conversation. Several managers share the work, so each conversation has one responsible
manager and no message is left unanswered.

The app processes text, photos, videos, voice messages, story replies and reactions. When a
person unsends a message, the CRM removes its content. The app replies only to people who
contacted us first and blocks the input field when the messaging window closes.

Without this permission our managers would have to share one phone with the Instagram app,
and the history of communication with a student would be lost.

To start a conversation, send any message to @interno.school.
```

### 5.4. `instagram_manage_comments`

*Смысл: увидеть вопрос под постом, ответить, скрыть спам, один раз написать в личные.*

```text
We use instagram_manage_comments to read and manage comments under the posts of our own
Instagram account.

People often ask about prices and schedules in comments. The CRM shows each new comment with
a link to the post. A manager can reply publicly, hide or delete spam and offensive comments,
or send one private reply to continue the conversation in direct messages. The private reply
can be sent only once and only within 7 days after the comment; then the button disappears.

Without this permission managers would have to check every post manually, and questions from
future students would be missed.

We manage comments only under media of our own account.
```

### 5.5. Human Agent

*Смысл: почему не всегда успеваем за 24 часа. Проверьте, что примеры верны для школы.*

```text
We request the Human Agent feature for cases where our staff cannot resolve a question
within the 24-hour standard messaging window.

Typical examples:
- A person writes on Saturday evening, and the branch manager is back at work on Monday.
- A student asks to move to another group. The manager has to agree on the schedule with the
  teacher, which can take several days.
- A question about a payment or a contract has to be checked by our accounting department.

Only a human employee can use this option. The reply is typed and sent manually from the CRM.
Automated messages are technically blocked after the 24-hour window. The tag is never used for
promotions or bulk messages.
```

**Запасные тексты, только если форма сама потребует эти разрешения:**

```text
business_management: This permission is requested only as a dependency of
instagram_manage_messages. During login the administrator selects our business portfolio and
the Instagram account @interno.school. We do not read or change advertising assets.
```

```text
pages_show_list: This permission is requested only as a dependency of
instagram_manage_messages. It is used during connection to find the Facebook Page linked to
our Instagram account @interno.school.
```

```text
pages_read_engagement: This permission is requested only as a dependency of the Instagram
messaging and comments permissions for our own account @interno.school. We do not analyse or
export the content of the Page.
```

---

## 6. Сценарий видео

**Требования Meta:** [запись экрана](https://developers.facebook.com/docs/app-review/submission-guide/screen-recordings) от 1080p, ширина экрана до 1440, крупный курсор, работать мышью. Звук не нужен, его не слушают. Если интерфейс не на английском, нужны английские подписи. Снимать то же приложение, которое подаётся. **Каждое** видео начинать одинаково: вход в CRM с экрана логина, затем подключение Instagram и выдача разрешения. Эту часть можно снять один раз и вставить во все четыре.

**Подготовка**
- Отдельная тестовая CRM с выдуманными клиентами. **В кадре не должно быть настоящих людей, телефонов и сумм.**
- Второй аккаунт Instagram в роли клиента, например личный аккаунт сотрудника с его согласия. Аккаунт должен быть настоящим: за поддельный [отклоняют всю заявку](https://developers.facebook.com/docs/app-review/submission-guide/common-mistakes).
- Слева CRM, справа Instagram в браузере или экран телефона, чтобы было видно обе стороны.
- Ключи, секреты и адресная строка с кодом в кадр не попадают.

### Видео 1. Подключение (`instagram_basic`), около 1 минуты

| № | В кадре | Подпись |
|---|---|---|
| 1 | Экран логина CRM, администратор входит. Пароль не видно | `The administrator logs in to the CRM` |
| 2 | Настройки → Instagram | `CRM settings. The administrator connects the school's Instagram account` |
| 3 | Нажимает «Подключить Instagram» | `Button: "Connect Instagram"` |
| 4 | Окно Meta: вход, портфель, аккаунт, разрешения. Пароль закрыть | `The administrator logs in and grants the requested permissions` |
| 5 | CRM показывает имя аккаунта и «Подключено» | `instagram_basic: username and status of the connected account` |

### Видео 2. Сообщения (`instagram_manage_messages`), 2–3 минуты

| № | В кадре | Подпись |
|---|---|---|
| 1 | Клиент в Instagram открывает профиль и пишет вопрос | `A person starts a conversation with @interno.school` |
| 2 | Сообщение появилось в «Чатах» | `The message appears in the CRM inbox` |
| 3 | Менеджер открывает чат, виден счётчик времени | `The timer shows how long the manager can reply (24-hour window)` |
| 4 | Пишет ответ, нажимает «Отправить» | `The manager types a reply. Button: "Send"` |
| 5 | Ответ пришёл клиенту **в Instagram** | `The reply is delivered to Instagram` |
| 6 | Клиент отправляет фото и голосовое, они открываются в CRM | `The app processes photos and voice messages` |
| 7 | Клиент удаляет своё сообщение, в CRM оно исчезает | `The person unsends a message. The CRM removes its content` |
| 8 | `[AI]` Ответ помощника, затем менеджер забирает чат себе | `Automated assistant. The manager takes over the conversation` |

Шаги 5, 6 и 7 обязательны: Meta [перечисляет их отдельно](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/app-review/apps-for-your-own-business). Справочник просит также показать запрос `cURL` из помощника в кабинете, но [с Unified Login этот помощник не работает](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/eligibility-and-troubleshooting). Можно добавить кадр с таким запросом из терминала, ключ закрыть.

### Видео 3. Комментарии (`instagram_manage_comments`), около 2 минут

| № | В кадре | Подпись |
|---|---|---|
| 1 | Клиент оставляет комментарий под постом | `A person leaves a comment under our post` |
| 2 | Комментарий в CRM со ссылкой на пост | `The comment appears in the CRM` |
| 3 | Менеджер отвечает публично, ответ виден в Instagram | `Public reply, shown in the CRM and in Instagram` |
| 4 | «Написать в личные», сообщение пришло клиенту | `One private reply. The button disappears after sending` |
| 5 | Скрывает второй комментарий, удаляет третий | `The manager hides spam and deletes an offensive comment` |
| 6 | То же видно в Instagram | `The result in the native Instagram app` |

### Видео 4. Human Agent, около 1 минуты

| № | В кадре | Подпись |
|---|---|---|
| 1 | Чат, где последнее сообщение клиента старше 24 часов | `The client's last message was sent more than 24 hours ago` |
| 2 | Поле открыто с пометкой «отвечает сотрудник» | `Only a human employee can reply. Automated replies are disabled` |
| 3 | Менеджер пишет вручную, ответ виден в Instagram | `The manager replies manually. The message is delivered` |

Написать с тестового аккаунта нужно **за день-два до съёмки**. До одобрения функция работает [только для людей с ролью в приложении](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review), поэтому «клиента» нужно добавить тестировщиком.

---

## 7. Дешёвая проверка: хватит ли доступа без одобрения

Отвечает на главный спорный вопрос из 2.1. Делается, когда готов приём сообщений и приложение опубликовано. amo в это время продолжает работать, CRM настоящим клиентам не отвечает.

1. Сотрудник **без роли** в приложении пишет школе в Direct со своего личного аккаунта.
2. Смотрим, пришло ли событие в CRM.
3. Если пришло, отвечаем из CRM только этому сотруднику.
4. Он же оставляет комментарий под постом.

| Результат | Что это значит |
|---|---|
| Сообщение пришло, ответ доставлен | Direct можно запускать до одобрения. App Review нужен для комментариев и Human Agent |
| Ничего не пришло, а от человека с ролью приходит | Ждём Advanced Access. До него Instagram остаётся в amo |
| Не приходит ни от кого | Ошибка настройки: публикация, подписка, маршрутизация, «Доступ к сообщениям» |

---

## 8. Что учесть в разработке

| Тема | Требование |
|---|---|
| Вход | Unified Login, `graph.facebook.com`. Адрес, вид ключа и названия разрешений держать в одном месте |
| Первая проверка | Подключить аккаунт школы к приложению **до** написания остального (см. ниже) |
| Режим «только чтение» | Отправка выключена по умолчанию, пока аккаунт ведёт amo |
| Статусы | Отправляется, отправлено, прочитано, ошибка. «Доставлено» не показывать для Instagram |
| Длина | Считать **байты**, не буквы. Длинный ответ ИИ делить на части по 1000 байт |
| Окно | 24 часа. Для чатов с рекламы возможно до 7 дней, но срок продлевать только после проверки |
| Комментарии | Кроме личного ответа нужны публичный ответ, скрытие и удаление: без них не показать разрешение в видео |
| Удаление | Клиент удалил сообщение — стираем текст и файл в CRM |
| Сбои | Проверка подписки и ключа, повторная подписка, дочитывание пропущенного |
| ИИ | Представляется помощником, передаёт человеку, отвечает быстрее 30 секунд, не пишет после 24 часов |
| Удаление данных | Способ удалить переписку человека по его просьбе |

**Почему сначала подключение.** Документация требует, чтобы бизнес-портфель приложения был [отдельным от портфеля клиента](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business). У нас это один и тот же бизнес, и случай «приложение для себя» там не описан. Такой ключ там же назван доступным «Tech Providers only», то есть разработчикам для чужих бизнесов. Если Meta откажет, есть два запасных пути: второй портфель для приложения или [вход через Facebook](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/get-started) со связанной страницей школы.

---

## 9. Что не подтверждено

- Хватит ли Standard Access для Direct с обычными клиентами (раздел 7).
- Пустит ли Unified Login портфель, которому принадлежит и приложение, и аккаунт (раздел 8).
- Можно ли опубликовать приложение до подтверждения бизнеса и до App Review (шаг 11).
- Назначена ли amo главным приложением у школы. Видно только в вашем Meta Business Suite.
- Подойдёт ли аккаунт школы: Kommo пишет, что [до 15 % аккаунтов](https://support.kommo.com/docs/connect-instagram-to-kommo) не подключаются прямым входом и требуют входа через Facebook.
- Как на живом аккаунте работают скрытие и удаление комментариев и продление ключа: код написан по документации.
- Сколько длится подтверждение бизнеса: срока в прочитанных страницах нет.

**Страницы, которые открыть не удалось**

| Страница | Чего не хватает |
|---|---|
| Справка Meta Business (`facebook.com/business/help`) и Instagram (`help.instagram.com`) | Список документов для подтверждения бизнеса, картинки настроек. Сайты закрыты сетевыми правилами моей среды, я их не читал |
| Вопросы и ответы App Review | По двум адресам, на которые ссылается сама Meta, страница не найдена |
| Кабинет разработчика | Виден только после входа. Названия кнопок взяты из инструкций |
