// Мок-данные и "бизнес-логика" RoosterSUP: услуги, доступность, хранилище броней.
// В реальном проекте это была бы БД (Postgres/SQLite) + связка со складом инвентаря.
// Здесь — простое in-memory + JSON-файл, чтобы демо можно было честно потрогать.

const fs = require('fs');
const path = require('path');

const BOOKINGS_FILE = path.join(__dirname, 'bookings.json');

const SERVICES = [
  {
    id: 'sup',
    name: 'Прокат SUP-борда',
    unit: 'час',
    pricePerUnit: 1000,
    minUnits: 1,
    maxUnits: 4,
    capacityPerSlot: 15, // сколько бордов есть в наличии одновременно
  },
  {
    id: 'wake',
    name: 'Вейк-сет (катер + вейкборд, инструктор)',
    unit: 'сеанс (30 мин)',
    pricePerUnit: 2500,
    minUnits: 1,
    maxUnits: 2,
    capacityPerSlot: 1, // один катер — один сеанс одновременно
  },
];

const WORK_HOURS = { start: 10, end: 20 }; // станция работает 10:00–20:00

function loadBookings() {
  if (!fs.existsSync(BOOKINGS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(BOOKINGS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveBookings(bookings) {
  fs.writeFileSync(BOOKINGS_FILE, JSON.stringify(bookings, null, 2), 'utf8');
}

function getService(serviceId) {
  return SERVICES.find((s) => s.id === serviceId) || null;
}

function isWithinWorkHours(time, units, unit) {
  const [h, m] = time.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return false;
  const startMinutes = h * 60 + m;
  const durationMinutes = unit === 'сеанс (30 мин)' ? units * 30 : units * 60;
  const endMinutes = startMinutes + durationMinutes;
  return (
    startMinutes >= WORK_HOURS.start * 60 &&
    endMinutes <= WORK_HOURS.end * 60
  );
}

// Считаем занятость: сколько "единиц капасити" уже забронировано на дату/время для услуги.
function bookedCountAt(serviceId, date, time) {
  const bookings = loadBookings();
  return bookings
    .filter((b) => b.serviceId === serviceId && b.date === date && b.time === time && b.status === 'confirmed')
    .length;
}

function checkAvailability({ service_id, date, time, units }) {
  const service = getService(service_id);
  if (!service) {
    return { ok: false, error: `Неизвестная услуга "${service_id}". Доступные: ${SERVICES.map((s) => s.id).join(', ')}` };
  }
  units = Number(units) || service.minUnits;
  if (units < service.minUnits || units > service.maxUnits) {
    return { ok: false, error: `Для "${service.name}" допустимо от ${service.minUnits} до ${service.maxUnits} (${service.unit}).` };
  }
  if (!isWithinWorkHours(time, units, service.unit)) {
    return { ok: false, error: `Станция работает с ${WORK_HOURS.start}:00 до ${WORK_HOURS.end}:00 — выбранное время выходит за рамки.` };
  }
  const booked = bookedCountAt(service_id, date, time);
  const free = service.capacityPerSlot - booked;
  const available = free > 0;
  const price = units * service.pricePerUnit;
  return {
    ok: true,
    available,
    free_capacity: free,
    price_rub: price,
    service_name: service.name,
    unit: service.unit,
  };
}

function createBooking({ service_id, date, time, units, customer_name, customer_contact }) {
  const availability = checkAvailability({ service_id, date, time, units });
  if (!availability.ok) return availability;
  if (!availability.available) {
    return { ok: false, error: 'На это время свободных мест уже нет, предложи клиенту другое время.' };
  }
  if (!customer_name || !customer_contact) {
    return { ok: false, error: 'Нужны имя клиента и контакт (телефон или telegram) для брони.' };
  }

  const bookings = loadBookings();
  const booking = {
    id: 'RS-' + Date.now().toString(36).toUpperCase(),
    serviceId: service_id,
    serviceName: availability.service_name,
    date,
    time,
    units: Number(units) || 1,
    unit: availability.unit,
    priceRub: availability.price_rub,
    customerName: customer_name,
    customerContact: customer_contact,
    status: 'confirmed', // в v2 тут появится 'pending_payment' до вебхука от ЮKassa
    createdAt: new Date().toISOString(),
  };
  bookings.push(booking);
  saveBookings(bookings);

  return {
    ok: true,
    booking_id: booking.id,
    summary: `Бронь ${booking.id}: ${booking.serviceName}, ${booking.date} ${booking.time}, ${booking.units} × ${booking.unit}, итого ${booking.priceRub} ₽. На имя: ${booking.customerName}.`,
    note: 'Оплата и Telegram-уведомление — следующий шаг (пока бронь фиксируется без списания денег).',
  };
}

module.exports = { SERVICES, WORK_HOURS, checkAvailability, createBooking, loadBookings };
