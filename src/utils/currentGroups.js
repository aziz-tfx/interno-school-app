// The school's 23 active groups as of 2026-11-28, from its own group list
// (screenshots: group, teacher, days and time, room «Комната N», lessons done,
// end date). They go into «Расписание → Кабинеты» once, through the same
// preview as the Google Sheet move (SheetImportModal): the admin sees each
// group matched against the groups, rooms and teachers already in the system
// and confirms before anything is written.
//
// Start dates: the group's name is its start date (28.08 → 28 Aug) except for
// the numbered groups (32.26, 14.26, 14.01, 9.9), whose start comes from the
// school's room sheet; 30.26 has none. The admin can change any of them in
// the preview.

const MWF = ['mon', 'wed', 'fri']
const TTS = ['tue', 'thu', 'sat']
// «Комната N» and its seats, as in the room sheet (1–4: 8, 5: 6, 6: 5)
const SEATS = { 1: 8, 2: 8, 3: 8, 4: 8, 5: 6, 6: 5 }

// name, teacher, course, modules, days, start, end, room, lessons done / total, start date, end date, language
const LIST = [
  ['32.26', 'Бехруз', 'Дизайн интерьера', 'Revit, Max, Corona', MWF, '16:00', '18:00', 6, 21, 24, '2026-10-02', '2026-12-04'],
  ['28.09', 'Бехруз', 'Дизайн интерьера', 'Max, Corona, Revit', MWF, '20:00', '22:00', 1, 22, 48, '2026-09-28', '2027-02-08', 'uz'],
  ['30.26', 'Бехруз', 'Дизайн интерьера', 'Revit, Max, Corona', TTS, '18:00', '20:00', 1, 19, 24, '', '2026-12-10'],
  ['11.11', 'Влад', 'Архитектура', '', MWF, '18:00', '20:00', 2, 7, 38, '2026-11-11', '2027-02-19'],
  ['13.11', 'Евгения', 'Дизайн интерьера', 'Revit, 3d max', MWF, '14:00', '16:00', 2, 7, 48, '2026-11-13', '2027-03-19'],
  ['12.10', 'Евгения', 'Дизайн интерьера', 'Revit, 3d max', MWF, '16:00', '18:00', 2, 21, 48, '2026-10-12', '2027-02-10'],
  ['28.08', 'Отабек', 'Дизайн интерьера', '', MWF, '10:00', '12:00', 3, 39, 48, '2026-08-28', '2026-12-18'],
  ['14.09-1', 'Отабек', 'Дизайн интерьера', '', MWF, '12:00', '14:00', 2, 33, 48, '2026-09-14', '2027-01-13'],
  ['07.10', 'Отабек', 'Архитектура', '', MWF, '14:00', '16:00', 3, 21, 48, '2026-10-07', '2027-02-10'],
  ['14.09-2', 'Отабек', 'Дизайн интерьера', '', MWF, '16:00', '18:00', 3, 33, 48, '2026-09-14', '2027-01-13'],
  ['18.09', 'Отабек', 'Архитектура', '', MWF, '18:00', '20:00', 4, 30, 48, '2026-09-18', '2027-01-20'],
  ['21.08', 'Отабек', 'Дизайн интерьера', '', MWF, '20:00', '22:00', 3, 43, 48, '2026-08-21', '2026-12-09'],
  ['08.10', 'Отабек', 'Дизайн интерьера', '', TTS, '10:00', '12:00', 2, 21, 48, '2026-10-08', '2027-02-11'],
  ['31.10', 'Отабек', 'Архитектура', '', TTS, '12:00', '14:00', 2, 9, 12, '2026-10-31', '2026-12-03'],
  ['17.10', 'Отабек', 'Архитектура', '', TTS, '18:00', '20:00', 4, 18, 48, '2026-10-17', '2027-02-18'],
  ['14.10-1', 'Хусния', 'Дизайн интерьера', '', MWF, '12:00', '14:00', 3, 23, 48, '2026-10-14', '2027-02-05'],
  ['14.10-2', 'Хусния', 'Дизайн интерьера', '', MWF, '14:00', '16:00', 1, 6, 48, '2026-10-14', '2027-03-22'],
  ['14.26', 'Хусния', 'Дизайн интерьера', '', MWF, '16:00', '18:00', 4, 44, 48, '2026-07-29', '2026-12-07'],
  ['06.10', 'Хусния', 'Дизайн интерьера', '', TTS, '10:00', '12:00', 3, 23, 48, '2026-10-06', '2027-02-06'],
  ['14.01', 'Шоахмад', 'Дизайн интерьера', '', MWF, '16:00', '18:00', 5, 18, 44, '2026-10-14', '2027-02-08'],
  ['17.08', 'Шоахмад', 'Архитектура', '', MWF, '18:00', '20:00', 5, 29, 40, '2026-08-17', '2026-12-23'],
  ['9.9', 'Шоахмад', 'Дизайн интерьера', '', TTS, '18:00', '20:00', 5, 12, 44, '2026-09-08', '2027-02-23'],
  ['15.09', 'Шоахмад', 'Дизайн интерьера', '', TTS, '20:00', '22:00', 4, 21, 44, '2026-09-15', '2027-02-02'],
]

