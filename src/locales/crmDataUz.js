// Uzbek for what the server keeps or sends in Russian: the standard names of
// funnels, stages and loss reasons, its own lines in the timeline and its
// error messages. Names the school has typed in itself stay as typed.

const NAMES = {
  // funnels
  'Первичная продажа': 'Birinchi sotuv', 'Контроль постоплат': "To'lovlar nazorati", 'Возврат лидов': 'Lidlarni qaytarish', 'Продажи': 'Sotuvlar',
  // sales
  'Неразобранное': 'Saralanmagan', 'Новая заявка': 'Yangi ariza', 'Взято в работу': 'Ishga olindi', 'Квалифицирован': 'Saralangan',
  'Записан на урок': 'Darsga yozildi', 'Посетил урок': 'Darsga keldi', 'Условия согласованы': 'Shartlar kelishildi', 'Бронь': 'Bron',
  'Успешно реализовано': 'Muvaffaqiyatli', 'Закрыто и не реализовано': 'Yopildi, sotilmadi',
  'Связались': "Bog'landik", 'Записан на пробный урок': 'Sinov darsiga yozildi', 'Пришёл на пробный': 'Sinov darsiga keldi',
  // payments
  'По графику': "Jadval bo'yicha", 'Скоро оплата': "To'lov yaqin", 'Просрочка 1–7 дней': 'Kechikish 1–7 kun', 'Обещал оплатить': "To'lashga va'da berdi",
  'Просрочка 8+ дней': 'Kechikish 8+ kun', 'Заморожен': 'Muzlatilgan', 'Полностью оплатил': "To'liq to'ladi",
  'Расторжение / долг списан': 'Bekor qilindi / qarz hisobdan chiqarildi',
  // return
  'К возврату': 'Qaytarishga', 'В работе': 'Ishda', 'На связи': 'Aloqada', 'Отложен': 'Kechiktirilgan', 'Вернули в продажу': 'Sotuvga qaytarildi',
  'Окончательный отказ': 'Butunlay rad etdi',
  // loss reasons (the school's list has its own Uzbek names, these are for old deals)
  'Дорого': 'Qimmat', 'Нет денег сейчас': "Hozir puli yo'q", 'Не подходит расписание': "Dars jadvali to'g'ri kelmaydi", 'Не отвечает': 'Javob bermayapti',
  'Не пришёл на урок': 'Darsga kelmadi', 'Думает / советуется': "O'ylayapti / maslahatlashyapti", 'Выбрал другую школу': 'Boshqa maktabni tanladi',
  'Передумал / нет интереса': "Fikridan qaytdi / qiziqishi yo'q", 'Нет филиала рядом': "Yaqinda filial yo'q",
  'Дубль, спам, ошибка номером': "Takror, spam, noto'g'ri raqam", 'Просил не беспокоить': "Bezovta qilmaslikni so'radi", 'Другое': 'Boshqa sabab',
  'Без причины': 'Sababsiz',
  // branches
  'Ташкент': 'Toshkent', 'Самарканд': 'Samarqand', 'Бухара': 'Buxoro', 'Фергана': "Farg'ona", 'Наманган': 'Namangan', 'Андижан': 'Andijon', 'Онлайн': 'Onlayn',
}
export const nameUz = (name) => NAMES[name]

// [Russian, Uzbek]; {…} stands for any text and is carried over
const compile = (pairs) => pairs.map(([ru, uz]) => [
  new RegExp(`^${ru.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\w+\}/g, '([\\s\\S]*?)')}$`), uz])
const lookup = (rules, text) => {
  for (const [re, uz] of rules) {
    const found = re.exec(String(text || '').trim())
    if (found) return uz.replace(/\{(\d)\}/g, (_, i) => nameUz(found[i]) || (found[i] ?? ''))
  }
  return ''
}

