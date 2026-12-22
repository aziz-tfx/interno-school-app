// What the support bot says. Students get Russian or Uzbek; staff — Russian.

export const CATEGORIES = {
  platform: { ru: '💻 Платформа и уроки', uz: '💻 Platforma va darslar' },
  payment:  { ru: '💳 Оплата', uz: "💳 To'lov" },
  schedule: { ru: '📅 Расписание', uz: '📅 Dars jadvali' },
  teacher:  { ru: '👩‍🏫 Преподаватель', uz: "👩‍🏫 O'qituvchi" },
  other:    { ru: '❓ Другое', uz: '❓ Boshqa' },
}

export const T = {
  ru: {
    menu: 'Здравствуйте! Это поддержка INTERNO.\n\nВыберите тему или сразу напишите вопрос. Можно отправить фото, видео, голосовое или файл.',
    ask: 'Напишите вопрос одним или несколькими сообщениями. Можно приложить скриншот.',
    accepted: (id) => `✅ Обращение №${id} принято. Ответим здесь, в этом чате.`,
    pickCategory: '\n\nУточните тему, чтобы мы ответили быстрее:',
    categorySaved: 'Тема сохранена',
    askPhone: 'Поделитесь номером телефона, чтобы мы быстрее нашли вас в системе.',
    phoneButton: '📱 Отправить мой номер',
    phoneSaved: 'Спасибо, номер получен.',
    closed: (id) => `Обращение №${id} закрыто. Если вопрос остался, просто напишите сюда ещё раз.`,
    failed: '⚠️ Не удалось передать сообщение в поддержку. Попробуйте, пожалуйста, чуть позже.',
  },
  uz: {
    menu: "Assalomu alaykum! Bu INTERNO qo'llab-quvvatlash xizmati.\n\nMavzuni tanlang yoki savolingizni yozing. Rasm, video, ovozli xabar yoki fayl yuborishingiz mumkin.",
    ask: 'Savolingizni bir yoki bir nechta xabarda yozing. Skrinshot ham yuborishingiz mumkin.',
    accepted: (id) => `✅ №${id} murojaatingiz qabul qilindi. Javobni shu chatda yozamiz.`,
    pickCategory: '\n\nTezroq javob berishimiz uchun mavzuni tanlang:',
    categorySaved: 'Mavzu saqlandi',
    askPhone: 'Sizni tizimda tezroq topishimiz uchun telefon raqamingizni yuboring.',
    phoneButton: '📱 Raqamimni yuborish',
    phoneSaved: 'Rahmat, raqamingiz qabul qilindi.',
    closed: (id) => `№${id} murojaat yopildi. Savolingiz qolgan bo'lsa, shu yerga yana yozing.`,
    failed: "⚠️ Xabarni yuborib bo'lmadi. Iltimos, birozdan keyin qayta urinib ko'ring.",
  },
}

export const CHOOSE_LANG = 'Выберите язык / Tilni tanlang'

export const GROUP_REPLY = 'Напишите в поддержку личным сообщением: так ваши данные не увидят в группе.\n\n'
  + "Qo'llab-quvvatlash xizmatiga shaxsiy xabar yozing: ma'lumotlaringiz guruhda ko'rinmaydi."
export const GROUP_BUTTON = '💬 Поддержка / Yordam'