export const CURRENT_GROUPS_SOURCE = 'current-2026-11'
export const CURRENT_GROUPS_LABEL = 'актуальные группы школы (23)'

/** The 23 groups in the item shape planImport() / the preview take. */
export function currentGroupItems() {
  return LIST.map(([name, teacher, course, modules, days, start, end, room, done, total, startDate, endDate, language]) => ({
    key: `current|${name}`,
    name,
    tgName: name,
    speaker: teacher,
    tags: modules ? [modules] : [],
    direction: course,
    students: '',
    notes: [`пройдено ${done} из ${total} уроков`],
    startDate,
    endDate,
    language: language || 'ru',
    slots: [{
      key: `${start}-${end}|${room}`, days, start, end, online: false,
      room: { name: `Комната ${room}`, short: String(room), capacity: SEATS[room] || null, online: false },
    }],
    raw: [],
  }))
}

// Аслиддин's Data analytics groups (2026-11-28, from the teacher's own list:
// start time, group = start date, how many students actually attend). The
// list names no room and no end time: lessons are taken as 2 hours, as in
// the school's room sheet, and the admin picks the room in the preview.
const ASLIDDIN = [
  // name, days, start, start date, attending
  ['19.10', MWF, '10:00', '2026-10-19', 4],
  ['02.11', MWF, '14:00', '2026-11-02', 3],
  ['25.11', MWF, '16:00', '2026-11-25', 7],
  ['11.09', MWF, '19:00', '2026-09-11', 3],
  ['14.10', MWF, '20:00', '2026-10-14', 10],
  ['24.09', TTS, '10:00', '2026-09-24', 3],
  ['22.08', TTS, '16:00', '2026-08-22', 5],
  ['24.11', TTS, '19:00', '2026-11-24', 7],
  ['10.08', TTS, '20:00', '2026-08-10', 5],
]

export const ASLIDDIN_DATA_SOURCE = 'aslidin-data-2026-11'

const plus2h = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number)
  return `${String(h + 2).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** Аслиддин's 9 Data analytics groups in the item shape planImport() takes. */
export function aslidinDataItems() {
  return ASLIDDIN.map(([code, days, start, startDate, attending]) => ({
    key: `aslidin|${code}`,
    name: `${code} data`,
    tgName: `${code} data`,
    speaker: 'Аслиддин',
    tags: [],
    direction: 'Дата аналитика',
    students: '',
    notes: [`ходят на занятия: ${attending}`],
    startDate,
    endDate: '',
    slots: [{ key: `${start}|?`, days, start, end: plus2h(start), online: false, room: null }],
    raw: [],
  }))
}