const SOURCES = { 'комментарий в Instagram': 'Instagram izohi', 'лендинг': 'lending', 'звонок': "qo'ng'iroq", 'вручную': "qo'lda", 'источник неизвестен': "manba noma'lum" }
const SYSTEM = compile([
  ['ИИ-агент включён в чате', 'Chatda AI-agent yoqildi'], ['ИИ-агент передал чат менеджеру: {r}', 'AI-agent chatni menejerga topshirdi: {1}'],
  ['Чат забрал сотрудник, ИИ-агент молчит', 'Chatni xodim oldi, AI-agent jim'], ['ИИ-агент выключен в чате', "Chatda AI-agent o'chirildi"],
  ['Продажа подтверждена: оплачен месяц курса', "Sotuv tasdiqlandi: kursning bir oyi to'langan"],
  ['Бронь: есть оплата, но это ещё не продажа', "Bron: to'lov bor, lekin bu hali sotuv emas"],
  ['Оплата отменена, сделка возвращена в работу', "To'lov bekor qilindi, bitim ishga qaytarildi"],
  ['Файл: {f}', 'Fayl: {1}'],
  ['Объединены сделки: {l}', 'Bitimlar birlashtirildi: {1}'], ['Объединены контакты: {l}', 'Kontaktlar birlashtirildi: {1}'],
  // automation (server/src/crm/distribution.js, touch.js, lessons.js, returns.js, watch.js)
  ['Заявка передана: {n} — уже вёл этого клиента', "Ariza {1}ga berildi: bu mijoz bilan avval ishlagan"],
  ['Заявка распределена: {n} — по очереди среди тех, кто на линии', "Ariza {1}ga berildi: liniyadagilar orasida navbat bo'yicha"],
  ['Заявка ждёт в «Неразобранном»: у всех менеджеров на линии уже предел заявок без ответа', "Ariza «Saralanmagan»da kutmoqda: liniyadagi hamma menejerlarda javobsiz arizalar chegarasi to'lgan"],
  ['Заявка ждёт в «Неразобранном»: никого нет на линии', "Ariza «Saralanmagan»da kutmoqda: liniyada hech kim yo'q"],
  ['Нет ответа {m} мин рабочего времени: заявка передана от {a} к {b}', "{1} daqiqa ish vaqtida javob yo'q: ariza {2}dan {3}ga o'tkazildi"],
  ['Нет ответа {m} мин рабочего времени. Заявку уже передавали {n} раза — решает руководитель', "{1} daqiqa ish vaqtida javob yo'q. Ariza {2} marta o'tkazilgan — rahbar hal qiladi"],
  ['Нет ответа {m} мин рабочего времени, передать некому — решает руководитель', "{1} daqiqa ish vaqtida javob yo'q, o'tkazadigan odam yo'q — rahbar hal qiladi"],
  ['Взято в работу: клиенту написали', 'Ishga olindi: mijozga yozildi'], ['Взято в работу: был звонок с клиентом', "Ishga olindi: mijoz bilan qo'ng'iroq bo'ldi"],
  ['Дольше нормы на этапе «{s}» ({n} дн.): поставлена задача', "«{1}» bosqichida me'yordan uzoq ({2} kun): vazifa qo'yildi"],
  ['Запись на открытый урок: {d}', 'Ochiq darsga yozildi: {1}'], ['Урок перенесён: {d}', "Dars ko'chirildi: {1}"],
  ['Пришёл на открытый урок {d}', 'Ochiq darsga keldi: {1}'], ['Не пришёл на открытый урок {d}, уже {n}-й раз', 'Ochiq darsga kelmadi: {1}, {2}-marta'],
  ['Не пришёл на открытый урок {d}', 'Ochiq darsga kelmadi: {1}'], ['Запись на урок {d} отменена', 'Darsga yozilish bekor qilindi: {1}'],
  ['Отметка об уроке {d} снята', 'Dars belgisi olib tashlandi: {1}'], ['Клиент подтвердил урок {d}', 'Mijoz darsni tasdiqladi: {1}'],
  ['Напоминание об уроке {d} отправлено в Telegram', 'Dars haqida eslatma Telegramga yuborildi: {1}'],
  ['Пора вернуться к клиенту: отказ «{r}» от {d}, клиент назвал дату {e}', "Mijozga qaytish vaqti: {2} da rad etgan («{1}»), {3} sanasini aytgan"],
  ['Пора вернуться к клиенту: отказ «{r}» от {d}', "Mijozga qaytish vaqti: {2} da rad etgan («{1}»)"],
  ['Клиент просил вернуться {d}: сделка снова в работе', "Mijoz {1} da qaytishni so'ragan: bitim yana ishda"], ['Клиент ответил', 'Mijoz javob berdi'],
  ['Окончательный отказ: {n} попыток связаться без ответа', 'Butunlay rad etdi: {1} marta urinish javobsiz qoldi'],
  ['Возврат взят в работу: был звонок или сообщение', "Qaytarish ishga olindi: qo'ng'iroq yoki xabar bo'ldi"],
  ['Клиент вернулся: новая сделка из «Возврата лидов»', 'Mijoz qaytdi: «Lidlarni qaytarish»dan yangi bitim'],
  ['Вернули в продажу: создана новая сделка', 'Sotuvga qaytarildi: yangi bitim ochildi'],
  ['Клиент обратился сам: создана новая сделка', "Mijoz o'zi murojaat qildi: yangi bitim ochildi"],
  ['Клиент из «Возврата лидов» обратился сам', "«Lidlarni qaytarish»dagi mijoz o'zi murojaat qildi"],
  // payment schedules (server/src/crm/plans.js)
  ['Контроль доплат: оплачен месяц курса, есть остаток', "To'lovlar nazorati: kursning bir oyi to'langan, qoldiq bor"],
  ['Обещание выполнено: оплата получена', "Va'da bajarildi: to'lov tushdi"],
  ['Обещание нарушено: до {d} не оплачено {s} сум', "Va'da buzildi: {1} gacha {2} so'm to'lanmadi"],
  ['Обещал оплатить {s} сум до {d}', "{2} gacha {1} so'm to'lashga va'da berdi"],
  ['График доплат изменён: {r}', "To'lov jadvali o'zgartirildi: {1}"], ['График доплат изменён', "To'lov jadvali o'zgartirildi"],
  ['Срок оплаты перенесён с {a} на {b}: {r}', "To'lov muddati {1} dan {2} ga ko'chirildi: {3}"],
  ['Запрос руководителю: перенести срок с {a} на {b} — {r}', "Rahbarga so'rov: muddatni {1} dan {2} ga ko'chirish — {3}"],
  ['Запрос руководителю: заморозить на {n} дн. — {r}', "Rahbarga so'rov: {1} kunga muzlatish — {2}"],
  ['Запрос руководителю: расторгнуть договор — {r}', "Rahbarga so'rov: shartnomani bekor qilish — {1}"],
  ['Отказ: перенести срок с {a} на {b}{r}', "Rad etildi: muddatni {1} dan {2} ga ko'chirish{3}"],
  ['Отказ: заморозить на {n} дн.{r}', 'Rad etildi: {1} kunga muzlatish{2}'],
  ['Отказ: расторгнуть договор{r}', 'Rad etildi: shartnomani bekor qilish{1}'],
  ['Заморозка до {d}, сроки сдвинуты на {n} дн. Причина: {r}', '{1} gacha muzlatildi, muddatlar {2} kunga surildi. Sabab: {3}'],
  ['Ученик вернулся из заморозки', "O'quvchi muzlatishdan qaytdi"],
  ['Договор расторгнут: {r}. Без возврата', 'Shartnoma bekor qilindi: {1}. Qaytarishsiz'],
  ['Договор расторгнут: {r}. К возврату {s} сум', "Shartnoma bekor qilindi: {1}. Qaytariladi: {2} so'm"],
  ['Возврат проведён: {s} сум', "Pul qaytarildi: {1} so'm"],
])
// Tasks the system sets itself; a person's own text finds no pair and stays as typed
const TASKS = compile([
  ['Перезвонить: пропущенный звонок с номера {p} ({n})', "Qayta qo'ng'iroq qilish: {1} raqamidan o'tkazib yuborilgan qo'ng'iroq ({2})"], ['Перезвонить: пропущенный звонок с номера {p}', "Qayta qo'ng'iroq qilish: {1} raqamidan o'tkazib yuborilgan qo'ng'iroq"],
  ['Перезвонить: пропущенный звонок ({n})', "Qayta qo'ng'iroq qilish: o'tkazib yuborilgan qo'ng'iroq ({1})"], ['Перезвонить: пропущенный звонок', "Qayta qo'ng'iroq qilish: o'tkazib yuborilgan qo'ng'iroq"],
  ['Сделка стоит на этапе «{s}» дольше нормы ({n} дн.): решить, что дальше', "Bitim «{1}» bosqichida me'yordan uzoq turibdi ({2} kun): keyingi qadamni hal qilish"],
  ['Клиент не пришёл на урок второй раз: договориться о новом или закрыть сделку', 'Mijoz ikkinchi marta darsga kelmadi: yangisini kelishish yoki bitimni yopish'],
  ['Перенести урок: клиент не пришёл', "Darsni ko'chirish: mijoz kelmadi"],
  ['Урок {d} отменён: предупредить клиента и записать на другой', 'Dars bekor qilindi ({1}): mijozni ogohlantirish va boshqasiga yozish'],
  ['Позвонить и подтвердить открытый урок: {d}', "Qo'ng'iroq qilib, ochiq darsni tasdiqlash: {1}"],
  ['Связаться с клиентом: он просил вернуться сегодня', "Mijoz bilan bog'lanish: bugun qaytishni so'ragan"],
  ['Сегодня срок оплаты: {s} сум. Напомнить и принять оплату', "Bugun to'lov muddati: {1} so'm. Eslatish va to'lovni qabul qilish"],
  ['Позвонить: просрочена оплата {s} сум, срок был {d}', "Qo'ng'iroq qilish: {1} so'm to'lov kechikdi, muddat {2} edi"],
  ['{n}: просрочка больше недели, {s} сум. Решить: перенос срока, закрытие LMS, заморозка или расторжение', "{1}: bir haftadan ko'p kechikish, {2} so'm. Hal qilish: muddatni ko'chirish, LMSni yopish, muzlatish yoki bekor qilish"],
  ['{n}: риск ухода — просрочена оплата и 3 пропуска подряд', "{1}: ketish xavfi — to'lov kechikkan va ketma-ket 3 dars qoldirilgan"],
  ['Заморозка заканчивается {d}: договориться о возвращении и оплате', "Muzlatish {1} da tugaydi: qaytish va to'lovni kelishish"],
  ['Запрос на согласование: перенести срок с {a} на {b} — {n}. Причина: {r}', "Kelishish so'rovi: muddatni {1} dan {2} ga ko'chirish — {3}. Sabab: {4}"],
  ['Запрос на согласование: заморозить на {k} дн. — {n}. Причина: {r}', "Kelishish so'rovi: {1} kunga muzlatish — {2}. Sabab: {3}"],
  ['Запрос на согласование: расторгнуть договор — {n}. Причина: {r}', "Kelishish so'rovi: shartnomani bekor qilish — {1}. Sabab: {2}"],
  ['Провести возврат {s} сум: {n} (CRM → «Доплаты» → «Запросы»)', "{1} so'm qaytarish: {2} (CRM → «Qo'shimcha to'lovlar» → «So'rovlar»)"],
  ['{w}. Напомнить об оплате: {n}, {s} сум до {d}', "To'lovni eslatish: {2}, {3} so'm, muddat {4}. Telegram xabari yetib bormaydi"],
])
export const taskTextUz = (text) => lookup(TASKS, text)
export function systemTextUz(text) {
  const repeat = /^Повторная заявка \((.*?)\)([\s\S]*)$/.exec(String(text || ''))
  if (repeat) return `Takroriy ariza (${SOURCES[repeat[1]] || repeat[1]})${repeat[2]}`
  return lookup(SYSTEM, text)
}

