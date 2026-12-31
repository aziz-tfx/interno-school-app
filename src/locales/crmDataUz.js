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
  ['Продажа подтверждена: оплачен месяц курса', "Sotuv tasdiqlandi: kursning bir oyi to'langan"],
  ['Бронь: есть оплата, но это ещё не продажа', "Bron: to'lov bor, lekin bu hali sotuv emas"],
  ['Оплата отменена, сделка возвращена в работу', "To'lov bekor qilindi, bitim ishga qaytarildi"],
  ['Файл: {f}', 'Fayl: {1}'],
  ['Объединены контакты: {l}', 'Kontaktlar birlashtirildi: {1}'],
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
  ['У контакта {n} сделок — сначала удалите или перенесите их', "Kontaktda {1} ta bitim bor — avval ularni o'chiring yoki ko'chiring"],
  ['Основную воронку убрать нельзя', "Asosiy voronkani olib tashlab bo'lmaydi"], ['Одна воронка выбрана дважды', 'Bitta voronka ikki marta tanlangan'],
  ['Воронка «{n}» уже есть — выберите её', '«{1}» voronkasi bor — uni tanlang'],
  ['Укажите причину отказа', "Rad etish sababini ko'rsating"], ['«{r}»: напишите комментарий', '«{1}»: izoh yozing'],
  ['Такая причина уже есть', 'Bunday sabab bor'], ['Больше {n} сделок — сузьте фильтр', '{1} tadan ortiq bitim — filtrni toraytiring'],
  ['Пустое примечание', "Eslatma bo'sh"], ['Пустой файл', "Fayl bo'sh"], ['Период больше 400 дней', 'Davr 400 kundan uzun'],
  ['Укажите текст и срок задачи', 'Vazifa matni va muddatini yozing'], ['Укажите текст задачи', 'Vazifa matnini yozing'],
  ['Укажите срок задачи', "Vazifa muddatini ko'rsating"], ['Неверный срок', "Muddat noto'g'ri"],
  ['«{f}»: нужно число', '«{1}»: son kerak'], ['«{f}»: нет такого варианта', "«{1}»: bunday variant yo'q"],
])
export function errorUz(message) {
  const text = lookup(ERRORS, message)
  return text && text.replace(/: (.*)$/, (_, list) => `: ${list.split(', ').map(w => FIELDS[w] || w).join(', ')}`)
}
