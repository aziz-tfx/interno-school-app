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
])
export function systemTextUz(text) {
  const repeat = /^Повторная заявка \((.*?)\)([\s\S]*)$/.exec(String(text || ''))
  if (repeat) return `Takroriy ariza (${SOURCES[repeat[1]] || repeat[1]})${repeat[2]}`
  return lookup(SYSTEM, text)
}

const FIELDS = { 'курс': 'kurs', 'филиал': 'filial', 'формат': 'format', 'сумму': 'summa' }
const ERRORS = compile([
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