const FIELDS = { 'курс': 'kurs', 'филиал': 'filial', 'формат': 'format', 'сумму': 'summa' }
const ERRORS = compile([
  // moving from amoCRM
  ['Проверка или перенос уже идёт', "Tekshiruv yoki ko'chirish allaqachon ketmoqda"], ['Импорт уже запущен на сервере. Дождитесь его окончания', "Import serverda allaqachon ishlayapti. Tugashini kuting"],
  ['Школа уже работает в CRM: перенос из amoCRM вернул бы старые данные поверх новых', "Maktab allaqachon CRMda ishlaydi: amoCRMdan ko'chirish eski ma'lumotlarni yangilarining ustiga qo'ygan bo'lardi"],
  ['Работа несколько раз прервалась. Запустите её ещё раз', 'Ish bir necha marta uzildi. Uni qayta ishga tushiring'], ['Внутренняя ошибка. Подробности в журнале сервера', "Ichki xato. Tafsilotlar server jurnalida"],
  ['amoCRM временно закрыл доступ из-за частых запросов. Повторите через час', "amoCRM tez-tez so'rovlar sababli vaqtincha kirishni yopdi. Bir soatdan keyin takrorlang"],
  ['amoCRM не принимает ключ доступа. Обновите его в «Интеграциях»', "amoCRM kirish kalitini qabul qilmayapti. Uni «Integratsiyalar»da yangilang"],
  ['amoCRM не отвечает ({p}). Повторите позже', 'amoCRM javob bermayapti ({1}). Keyinroq takrorlang'], ['amoCRM ответил {s} на {p}', 'amoCRM {1} javobini berdi: {2}'],
  ['Выберите филиалы, которые работают в CRM', 'CRMda ishlaydigan filiallarni tanlang'], ['Выберите, что объединить', 'Nimani birlashtirishni tanlang'], ['Проверка не найдена', 'Tekshiruv topilmadi'],
  ['Объединить можно только открытые сделки одного клиента в одной воронке', "Faqat bitta mijozning bitta voronkadagi ochiq bitimlarini birlashtirish mumkin"],
  ['Сделки привязаны к разным ученикам', "Bitimlar har xil o'quvchilarga bog'langan"], ['У сделки «{t}» есть оплата или график — она должна остаться главной', "«{1}» bitimida to'lov yoki jadval bor — u asosiy bo'lib qolishi kerak"],
  ['Укажите, с какого дня выгрузить сделки', 'Bitimlarni qaysi kundan yuklab olishni kiriting'],
  // reports
  ['Отчёты CRM выключены', "CRM hisobotlari o'chirilgan"], ['Этот отчёт недоступен', 'Bu hisobot sizga ochiq emas'], ['Отчёт не найден', 'Hisobot topilmadi'],
  // chats
  ['Раздел «Чаты» выключен', "«Chatlar» bo'limi o'chirilgan"], ['Сначала включите «Чаты»', 'Avval «Chatlar»ni yoqing'], ['Чат не найден', 'Chat topilmadi'],
  ['Сообщение не найдено', 'Xabar topilmadi'], ['Пустое сообщение', "Bo'sh xabar"], ['Пустой файл', "Bo'sh fayl"], ['Шаблон не найден', 'Shablon topilmadi'], ['Напишите текст шаблона', 'Shablon matnini yozing'],
  ['Канал не найден', 'Kanal topilmadi'], ['Канал отключён', 'Kanal uzilgan'], ['Канал не работает: подключите его заново в настройках', 'Kanal ishlamayapti: uni sozlamalarda qayta ulang'],
  ['Отправка из CRM выключена: канал пока только принимает сообщения', "CRMdan yuborish o'chirilgan: kanal hozircha faqat xabarlarni qabul qiladi"], ['Канал пока только принимает сообщения', 'Kanal hozircha faqat xabarlarni qabul qiladi'],
  ['Прошло больше 24 часов с последнего сообщения клиента. Instagram не разрешает писать, пока клиент не напишет сам', "Mijozning oxirgi xabaridan 24 soatdan ko'p o'tdi. Mijoz o'zi yozmaguncha Instagram yozishga ruxsat bermaydi"],
  ['Клиент ещё не писал в личные сообщения', 'Mijoz hali shaxsiy xabar yozmagan'], ['На этот комментарий уже отправлен личный ответ: Instagram разрешает один', 'Bu izohga shaxsiy javob yuborilgan: Instagram faqat bittasiga ruxsat beradi'],
  ['Прошло больше 7 дней: ответить лично на комментарий уже нельзя', "7 kundan ko'p o'tdi: izohga shaxsiy javob berib bo'lmaydi"], ['Личный ответ на комментарий — одно сообщение до 1000 байт (около 500 русских букв)', "Izohga shaxsiy javob — 1000 baytgacha bitta xabar (taxminan 1000 lotin harfi)"],
  ['Instagram принимает фото JPG и PNG, видео, аудио и PDF', 'Instagram JPG va PNG rasm, video, audio va PDF qabul qiladi'], ['Файл слишком большой для этого канала', 'Fayl bu kanal uchun juda katta'],
  ['На комментарий можно ответить только текстом', 'Izohga faqat matn bilan javob berish mumkin'], ['Это не комментарий клиента', 'Bu mijozning izohi emas'], ['Удалять комментарии может руководитель или SMM', "Izohlarni rahbar yoki SMM o'chira oladi"],
  ['Это сообщение не требует повтора', 'Bu xabarni takrorlash kerak emas'], ['Instagram отказал: {e}', 'Instagram rad etdi: {1}'], ['Файл из чата удаляется вместе с сообщением', "Chatdagi fayl xabar bilan birga o'chadi"],
  ['На сервере не задан API_DOMAIN', "Serverda API_DOMAIN ko'rsatilmagan"], ['Неизвестный адрес сайта', "Sayt manzili noma'lum"], ['Сначала сохраните данные приложения Meta', "Avval Meta ilovasi ma'lumotlarini saqlang"], ['Укажите App Secret', 'App Secretni kiriting'],
  ['Это бот для учеников: через него идут уведомления и вход. Для чатов нужен отдельный бот', "Bu o'quvchilar boti: u orqali bildirishnomalar va kirish ishlaydi. Chatlar uchun alohida bot kerak"], ['Это не похоже на ключ бота. Его выдаёт @BotFather', "Bu bot kalitiga o'xshamaydi. Uni @BotFather beradi"],
  ['Ключ не подходит: проверьте, что он скопирован целиком', "Kalit to'g'ri kelmadi: u to'liq nusxalanganini tekshiring"], ['Этот аккаунт уже подключён в другой школе', 'Bu akkaunt boshqa maktabga ulangan'], ['Не получилось: {e}', "Bo'lmadi: {1}"],
  ['Не получилось подключить Instagram', "Instagramni ulab bo'lmadi"], ['Meta не передала ни одного аккаунта Instagram. Повторите вход и отметьте аккаунт школы', 'Meta birorta ham Instagram akkauntini bermadi. Qayta kiring va maktab akkauntini belgilang'],
  // automation, open lessons, returns
  ['Правило не найдено', 'Qoida topilmadi'], ['Число от {a} до {b}', '{1} dan {2} gacha son'],
  ['Проверьте рабочие часы: конец дня позже начала', 'Ish vaqtini tekshiring: kun oxiri boshidan keyin'], ['Нужен хотя бы один рабочий день', 'Kamida bitta ish kuni kerak'],
  ['Распределение заявок выключено', "Arizalarni taqsimlash o'chirilgan"], ['Сотрудник не найден', 'Xodim topilmadi'],
  ['Сотрудник не участвует в распределении заявок', 'Xodim arizalarni taqsimlashda qatnashmaydi'],
  ['Открытые уроки не включены', 'Ochiq darslar yoqilmagan'], ['Урок не найден', 'Dars topilmadi'], ['Запись не найдена', 'Yozuv topilmadi'],
  ['Уроки создаёт руководитель или администратор филиала', 'Darslarni rahbar yoki filial administratori yaratadi'],
  ['Укажите дату и время урока', 'Dars sanasi va vaqtini kiriting'], ['Дата урока уже прошла', "Dars sanasi o'tib ketgan"],
  ['Урок отменён', 'Dars bekor qilingan'], ['Урок уже начался', 'Dars boshlangan'], ['Урок ещё не начался', 'Dars hali boshlanmagan'],
  ['На этом уроке нет свободных мест', "Bu darsda bo'sh joy yo'q"], ['Уже записано {n}: мест не может быть меньше', "Allaqachon {1} kishi yozilgan: joylar bundan kam bo'lmaydi"],
  ['Записать можно только открытую сделку «Первичной продажи»', '«Birinchi sotuv»dagi ochiq bitimnigina yozish mumkin'],
  ['Эта запись уже закрыта', 'Bu yozuv yopilgan'], ['Неизвестный статус', "Noma'lum holat"],
  ['Клиентов, которые просили не беспокоить, возвращать нельзя', "Bezovta qilmaslikni so'raganlarni qaytarib bo'lmaydi"],
  ['Укажите дату, когда вернуться к клиенту', 'Mijozga qaytish sanasini kiriting'],
  // erasing a person's data
  ['Введите не меньше трёх букв имени или пяти цифр телефона', 'Ismning kamida uchta harfini yoki telefonning beshta raqamini kiriting'],
  ['Часть карточек уже удалена. Найдите человека заново', "Kartalarning bir qismi allaqachon o'chirilgan. Odamni qaytadan toping"],
  ['Сначала завершите обучение: есть открытый доступ к урокам или незакрытый график доплат', "Avval o'qishni yakunlang: darslarga kirish ochiq yoki to'lov jadvali yopilmagan"],
  // payment schedules
  ['Графики доплат выключены', "To'lov jadvallari o'chirilgan"], ['Суммы видит менеджер или руководитель', "Summalarni menejer yoki rahbar ko'radi"],
  ['Ученик не найден', "O'quvchi topilmadi"], ['Запрос не найден', "So'rov topilmadi"], ['У ученика нет графика доплат', "O'quvchining to'lov jadvali yo'q"],
  ['Всё оплачено: переносить и обещать нечего', "Hammasi to'langan: ko'chiradigan yoki va'da qiladigan narsa yo'q"],
  ['Остатка нет: график не нужен', "Qoldiq yo'q: jadval kerak emas"], ['Сумма частей должна равняться остатку: {s} сум', "Qismlar summasi qoldiqqa teng bo'lishi kerak ({1} so'm)"],
  ['Проверьте даты и суммы частей', 'Qismlarning sana va summalarini tekshiring'], ['График уже есть: срок меняется переносом', "Jadval bor: muddat ko'chirish orqali o'zgaradi"],
  ['Дата обещания не может быть в прошлом', "Va'da sanasi o'tgan kun bo'lishi mumkin emas"],
  ['Обещание — не дальше {n} дней. Если нужно больше, перенесите срок', "Va'da — {1} kundan uzoq emas. Ko'proq kerak bo'lsa, muddatni ko'chiring"],
  ['Укажите сумму обещания', "Va'da summasini kiriting"], ['Сумма обещания больше остатка', "Va'da summasi qoldiqdan katta"],
  ['Эта часть уже оплачена', "Bu qism allaqachon to'langan"], ['Укажите причину переноса', "Ko'chirish sababini yozing"], ['Укажите причину', 'Sababni yozing'],
  ['Новый срок должен быть позже старого и не в прошлом', "Yangi muddat eskisidan keyin bo'lishi va o'tgan kun bo'lmasligi kerak"],
  ['Заморозка — от 1 до 180 дней', 'Muzlatish — 1 dan 180 kungacha'], ['Ученик уже заморожен', "O'quvchi allaqachon muzlatilgan"], ['Ученик не заморожен', "O'quvchi muzlatilmagan"],
  ['Проверьте дату последнего занятия', 'Oxirgi dars sanasini tekshiring'], ['Такой запрос уже ждёт решения', "Bunday so'rov allaqachon qaror kutmoqda"],
  ['Сумма возврата не может быть больше оплаченного', "Qaytarish summasi to'langandan ko'p bo'lishi mumkin emas"], ['По этому запросу уже есть решение', "Bu so'rov bo'yicha qaror bor"],
  ['Возврат этому ученику не согласован', "Bu o'quvchiga pul qaytarish kelishilmagan"], ['Возврат уже проведён', 'Pul allaqachon qaytarilgan'],
  ['Вернуть из заморозки может руководитель', 'Muzlatishdan rahbar qaytaradi'], ['Возврат проводит финансист', 'Pulni moliyachi qaytaradi'], ['Решение принимает руководитель', 'Qarorni rahbar qabul qiladi'],
  ['В «Контроле постоплат» сделки двигает система: по графику и оплатам', "«To'lovlar nazorati»da bitimlarni tizim harakatlantiradi: jadval va to'lovlar bo'yicha"],
  ['Этап этой сделки определяют оплаты ученика — сменить ученика нельзя', "Bu bitim bosqichini o'quvchining to'lovlari belgilaydi — o'quvchini almashtirib bo'lmaydi"],
  ['Пока есть остаток, сделку «Контроля постоплат» удалить нельзя', "Qoldiq bor ekan, «To'lovlar nazorati» bitimini o'chirib bo'lmaydi"],
  ['Нет связи с сервером', "Server bilan aloqa yo'q"],
  ['Сделка не найдена', 'Bitim topilmadi'], ['Контакт не найден', 'Kontakt topilmadi'], ['Задача не найдена', 'Vazifa topilmadi'],
  ['Этап не найден', 'Bosqich topilmadi'], ['Воронка не найдена', 'Voronka topilmadi'], ['Поле не найдено', 'Maydon topilmadi'],
  ['Файл не найден', 'Fayl topilmadi'], ['Файл не найден на диске', 'Fayl diskda topilmadi'], ['Причина не найдена', 'Sabab topilmadi'],
  ['Причина отказа не найдена', 'Rad etish sababi topilmadi'], ['Звонок не найден', "Qo'ng'iroq topilmadi"],
  ['У звонка нет записи', "Qo'ng'iroqning yozuvi yo'q"], ['Запись недоступна', 'Yozuv mavjud emas'],
  ['Раздел «Звонки» выключен или недоступен', "«Qo'ng'iroqlar» bo'limi o'chirilgan yoki sizga ochiq emas"], ['Телефония не отвечает. Попробуйте ещё раз', "Telefoniya javob bermayapti. Qayta urinib ko'ring"],
  ['Звонок из CRM выключен', "CRMdan qo'ng'iroq o'chirilgan"], ['Из CRM можно звонить только на номера Узбекистана', "CRMdan faqat O'zbekiston raqamlariga qo'ng'iroq qilish mumkin"],
  ['В вашей карточке сотрудника не указан добавочный номер', "Xodim kartangizda ichki raqam ko'rsatilmagan"], ['OnlinePBX не настроен', 'OnlinePBX sozlanmagan'],
  ['OnlinePBX не настроен: заполните домен и ключ в «Интеграциях»', "OnlinePBX sozlanmagan: «Integratsiyalar»da domen va kalitni to'ldiring"],
  ['OnlinePBX не начал звонок. Позвоните с телефона', "OnlinePBX qo'ng'iroqni boshlamadi. Telefondan qo'ng'iroq qiling"],
  ['Период не больше трёх месяцев', 'Davr uch oydan oshmasin'],
  ['Клиент с таким телефоном не найден', 'Bunday telefonli mijoz topilmadi'],
  ['Клиент уже в работе у другого менеджера', 'Mijoz bilan boshqa menejer ishlayapti'],
  ['Контакт с таким телефоном уже есть', 'Bunday telefonli kontakt bor'],
  ['Этот телефон уже у другого контакта — объедините их', 'Bu telefon boshqa kontaktda bor — ularni birlashtiring'],
  ['Эта сделка вам уже доступна', 'Bu bitim sizga allaqachon ochiq'],
  ['Некому передать запрос: обратитесь к руководителю', "So'rovni yuboradigan odam yo'q: rahbarga murojaat qiling"],
  ['У клиента уже есть открытая сделка в этой воронке', 'Mijozda bu voronkada ochiq bitim bor'],
  ['Нет доступа к CRM', "CRMga kirish huquqi yo'q"], ['Доступен только просмотр', "Faqat ko'rish mumkin"],
  ['Сделки доступны только для просмотра', "Bitimlarni faqat ko'rish mumkin"], ['Это может руководитель', 'Buni rahbar qila oladi'],
  ['Это может только владелец или администратор', 'Buni faqat egasi yoki administrator qila oladi'],
  ['Удалять сделки может руководитель', "Bitimlarni rahbar o'chira oladi"], ['Выгружать сделки может руководитель', 'Bitimlarni rahbar yuklab ola oladi'],
  ['Настраивать CRM может руководитель', 'CRMni rahbar sozlay oladi'], ['Причины отказа меняет руководитель', "Rad etish sabablarini rahbar o'zgartiradi"],
  ['Назначить другого ответственного может руководитель', "Boshqa mas'ulni rahbar tayinlay oladi"],
  ['Сумму меняет менеджер или руководитель', "Summani menejer yoki rahbar o'zgartiradi"],
  ['Удалить файл может тот, кто его загрузил, или руководитель', "Faylni yuklagan odam yoki rahbar o'chira oladi"],
  ['Поставьте следующую задачу или закройте сделку', "Keyingi vazifani qo'ying yoki bitimni yoping"],
  ['Для этапа «{s}» заполните: {f}', "«{1}» bosqichi uchun to'ldiring: {2}"],
  ['На этап «{s}» сделку переводит система по оплате и договору', "«{1}» bosqichiga bitimni to'lov va shartnoma bo'yicha tizim o'tkazadi"],
  ['По сделке есть оплата — дальше её двигает система. Закрыть в отказ можно', "Bitimda to'lov bor — uni endi tizim suradi. Rad etib yopish mumkin"],
  ['Сделка закрыта оплатой. Чтобы вернуть её, отмените платёж в «Финансах»', "Bitim to'lov bilan yopilgan. Qaytarish uchun «Moliya»da to'lovni bekor qiling"],
  ['Этап этой сделки определяют оплаты ученика — сменить ученика нельзя', "Bu bitim bosqichini o'quvchi to'lovlari belgilaydi — o'quvchini almashtirib bo'lmaydi"],
  ['Сделка не переезжает между воронками', "Bitim voronkalar orasida ko'chmaydi"],
  ['Сначала примените новые этапы воронок', "Avval voronkalarning yangi bosqichlarini qo'llang"],
  ['Это обязательный этап: его можно переименовать, но не удалить и не сделать другим', "Bu majburiy bosqich: nomini o'zgartirish mumkin, o'chirib yoki almashtirib bo'lmaydi"],
  ['На этапе {n} сделок — сначала перенесите их', "Bosqichda {1} ta bitim bor — avval ularni ko'chiring"],
  ['У контакта есть чат. Удалить его вместе с перепиской может владелец: «Удаление данных»', "Kontaktda chat bor. Uni yozishmalar bilan birga faqat ega o'chira oladi: «Ma'lumotlarni o'chirish»"],
  ['У контакта {n} сделок — сначала удалите или перенесите их', "Kontaktda {1} ta bitim bor — avval ularni o'chiring yoki ko'chiring"],
  ['Основную воронку убрать нельзя', "Asosiy voronkani olib tashlab bo'lmaydi"], ['Одна воронка выбрана дважды', 'Bitta voronka ikki marta tanlangan'],
  ['Воронка «{n}» уже есть — выберите её', '«{1}» voronkasi bor — uni tanlang'],
  ['Укажите причину отказа', "Rad etish sababini ko'rsating"], ['«{r}»: напишите комментарий', '«{1}»: izoh yozing'],
  ['Такая причина уже есть', 'Bunday sabab bor'], ['Больше {n} сделок — сузьте фильтр', '{1} tadan ortiq bitim — filtrni toraytiring'],
  ['Пустое примечание', "Eslatma bo'sh"], ['Пустой файл', "Fayl bo'sh"], ['Период больше 400 дней', 'Davr 400 kundan uzun'],
  ['Укажите текст и срок задачи', 'Vazifa matni va muddatini yozing'], ['Укажите текст задачи', 'Vazifa matnini yozing'],
  ['Укажите срок задачи', "Vazifa muddatini ko'rsating"], ['Неверный срок', "Muddat noto'g'ri"],
  // the school's own telephony
  ['Своя АТС выключена', "O'z ATS o'chirilgan"], ['Вам не назначен внутренний номер', "Sizga ichki raqam berilmagan"], ['Разговор уже закончился', 'Suhbat allaqachon tugagan'],
  ['Звонок ещё не дошёл до CRM. Попробуйте через минуту', "Qo'ng'iroq hali CRMga yetib kelmadi. Bir daqiqadan keyin urinib ko'ring"],
  ['Заметку некуда записать: сначала создайте сделку в «Звонках»', "Eslatmani yozadigan joy yo'q: avval «Qo'ng'iroqlar»da bitim yarating"],
  ['Сначала подключите сервер АТС', 'Avval ATS serverini ulang'], ['Сервер АТС не отвечает', 'ATS serveri javob bermayapti'], ['Своя АТС не подключена', "O'z ATS ulanmagan"],
  ['Адрес сервера АТС не подходит', "ATS serveri manzili to'g'ri kelmaydi"], ['Адрес сервера АТС должен начинаться с https://', "ATS serveri manzili https:// bilan boshlanishi kerak"],
  ['Укажите адрес сервера АТС, например pbx.вашсайт.uz', 'ATS serveri manzilini kiriting, masalan pbx.saytingiz.uz'], ['Нужно имя сервера, например pbx.вашсайт.uz', 'Server nomi kerak, masalan pbx.saytingiz.uz'],
  ['На сервере CRM не задан её адрес (API_DOMAIN)', "CRM serverida uning manzili ko'rsatilmagan (API_DOMAIN)"],
  ['Сначала включите раздел «Звонки»', "Avval «Qo'ng'iroqlar» bo'limini yoqing"], ['Сначала выключите свою АТС', "Avval o'z ATSni o'chiring"],
  ['Сервер АТС не принял подпись: подключите его заново', "ATS serveri imzoni qabul qilmadi: uni qaytadan ulang"], ['Записи своей АТС открываются в разделе «Звонки»: включите его', "O'z ATS yozuvlari «Qo'ng'iroqlar» bo'limida ochiladi: uni yoqing"],
  ['Подпись не подходит', "Imzo to'g'ri kelmadi"], ['АТС не отвечает', 'ATS javob bermayapti'], ['Сотрудника нет в телефонии', "Xodim telefoniyada yo'q"], ['Записи нет', "Yozuv yo'q"],
  ['Запись ещё готовится, попробуйте через минуту', "Yozuv hali tayyorlanmoqda, bir daqiqadan keyin urinib ko'ring"], ['Не получилось прочитать звук из файла', "Fayldagi ovozni o'qib bo'lmadi"], ['Нет такого сообщения', "Bunday xabar yo'q"],
  ['Номер школы: нужен номер Узбекистана, например +998 71 123 45 67', "Maktab raqami: O'zbekiston raqami kerak, masalan +998 71 123 45 67"], ['Мобильный: нужен номер Узбекистана, например +998 71 123 45 67', "Mobil: O'zbekiston raqami kerak, masalan +998 90 123 45 67"],
  ['Один номер указан дважды', "Bitta raqam ikki marta ko'rsatilgan"], ['Внутренний номер — от 200 до 499', 'Ichki raqam — 200 dan 499 gacha'], ['Один внутренний номер указан у двух сотрудников', "Bitta ichki raqam ikki xodimda ko'rsatilgan"],
  ['Праздник: дата в виде ГГГГ-ММ-ДД', 'Bayram: sana YYYY-OO-KK shaklida'], ['Разрешённый номер: цифры, в конце можно поставить *', "Ruxsat etilgan raqam: raqamlar, oxirida * qo'yish mumkin"],
  ['Чтобы считать расход в сумах, укажите цену минуты', "Xarajatni so'mda hisoblash uchun daqiqa narxini kiriting"], ['{w}: число от {a} до {b}', "{2} dan {3} gacha bo'lgan son kerak"],
  ['«{f}»: нужно число', '«{1}»: son kerak'], ['«{f}»: нет такого варианта', "«{1}»: bunday variant yo'q"],
])
export function errorUz(message) {
  const text = lookup(ERRORS, message)
  return text && text.replace(/: (.*)$/, (_, list) => `: ${list.split(', ').map(w => FIELDS[w] || w).join(', ')}`)
}
