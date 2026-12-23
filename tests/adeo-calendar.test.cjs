const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');

// Проверяем расчёты без подключения к настоящей CRM.
const names = ['scheduleDay', 'parseScheduleDay', 'addScheduleDays', 'scheduleWeekday', 'nextScheduleWeekday',
    'nextScheduleDelivery', 'scheduleTimestamp', 'scheduleHourLabel', 'scheduleEventToDraft', 'scheduleDraftPayload',
    'validateScheduleDraft', 'buildScheduleWeek', 'copyScheduleDrafts', 'findScheduleConflicts', 'makeSchedulePlan',
    'createScheduleAdapter', 'runSchedulePlan', 'reconcileSchedulePlan', 'findScheduleProxy', 'scheduleFingerprint', 'describeScheduleRequestError', 'makeScheduleClearPlan',
    'missingScheduleCopies', 'scheduleClearDates'];
const source = readFileSync(resolve(__dirname, '../adeo.user.js'), 'utf8').replace(
    '    installLoadingProgress();', `    globalThis.calendar = { ${names.join(',')} }; return;`
);
function setup(document = {}) {
    const context = { Date, console, document };
    vm.runInNewContext(source, context);
    return context.calendar;
}
const api = setup();
const plain = value => JSON.parse(JSON.stringify(value));
const weekdays = [0, 1, 2, 3, 4, 5];
// Урезанный ответ CRM: десять прежних правил и шесть правил с будущими экземплярами.
const crmHistory = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/crm-schedule-history.json'), 'utf8'));
const tomorrow = () => api.addScheduleDays(api.scheduleDay(), 1);
function row(date = '2026-10-27', changes = {}) {
    return { uid: '1', nfile: 7, sendDate: date, sendTime: '09:00', haveDelivery: true,
        deliveryDate: api.addScheduleDays(date, 1), deliveryHour: 15, ...changes };
}
function event(id, date, changes = {}) {
    return { ...api.scheduleDraftPayload(row(date), 127), id, weeklyScheduleId: id + 100, ...changes };
}
function group(date, entries, nfiles = [7]) {
    return { date, enabled: true, nfiles, entries };
}

function oncePlan(events, drafts, supplierId, deliveryDays, today = api.scheduleDay()) {
    const date = drafts[0].sendDate;
    return api.makeSchedulePlan(events, [{ ...group(date, drafts, drafts.map(row => row.nfile)), repeatWeekly: false }],
        { [date]: 'add' }, supplierId, deliveryDays, today);
}

test('Срок в календарных днях переносит воскресенье на понедельник', () => {
    assert.equal(api.nextScheduleDelivery(api.addScheduleDays('2026-10-23', 2), weekdays), '2026-10-26');
    assert.equal(api.nextScheduleDelivery('2026-10-24', [0, 1, 2, 3, 4]), '2026-10-26');
    assert.throws(() => api.nextScheduleDelivery('2026-10-24', [6]), /Выберите/);
});

test('Календарные вычисления учитывают високосный год и переход года', () => {
    assert.equal(api.addScheduleDays('2028-02-28', 1), '2028-02-29');
    assert.equal(api.addScheduleDays('2026-12-31', 1), '2027-01-01');
    assert.equal(api.nextScheduleWeekday('2026-10-27', 0), '2026-11-02');
    assert.throws(() => api.parseScheduleDay('2026-02-30'), /Некорректная/);
    assert.throws(() => api.parseScheduleDay('2026-1-2'), /полностью/);
});

test('Мастер показывает понедельник–воскресенье и поддерживает 20 записей в день', () => {
    const template = Array.from({ length: 20 }, (_, hour) => ({ sendTime: `${String(hour).padStart(2, '0')}:00`,
        leadDays: 0, deliveryHour: 23, haveDelivery: true }));
    const week = api.buildScheduleWeek(template, [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4], '2026-10-27', null);
    assert.deepEqual(Array.from(week, item => item.weekday), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(week.flatMap(item => item.entries).length, 140);
    assert.equal(week[5].entries[0].deliveryDate, '2026-11-02');
    assert.ok(week.every(day => day.date >= '2026-10-27'));
    assert.equal(new Set(week.flatMap(day => day.entries.map(item => item.uid))).size, 140);
    assert.throws(() => api.buildScheduleWeek([{ ...template[0], leadDays: 1.5 }], [0], weekdays, '2026-10-27', null), /целое/);
});

test('Короткая суббота: 15–16 разрешено, 16–17 требует исправления', () => {
    const draft = row('2026-10-23', { deliveryDate: '2026-10-24', deliveryHour: 15 });
    assert.equal(api.validateScheduleDraft(draft, weekdays, '2026-10-20').length, 0);
    assert.match(api.validateScheduleDraft({ ...draft, deliveryHour: 16 }, weekdays, '2026-10-20').join(), /В субботу/);
    assert.match(api.validateScheduleDraft({ ...draft, deliveryDate: '2026-10-25' }, weekdays, '2026-10-20').join(), /воскресенье/);
});

test('Нулевой срок разрешён, доставка раньше отправки запрещена', () => {
    assert.equal(api.validateScheduleDraft(row('2026-10-27', { deliveryDate: '2026-10-27' }), weekdays, '2026-10-26').length, 0);
    assert.match(api.validateScheduleDraft(row('2026-10-27', { sendTime: '16:00', deliveryDate: '2026-10-27' }), weekdays, '2026-10-26').join(), /раньше отправки/);
    assert.match(api.validateScheduleDraft(row('2026-10-27'), weekdays, '2026-10-27').join(), /будущий день/);
});

test('Копирование сдвигает все даты и сохраняет склады, исходник независим', () => {
    const entries = [row('2026-10-27'), row('2026-10-27', { uid: '2', nfile: null, haveDelivery: false, deliveryDate: '' })];
    const copy = api.copyScheduleDrafts(entries, '2026-10-27', '2026-11-04', weekdays);
    assert.equal(copy[0].sendDate, '2026-11-04');
    assert.equal(copy[0].deliveryDate, '2026-11-05');
    assert.equal(copy[1].nfile, null);
    assert.equal(copy[1].haveDelivery, false);
    copy[0].sendTime = '12:00';
    assert.equal(entries[0].sendTime, '09:00');
    const backwards = api.copyScheduleDrafts(entries, '2026-10-27', '2026-10-26', weekdays);
    assert.equal(backwards[0].deliveryDate, '2026-10-27');
});

test('Копирование выбирает ближайшую дату с учётом дней доставки, времени отправки и субботней приёмки', () => {
    const source = '2026-11-26', target = '2026-11-27', saturday = '2026-11-28', monday = '2026-11-30';
    const late = row(source, { deliveryDate: target, deliveryHour: 17 });
    const onTime = { ...late, deliveryHour: 15 };
    const beforeSend = { ...late, sendTime: '20:00', deliveryDate: source };
    const copy = (draft, days) => api.copyScheduleDrafts([draft], source, target, days)[0];
    assert.equal(copy(late, [0, 1, 2, 3, 4]).deliveryDate, monday);
    assert.equal(copy(late, weekdays).deliveryDate, monday);
    assert.equal(copy(late, weekdays).deliveryHour, 17);
    assert.equal(copy(onTime, weekdays).deliveryDate, saturday);
    assert.equal(copy(late, [5]).deliveryDate, saturday);
    assert.equal(copy(beforeSend, weekdays).deliveryDate, monday);
    assert.equal(copy(late, []).deliveryDate, saturday);
    assert.equal(late.deliveryDate, target);
});

test('Формат CRM содержит часовой пояс, последний интервал заканчивается в 23:59', () => {
    const payload = api.scheduleDraftPayload(row('2026-10-27', { deliveryHour: 23 }), 127);
    assert.match(payload.ordersAcceptedAt, /^2026-10-27T09:00:00[+-]\d\d:\d\d$/);
    assert.match(payload.orderDeliveryIntervalEnd, /^2026-10-28T23:59:00/);
    assert.equal(payload.repeatWeekly, true);
    assert.equal(payload.supplierId, 127);
    assert.equal('id' in payload, false);
    assert.equal(api.scheduleHourLabel(23), '23:00–23:59');
    assert.deepEqual(plain(api.scheduleEventToDraft({ ...payload, nfile: null })).nfile, null);
    assert.throws(() => api.scheduleEventToDraft({ ...payload, orderDeliveryIntervalStart: '2026-10-28T15:30:00' }), /нестандартный/);
});

test('Выбранная одноразовая копия создаётся на праздник независимо от повторов следующей недели', () => {
    const draft = row('2026-11-04', { nfile: null });
    const events = [event(1, '2026-11-11', { nfile: null })];
    assert.equal(api.missingScheduleCopies(events, [draft], 127).length, 1);
    const plan = oncePlan(events, [draft], 127, weekdays, '2026-11-03');
    assert.equal(plan.operations.length, 1);
    assert.deepEqual(plain(plan.operations[0]), { type: 'create', payload: {
        ...plain(api.scheduleDraftPayload(draft, 127)), repeatWeekly: false
    } });
    assert.equal(plan.operations[0].payload.nfile, null);
});

test('Разовое копирование дополняет только отсутствующие записи и блокирует пересечение на той же дате', () => {
    const drafts = [row('2026-11-04'), row('2026-11-04', { sendTime: '12:00', haveDelivery: false, deliveryDate: '' })];
    for (const weeklyScheduleId of [0, 50]) {
        const saved = event(1, '2026-11-04', { weeklyScheduleId });
        const plan = oncePlan([saved], drafts, 127, weekdays, '2026-11-03');
        assert.equal(plan.operations.length, 1);
        assert.match(plan.operations[0].payload.ordersAcceptedAt, /T12:00/);
        assert.equal(plan.operations[0].payload.orderDeliveryIntervalStart, null);
    }
    assert.throws(() => oncePlan([event(1, '2026-11-04', { nfile: null, orderDeliveryIntervalStart: null })],
        drafts, 127, weekdays, '2026-11-03'), /уже существует/);
    assert.throws(() => oncePlan([], drafts, 127, weekdays, '2026-11-04'), /будущую дату/);
});

test('Одноразовая замена удаляет только выбранный экземпляр повтора', () => {
    const events = [event(1, '2026-11-04', { weeklyScheduleId: 50 }), event(2, '2026-11-11', { weeklyScheduleId: 50 })];
    const groups = [{ ...group('2026-11-04', [row('2026-11-04')]), repeatWeekly: false }];
    const plan = api.makeSchedulePlan(events, groups, { '2026-11-04': 'replace' }, 127, weekdays, '2026-11-03');
    assert.deepEqual(Array.from(plan.operations, operation => [operation.type, operation.event?.id, operation.future]),
        [['remove', 1, false], ['create', undefined, undefined]]);
    assert.equal(plan.operations[1].payload.repeatWeekly, false);
});

test('Потерянный ответ разового копирования проверяется без повторного создания', async () => {
    const date = tomorrow();
    const draft = row(date, { haveDelivery: false, deliveryDate: '' });
    const job = oncePlan([], [draft], 127, weekdays);
    const saved = [];
    let calls = 0;
    const adapter = { async create(payload) {
        calls++; saved.push({ ...payload, id: 1, weeklyScheduleId: 0 }); throw new Error('Ответ потерян');
    }, async list() { return saved; } };
    await assert.rejects(api.runSchedulePlan(job, adapter, () => {}), /одноразовой записи/);
    assert.equal(await api.reconcileSchedulePlan(job, adapter, 127), true);
    await api.runSchedulePlan(job, adapter, () => {});
    assert.equal(calls, 1);
    assert.equal(oncePlan(saved, [draft], 127, weekdays).operations.length, 0);
    const weeklyJob = { ...job, index: 0, uncertain: true, operations: [{ type: 'create', payload: api.scheduleDraftPayload(draft, 127) }] };
    assert.equal(await api.reconcileSchedulePlan(weeklyJob, adapter, 127), false);
});

test('Замена выбирает будущий экземпляр каждого повтора, не затрагивая другой склад', () => {
    const old = event(1, '2026-10-20', { weeklyScheduleId: 50 });
    const first = event(2, '2026-10-27', { weeklyScheduleId: 50 });
    const next = event(3, '2026-11-03', { weeklyScheduleId: 50 });
    const other = event(4, '2026-10-27', { nfile: 8 });
    const once = event(5, '2026-10-27', { weeklyScheduleId: 0 });
    const plan = api.makeSchedulePlan([old, next, first, other, once], [group('2026-10-27', [row()])], { '2026-10-27': 'replace' }, 127, weekdays, '2026-10-26');
    assert.deepEqual(Array.from(plan.operations, operation => [operation.type, operation.event?.id, operation.future]), [
        ['remove', 2, true], ['remove', 5, false], ['create', undefined, undefined]
    ]);
});

test('Все склады обнаруживает и заменяет общие и отдельные правила после выбора замены', () => {
    const plan = api.makeSchedulePlan([event(1, '2026-10-27', { nfile: null }), event(2, '2026-10-27')],
        [group('2026-10-27', [row('2026-10-27', { nfile: null })], [null])], { '2026-10-27': 'replace' }, 127, weekdays, '2026-10-26');
    assert.deepEqual(Array.from(plan.operations.filter(operation => operation.type === 'remove'), operation => operation.event.id), [1, 2]);
});

test('Все склады обнаруживает конфликт даже при отсутствии записей с пустым складом', () => {
    const events = [event(1, '2026-10-27'), event(2, '2026-10-27', { nfile: 8 })];
    const groups = [group('2026-10-27', [row('2026-10-27', { nfile: null })], [null])];
    assert.equal(api.findScheduleConflicts(events, groups, '2026-10-26')[0].count, 2);
    assert.throws(() => api.makeSchedulePlan(events, groups, {}, 127, weekdays, '2026-10-26'), /Выберите действие/);
    assert.throws(() => api.makeSchedulePlan(events, groups, { '2026-10-27': 'add' }, 127, weekdays, '2026-10-26'), /уже существует/);
});

test('Замена одного склада не удаляет общее правило остальных складов', () => {
    const events = [event(1, '2026-10-27', { nfile: null })];
    const groups = [group('2026-10-27', [row()])];
    assert.equal(api.findScheduleConflicts(events, groups, '2026-10-26')[0].count, 1);
    assert.throws(() => api.makeSchedulePlan(events, groups, { '2026-10-27': 'replace' }, 127, weekdays, '2026-10-26'), /нельзя удалить/);
    assert.throws(() => api.makeSchedulePlan(events, groups, { '2026-10-27': 'add' }, 127, weekdays, '2026-10-26'), /уже существует/);
});

test('Черновик не допускает отправку всех складов и отдельного склада на одно время', () => {
    const mixed = [group('2026-10-27', [row(), row('2026-10-27', { nfile: null })], [7, null])];
    assert.throws(() => api.makeSchedulePlan([], mixed, {}, 127, weekdays, '2026-10-26'), /пересекающихся складов/);
    const separate = [group('2026-10-27', [row(), row('2026-10-27', { nfile: 8 })], [7, 8])];
    assert.equal(api.makeSchedulePlan([], separate, {}, 127, weekdays, '2026-10-26').operations.length, 2);
});

test('Нельзя сохранить неразрешённый конфликт, дубли или запись вне выбранного склада', () => {
    const entries = [event(1, '2026-10-27')];
    assert.throws(() => api.makeSchedulePlan(entries, [group('2026-10-27', [row()])], {}, 127, weekdays, '2026-10-26'), /действие/);
    assert.throws(() => api.makeSchedulePlan([], [group('2026-10-27', [row(), row()])], {}, 127, weekdays, '2026-10-26'), /две отправки/);
    assert.throws(() => api.makeSchedulePlan([], [group('2026-10-27', [row('2026-10-27', { nfile: 8 })])], {}, 127, weekdays, '2026-10-26'), /вне выбранного/);
    assert.throws(() => api.makeSchedulePlan([], [group('2026-10-27', [row()])], {}, 127, weekdays, '2026-10-27'), /уже наступила/);
});

test('При добавлении одинаковое еженедельное правило не дублируется', () => {
    const events = [event(1, '2026-10-20', { weeklyScheduleId: 50 }), event(2, '2026-10-27', { weeklyScheduleId: 50 })];
    const plan = api.makeSchedulePlan(events, [group('2026-10-27', [row()])], { '2026-10-27': 'add' }, 127, weekdays, '2026-10-26');
    assert.equal(plan.operations.length, 0);
    assert.equal(plan.skipped, 1);
    assert.throws(() => api.makeSchedulePlan(events, [group('2026-10-27', [row('2026-10-27', { deliveryHour: 14 })])], { '2026-10-27': 'add' }, 127, weekdays, '2026-10-26'), /уже существует/);
});

test('Пустой день можно очистить, пропуск не создаёт никаких операций', () => {
    const events = [event(1, '2026-10-27')];
    const groups = [group('2026-10-27', [])];
    assert.equal(api.makeSchedulePlan(events, groups, { '2026-10-27': 'replace' }, 127, weekdays, '2026-10-26').operations[0].type, 'remove');
    assert.equal(api.makeSchedulePlan(events, groups, { '2026-10-27': 'skip' }, 127, weekdays, '2026-10-26').operations.length, 0);
});

test('Замена за пределами загруженных будущих экземпляров блокируется', () => {
    assert.throws(() => api.makeSchedulePlan([event(1, '2026-10-27')], [group('2026-12-01', [row('2026-12-01')])],
        { '2026-12-01': 'replace' }, 127, weekdays, '2026-10-26'), /будущий экземпляр/);
});

test('Историческая запись без будущих экземпляров не блокирует создание нового расписания', () => {
    const plan = api.makeSchedulePlan([event(1, '2026-10-20')], [group('2026-12-01', [row('2026-12-01')])],
        {}, 127, weekdays, '2026-10-26');
    assert.deepEqual(Array.from(plan.operations, operation => operation.type), ['create']);
});

test('Ответ CRM с многолетней историей не блокирует замену шести действующих правил', () => {
    const before = JSON.stringify(crmHistory);
    const groups = [group('2026-11-02', [row('2026-11-02', { nfile: null })], [null])];
    const [conflict] = api.findScheduleConflicts(crmHistory, groups, '2026-10-27');
    assert.equal(conflict.count, 6);
    assert.equal(conflict.weekly.length, 6);
    assert.equal(conflict.historical.length, 10);
    assert.ok(conflict.weekly.every(series => series.first && api.scheduleDay(series.first.ordersAcceptedAt) === '2026-11-02'));
    const plan = api.makeSchedulePlan(crmHistory, groups, { '2026-11-02': 'replace' }, 11, weekdays, '2026-10-27');
    const removals = plan.operations.filter(operation => operation.type === 'remove');
    assert.equal(removals.length, 6);
    assert.equal(plan.operations.filter(operation => operation.type === 'create').length, 1);
    assert.ok(removals.every(operation => operation.future && api.scheduleDay(operation.event.ordersAcceptedAt) >= '2026-11-02'));
    const oldIds = new Set(conflict.historical.map(series => String(series.instances[0].weeklyScheduleId)));
    assert.ok(removals.every(operation => !oldIds.has(String(operation.event.weeklyScheduleId))));
    assert.equal(JSON.stringify(crmHistory), before);
});

test('Правило с будущими записями до выбранной даты остаётся действующим и не удаляется через старый экземпляр', () => {
    const records = [event(1, '2026-10-20', { weeklyScheduleId: 70 }), event(2, '2026-10-27', { weeklyScheduleId: 70 })];
    const groups = [group('2026-12-01', [row('2026-12-01')])];
    const [conflict] = api.findScheduleConflicts(records, groups, '2026-10-26');
    assert.equal(conflict.weekly.length, 1);
    assert.equal(conflict.historical.length, 0);
    assert.equal(conflict.weekly[0].first, undefined);
    assert.throws(() => api.makeSchedulePlan(records, groups, { '2026-12-01': 'replace' }, 127, weekdays, '2026-10-26'), /будущий экземпляр/);
});

test('Общее правило из прошлого не мешает заменять будущий день отдельного склада', () => {
    const records = [event(1, '2026-10-20', { nfile: null }), event(2, '2026-10-27')];
    const plan = api.makeSchedulePlan(records, [group('2026-10-27', [row()])], { '2026-10-27': 'replace' }, 127, weekdays, '2026-10-26');
    assert.deepEqual(Array.from(plan.operations.filter(operation => operation.type === 'remove'), operation => operation.event.id), [2]);
});

test('Адаптер использует штатные функции и отклоняет ответ другого поставщика', async () => {
    const calls = [];
    const native = { async list(id) { assert.equal(this, native); calls.push(['list', id]); return { data: [event(1, tomorrow())] }; },
        async create(payload) { calls.push(['create', payload]); }, async remove(...args) { calls.push(['remove', ...args]); } };
    const adapter = api.createScheduleAdapter({ $API: { supplier: { schedule: native } } });
    const [entry] = await adapter.list(127);
    await adapter.remove(entry, true);
    assert.deepEqual(calls[1], ['remove', 1, true]);
    native.list = async () => ({ data: [event(2, tomorrow(), { supplierId: 128 })] });
    await assert.rejects(adapter.list(127), /другого поставщика/);
    native.list = async () => ({ data: {} });
    await assert.rejects(adapter.list(127), /неизвестный формат/);
});

test('При потере ответа создание не повторяется, продолжение возможно после сверки', async () => {
    const date = tomorrow();
    const payload = api.scheduleDraftPayload(row(date, { haveDelivery: false }), 127);
    const job = { operations: [{ type: 'create', payload }, { type: 'create', payload: { ...payload, ordersAcceptedAt: api.scheduleTimestamp(date, '10:00') } }],
        index: 0, created: 0, deleted: 0, uncertain: false };
    const saved = []; let calls = 0;
    const adapter = { async create(item) { saved.push({ ...item, id: saved.length + 1, weeklyScheduleId: saved.length + 200 }); calls++; if (calls === 1) throw new Error('Ответ потерян'); },
        async list() { return saved; } };
    await assert.rejects(api.runSchedulePlan(job, adapter, () => {}), /Ответ потерян/);
    assert.equal(job.index, 0);
    await assert.rejects(api.runSchedulePlan(job, adapter, () => {}), /проверьте/);
    assert.equal(calls, 1);
    assert.equal(await api.reconcileSchedulePlan(job, adapter, 127), true);
    await api.runSchedulePlan(job, adapter, () => {});
    assert.equal(calls, 2);
    assert.equal(job.created, 2);
    assert.equal(job.index, 2);
});

test('Неподтверждённая операция остаётся заблокированной, смена поставщика останавливает отправку', async () => {
    const job = { operations: [{ type: 'create', payload: api.scheduleDraftPayload(row(tomorrow(), { haveDelivery: false }), 127) }],
        index: 0, created: 0, deleted: 0, uncertain: true };
    assert.equal(await api.reconcileSchedulePlan(job, { async list() { return []; } }, 127), false);
    assert.equal(job.uncertain, true);
    job.uncertain = false;
    let calls = 0;
    await assert.rejects(api.runSchedulePlan(job, { async create() { calls++; } }, () => { throw new Error('Поставщик изменился'); }), /изменился/);
    assert.equal(calls, 0);
});

test('Отказ 417 показывает ответ CRM и параметры записи без служебных заголовков', async () => {
    const payload = api.scheduleDraftPayload(row(tomorrow()), 127);
    const error = { message: 'Request failed with status code 417', response: { status: 417,
        data: { errors: [{ defaultMessage: 'Причина отказа от сервера' }] }, headers: { Authorization: 'секретный-заголовок' } },
        config: { headers: { Cookie: 'секретный-cookie' } } };
    const job = { operations: [{ type: 'create', payload }], index: 0, created: 0, deleted: 0, uncertain: false };
    await assert.rejects(api.runSchedulePlan(job, { async create() { throw error; } }, () => {}), /HTTP 417/);
    assert.match(job.error, /Причина отказа от сервера/);
    assert.match(job.error, /Склад: 7/);
    assert.match(job.error, /Отправка:/);
    assert.equal(job.index, 0);
    assert.equal(job.uncertain, true);
    assert.doesNotMatch(job.error, /секретный|Authorization|Cookie/);
});

test('Диагностика поддерживает текстовый ответ и ошибку удаления', () => {
    const text = api.describeScheduleRequestError({ response: { status: 417, data: 'Текст сервера' } }, { type: 'remove', event: event(1, tomorrow()) });
    assert.match(text, /удалении/);
    assert.match(text, /Текст сервера/);
    const json = api.describeScheduleRequestError({ response: { status: 417, data: '{"message":"Описание отказа"}' } }, { type: 'create' });
    assert.match(json, /Описание отказа/);
});

test('Сверка удаления проверяет все будущие экземпляры серии', async () => {
    const date = tomorrow(); const target = event(1, date); const remaining = { ...target, id: 2, ordersAcceptedAt: api.scheduleTimestamp(api.addScheduleDays(date, 7), '09:00') };
    const job = { operations: [{ type: 'remove', event: target, future: true, boundary: date }], index: 0, created: 0, deleted: 0, uncertain: true };
    assert.equal(await api.reconcileSchedulePlan(job, { async list() { return [remaining]; } }, 127), false);
    assert.equal(await api.reconcileSchedulePlan(job, { async list() { return []; } }, 127), true);
    assert.equal(job.deleted, 1);
});

test('Календарь обнаруживается через рабочее дерево Vue без __vueParentComponent', () => {
    const element = { parentElement: null };
    const proxy = { $el: element, supplier: { id: 127 } };
    const root = { __vue_app__: { _container: { _vnode: { component: { subTree: { children: [
        { component: { type: { name: 'WorkCalendarQuasar' }, proxy } }
    ] } } } } } };
    const local = setup({ querySelector: () => root });
    assert.equal(local.findScheduleProxy(element), proxy);
});

test('Снимок расписания не зависит от порядка ответа', () => {
    const a = event(1, '2026-10-27'), b = event(2, '2026-10-28');
    assert.equal(api.scheduleFingerprint([a, b]), api.scheduleFingerprint([b, a]));
    assert.notEqual(api.scheduleFingerprint([a]), api.scheduleFingerprint([{ ...a, nfile: 8 }]));
});

test('Очистка охватывает все склады, удаляет повтор один раз и сохраняет сегодняшние и прошлые записи', () => {
    const today = '2026-10-26';
    const events = [
        event(1, '2026-10-19', { weeklyScheduleId: 77 }), event(2, today, { weeklyScheduleId: 77 }),
        event(3, '2026-10-27', { weeklyScheduleId: 88 }), event(4, '2026-11-03', { weeklyScheduleId: 88 }),
        event(5, '2026-11-02', { weeklyScheduleId: 77 }), event(6, '2026-10-28', { weeklyScheduleId: 0, nfile: null }),
        event(7, today, { weeklyScheduleId: 0 }), event(8, '2026-10-25', { weeklyScheduleId: 0 }),
        event(9, '2026-10-27', { weeklyScheduleId: 99, nfile: 8 })
    ];
    const job = api.makeScheduleClearPlan(events, 127, today);
    assert.equal(job.clearing, true);
    assert.equal(job.ruleCount, 3);
    assert.equal(job.onceCount, 1);
    assert.equal(job.futureCount, 5);
    assert.deepEqual(Array.from(job.operations, operation => [operation.event.id, operation.future]), [[3, true], [9, true], [6, false], [5, true]]);
    assert.ok(job.operations.every(operation => operation.type === 'remove' && operation.boundary === '2026-10-27'));
});

test('Календарь очистки показывает текущую неделю и ещё три с переходом через Новый год', () => {
    for (const today of ['2026-12-28', '2026-12-31', '2027-01-03']) {
        const dates = api.scheduleClearDates(today);
        assert.equal(dates.length, 28);
        assert.equal(dates[0], '2026-12-28');
        assert.equal(dates[27], '2027-01-24');
        assert.equal(new Set(dates).size, 28);
    }
});

test('Выбор дат удаляет только отдельные отправки всех складов в пределах четырёх недель', () => {
    const today = '2026-12-30';
    const events = [
        event(1, '2026-12-29'), event(2, today), event(3, '2027-01-03', { weeklyScheduleId: 77 }),
        event(4, '2027-01-10', { weeklyScheduleId: 77 }), event(5, '2027-01-24', { weeklyScheduleId: 77 }),
        event(6, '2027-01-03', { weeklyScheduleId: 0, nfile: null }), event(7, '2027-01-25'),
        event(8, '2027-01-24', { nfile: 8 })
    ];
    assert.equal(api.makeScheduleClearPlan(events, 127, today, new Set()).operations.length, 0);
    const days = new Set(['2026-12-29', today, '2027-01-03', '2027-01-24', '2027-01-25']);
    const job = api.makeScheduleClearPlan(events, 127, today, days);
    assert.deepEqual([...job.clearDays], ['2027-01-03', '2027-01-24']);
    assert.deepEqual(Array.from(job.operations, op => [op.event.id, op.future]), [[3, false], [6, false], [5, false], [8, false]]);
    assert.ok(api.makeScheduleClearPlan(events, 127, today).operations.some(op => op.event.id === 7));
});

test('Очистка пустого или исторического расписания не создаёт запросов удаления', () => {
    assert.equal(api.makeScheduleClearPlan([], 127, '2026-10-26').operations.length, 0);
    const job = api.makeScheduleClearPlan([event(1, '2026-10-26'), event(2, '2026-10-19')], 127, '2026-10-26');
    assert.equal(job.operations.length, 0);
    assert.equal(job.futureCount, 0);
});

test('Очистка отклоняет записи другого поставщика и неполные данные до выполнения операций', () => {
    assert.throws(() => api.makeScheduleClearPlan([event(1, '2026-10-27', { supplierId: 128 })], 127, '2026-10-26'), /другого поставщика/);
    assert.throws(() => api.makeScheduleClearPlan([event(1, '2026-10-27', { id: null })], 127, '2026-10-26'), /отсутствует номер/);
    assert.throws(() => api.makeScheduleClearPlan([event(1, '2026-10-27', { ordersAcceptedAt: 'ошибка' })], 127, '2026-10-26'), /некорректную дату/);
});

test('Очистка после потери ответа сверяет удаление и не отправляет его повторно', async () => {
    const today = api.scheduleDay(), date = tomorrow();
    const history = event(1, api.addScheduleDays(today, -7), { weeklyScheduleId: 70 });
    let events = [history, event(2, date, { weeklyScheduleId: 70 }), event(3, api.addScheduleDays(date, 7), { weeklyScheduleId: 70 }),
        event(4, date, { weeklyScheduleId: 0, nfile: null })];
    const job = api.makeScheduleClearPlan(events, 127, today);
    const calls = [];
    const adapter = {
        async remove(target, future) {
            calls.push([target.id, future]);
            events = events.filter(item => future ? item.weeklyScheduleId !== target.weeklyScheduleId ||
                item.ordersAcceptedAt < target.ordersAcceptedAt : item.id !== target.id);
            if (calls.length === 1) throw new Error('Ответ удаления потерян');
        },
        async list() { return events; }
    };
    await assert.rejects(api.runSchedulePlan(job, adapter, () => {}), /Ответ удаления потерян/);
    assert.equal(await api.reconcileSchedulePlan(job, adapter, 127), true);
    await api.runSchedulePlan(job, adapter, () => {});
    assert.deepEqual(calls, [[2, true], [4, false]]);
    assert.equal(job.deleted, 2);
    assert.deepEqual(events.map(item => item.id), [1]);
});
