/*************************************************************
 *  CALMA HOTEL — Website backend (bookings + admin panel)
 *  -----------------------------------------------------------
 *  One Google Apps Script web app does everything:
 *
 *   PUBLIC
 *   • GET  ?action=content   → the live website content (rooms, prices,
 *                              photos, journeys, settings) edited in /admin/
 *   • GET  ?action=avail&from=&to= → how many rooms of each type are
 *                              already booked per night (for "sold out")
 *   • POST {action:'book',…} → re-checks availability and re-calculates the
 *                              price (rate plan, season, promotion, taxes)
 *                              with the same engine as the website, then saves the booking as a new row in the
 *                              "Bookings" sheet, gives it a code (CLM-00001),
 *                              builds the Gold Card PDF and emails the owner.
 *
 *   ADMIN  (password protected — used by calmacairohotel.com/admin/)
 *   • login, saveContent, uploadImage, listBookings, updateBooking,
 *     changePassword
 *
 *  SETUP (once): see SETUP-GUIDE.md next to this file.
 *  After pasting a new version: Deploy ▸ Manage deployments ▸ Edit ▸
 *  Version: "New version" ▸ Deploy  (keeps the same URL).
 *************************************************************/

// ---------------------- CONFIG ----------------------
// Owner e-mail and admin password are NOT stored in this file (it is public on GitHub).
// Set them once in: Project Settings ▸ Script Properties ▸ Add property
//   OWNER_EMAIL     = the address that receives booking notifications
//   ADMIN_PASSWORD  = a strong password (12+ characters) for /admin/
var SHEET_NAME    = 'Bookings';
var DRIVE_FOLDER  = 'CALMA Gold Cards';
var IMAGES_FOLDER = 'CALMA Website Images';
var CONTENT_FILE  = 'calma-website-content.json';
var HOTEL_NAME    = 'CALMA Hotel';
var HOTEL_PHONE   = '+20 12 7373 6667';
var VOUCHER_PCT   = '15%';
var SITE_URL      = 'https://calmacairohotel.com';
// The public /exec URL of this web app (same as CALMA_BOOKING_ENDPOINT in assets/js/admin.js).
// If you ever make a NEW deployment, put its URL in Script Properties as WEB_APP_URL.
var WEB_APP_URL   = 'https://script.google.com/macros/s/AKfycbxmlRjv22igH_Oz0hV7kgKoxSJ_M7qXyo2CoejE8O90dYGQZy3NS86aFQ7UJsDgWlee/exec';
// ------------------------------------------------------

// Column order of the "Bookings" sheet (the owner's order). The last few
// technical columns are folded into a group — click "+" above them to open.
var SHEET_HEADERS = [
  'Timestamp', 'Booking Code', 'Full Name', 'Phone', 'Email',
  'Room Type', 'Guests', 'Check-in', 'Check-out', 'Nights', 'Arrival',
  'Total', 'Price Before Discount', 'Discount', 'Promotion', 'Promo Code', 'Taxes', 'Rate Plan',
  'Message', 'Gold Card', 'Trips', 'Trips Status', 'Pickup', 'Pickup Status', 'Status',
  // ▼ folded
  'Source', 'Adults', 'Children', 'Room ID'
];
var DETAIL_FROM = 'Source'; // first folded column
var BOOKING_STATUSES = ['New', 'Confirmed', 'Checked-in', 'Completed', 'Cancelled', 'No-show'];
var REQUEST_STATUSES = ['Pending', 'Approved', 'Declined', 'Thinking'];
var MAX_ROOMS = 5;               // rooms in one booking
var MAX_NIGHTS = 30;              // nights in one booking
var MAX_ROOM_NIGHTS = 40;         // rooms × nights in one booking
var MAX_LEAD_DAYS = 500;          // how far ahead a stay may start
var MAX_GUESTS_PER_ROOM = 8;      // hard ceiling if a room has no maxGuests
var LIMIT_ROOM_NIGHTS_HOUR = 80;  // room-nights the whole website may take per hour
var LIMIT_ROOM_NIGHTS_DAY = 200;  //   … and per day
var LIMIT_ACTIVE_PER_PHONE = 2;   // unconfirmed ("New") bookings one phone number may hold at once
var MIN_FORM_MS = 3000;           // a human needs a few seconds to fill the form
// An unconfirmed ("New") booking holds its room for this many hours only. After that it stops
// blocking availability until you set it to "Confirmed" — so fake bookings can't sell the hotel out.
// Change it in Script Properties: NEW_HOLD_HOURS (0 = hold forever, the old behaviour).
var NEW_HOLD_HOURS = 24;
var MAX_CONTENT_BYTES = 900000;
var CONTENT_BACKUPS = 30;         // previous versions of the website content kept in Drive
var LIMIT_UPLOADS_HOUR = 80;
// anti-spam: each booking makes a PDF and sends an e-mail, so cap them
var LIMIT_PER_GUEST_HOUR = 3;   // same phone or e-mail
var LIMIT_ALL_HOUR = 20;        // whole website
var LIMIT_ALL_DAY = 60;
var MAIL_RESERVE = 10;          // keep this many of Google's daily e-mails for other uses
var HOTEL_TZ = 'Africa/Cairo';
var BACKEND_VERSION = '2026-12-18-sec';
var ACTIVE_STATUSES = ['New', 'Confirmed', 'Checked-in', 'Completed'];

/** GET: live website content (public) or a health check. */
function doGet(e) {
  var action = e && e.parameter && e.parameter.action;
  if (action === 'content') {
    return jsonOutput({ status: 'ok', content: readContent() });
  }
  if (action === 'avail') {
    var from = String(e.parameter.from || ''), to = String(e.parameter.to || '');
    if (!isRealDate(from) || !isRealDate(to) || to <= from || CalmaPricing.nights(from, to) > 120) return jsonOutput({ status: 'error', message: 'bad-dates' });
    return jsonOutput({ status: 'ok', booked: bookedMap(from, to) });
  }
  if (action === 'card') return bookingCardPage(String(e.parameter.code || ''), String(e.parameter.sig || ''));
  if (action === 'version') return jsonOutput({ status: 'ok', version: BACKEND_VERSION });
  return ContentService.createTextOutput('CALMA Hotel website service is running (version ' + BACKEND_VERSION + ').');
}

/** POST: bookings from the website + every admin action. */
function doPost(e) {
  var data = parseIncoming(e) || {};
  var action = data.action || 'book';
  try {
    if (action === 'book') return jsonOutput(handleBooking(data));
    if (action === 'login') return jsonOutput(handleLogin(data));
    if (typeof action !== 'string' || !checkToken(data.token)) return jsonOutput({ status: 'error', message: 'not-authorised' });
    if (action === 'saveContent') return jsonOutput(saveContent(data.content));
    if (action === 'uploadImage') return jsonOutput(uploadImage(data));
    if (action === 'listBookings') return jsonOutput(listBookings(data.limit));
    if (action === 'updateBooking') return jsonOutput(updateBooking(data.row, data.status));
    if (action === 'updateRequest') return jsonOutput(updateRequest(data.row, data.field, data.status));
    if (action === 'changePassword') return jsonOutput(changePassword(data));
    return jsonOutput({ status: 'error', message: 'unknown-action' });
  } catch (err) {
    Logger.log('doPost ' + action + ' failed: ' + (err && err.stack || err)); // details stay in the log, not in the answer
    return jsonOutput({ status: 'error', message: 'server-error' });
  }
}

/** Login with a lockout. Apps Script can't see the visitor's IP, so the lock is shared:
 *  5 wrong passwords → 15 minutes locked; it keeps growing while the attack goes on. */
function handleLogin(data) {
  var pw = getAdminPassword();
  if (!pw) return { status: 'error', message: 'not-configured' };
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var cache = CacheService.getScriptCache();
    var fails = Number(cache.get('loginFails') || 0);
    if (fails >= 5) return { status: 'error', message: 'too-many-attempts' };
    if (!safeEqual(String(data.password || ''), pw)) {
      cache.put('loginFails', String(fails + 1), 900);
      Utilities.sleep(1200);
      return { status: 'error', message: 'wrong-password' };
    }
    cache.remove('loginFails');
    return { status: 'ok', token: makeToken() };
  } finally { lock.releaseLock(); }
}

/** A stolen session must not be enough to take the panel over: the current password is required. */
function changePassword(data) {
  var cur = getAdminPassword(), np = String(data.newPassword || '');
  if (!cur || !safeEqual(String(data.currentPassword || ''), cur)) { Utilities.sleep(1200); return { status: 'error', message: 'wrong-password' }; }
  if (np.length < 12 || np.length > 200) return { status: 'error', message: 'too-short' };
  if (np === cur) return { status: 'error', message: 'same-password' };
  PropertiesService.getScriptProperties().setProperty('ADMIN_PASSWORD', np); // also logs every other session out
  return { status: 'ok' };
}

// ---------------------- bookings ----------------------

/** Cleans text coming from the public form: strips control chars, caps length and
 *  neutralises spreadsheet formulas (=, +, -, @ at the start). */
function clean(v, max) {
  var t = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max || 200);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}
function safeEqual(a, b) {
  a = String(a); b = String(b);
  var d = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
function sanitizeBooking(data) {
  var email = String(data.email || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return 'bad-email';
  var phone = String(data.phone || '').trim();
  // a phone is required: every booking is confirmed on WhatsApp / by phone
  if (!/^[0-9+()\-\s.]{6,25}$/.test(phone) || phone.replace(/\D/g, '').length < 8) return 'bad-phone';
  var name = String(data.name || '').trim();
  if (name.length < 2 || /https?:|www\.|<|>/i.test(name)) return 'missing-name';
  data.name = clean(data.name, 100); data.phone = clean(phone, 25); data.email = clean(email, 120);
  data.message = clean(data.message, 1000); data.arrival = clean(data.arrival, 100);
  data.pickup = clean(data.pickup, 200); data.trips = clean(data.trips, 300);
  data.promoCode = clean(data.promoCode, 40); data.source = clean(data.source || 'Website', 40);
  return '';
}

function handleBooking(data) {
  // bots: the hidden "website" field is invisible to people; a real guest needs a few seconds on the form.
  // They get a normal-looking answer so they don't learn what was checked — nothing is saved or sent.
  if (String(data.website || '').trim() || (data.ft != null && Number(data.ft) < MIN_FORM_MS)) {
    Logger.log('Bot booking ignored');
    return { status: 'ok', code: 'CLM-' + Utilities.formatString('%05d', 10000 + Math.floor(Math.random() * 89999)), goldCard: null };
  }
  var bad = sanitizeBooking(data) || validateStay(data);
  if (bad) return { status: 'error', message: bad };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { status: 'error', message: 'busy' };
  try {
    var spam = spamCheck(data);
    if (spam.error) return { status: 'error', message: spam.error };
    if (spam.repeat) return { status: 'ok', code: spam.repeat, goldCard: null, repeat: true }; // double click / resend
    var sheet = getBookingSheet();
    if (activeForPhone(sheet, data.phone) >= LIMIT_ACTIVE_PER_PHONE) return { status: 'error', message: 'too-many' };
    // one entry per room; older clients send a single room in the top-level fields
    var req = (data.rooms && data.rooms.length) ? data.rooms.slice(0, MAX_ROOMS) : [{
      roomId: data.roomId, planId: data.planId, adults: data.adults, children: data.children
    }];
    var pending = (data.checkin && data.checkout) ? bookedMap(data.checkin, data.checkout) : {};
    var units = [];
    for (var u = 0; u < req.length; u++) {
      var unit = {
        roomId: String(req[u].roomId || ''), planId: String(req[u].planId || ''), room: '',
        adults: Number(req[u].adults) || 0, children: Number(req[u].children) || 0,
        checkin: data.checkin, checkout: data.checkout, promoCode: data.promoCode,
        total: '', base: '', discount: '', taxes: '', planName: '', // prices are ALWAYS worked out here, never taken from the browser
        currency: ''
      };
      if (req.length === 1) { unit.adults = Number(data.adults) || unit.adults; unit.children = Number(data.children) || unit.children; }
      if (!unit.roomId) return { status: 'error', message: 'missing-room' };
      var checked = checkAndPrice(unit, pending);
      if (checked.error) return { status: 'error', message: checked.error };
      units.push(unit);
    }
    // combined figures for the owner email / Gold Card
    var sum = function (k) { var t = 0, any = false; units.forEach(function (x) { if (x[k] !== '' && x[k] != null) { t += Number(x[k]) || 0; any = true; } }); return any ? Math.round(t * 100) / 100 : ''; };
    var allPriced = units.every(function (x) { return x.total !== '' && x.total != null; });
    data.rooms = units;
    data.room = units.map(function (x) { return x.room; }).join(' + ');
    data.planName = units.map(function (x) { return x.planName; }).filter(function (x, k, a) { return x && a.indexOf(x) === k; }).join(' + ');
    data.promo = (units.filter(function (x) { return x.promo; })[0] || {}).promo || '';
    data.adults = units.reduce(function (t, x) { return t + x.adults; }, 0) || data.adults;
    data.children = units.reduce(function (t, x) { return t + x.children; }, 0);
    data.guests = (Number(data.adults) || 0) + (Number(data.children) || 0);
    data.total = allPriced ? sum('total') : '';
    data.base = allPriced ? sum('base') : '';
    data.discount = allPriced ? sum('discount') : '';
    data.taxes = allPriced ? sum('taxes') : '';
    data.currency = units[0].currency || data.currency;

    var rowNumber = sheet.getLastRow() + 1;
    var code = 'CLM-' + Utilities.formatString('%05d', nextBookingNumber(sheet)); // never repeats, even if rows were deleted or moved
    var timestamp = new Date();
    var stamp = Utilities.formatDate(timestamp, HOTEL_TZ, 'yyyy-MM-dd HH:mm'); // booking date & time, Cairo time
    var headers = sheetHeaders(sheet);
    units.forEach(function (x, k) {
      var cur = x.currency || data.currency || '';
      var first = k === 0;
      var row = {
        'Timestamp': stamp, 'Booking Code': k ? code + '-' + (k + 1) : code, 'Full Name': data.name || '', 'Phone': data.phone || '', 'Email': data.email || '',
        'Check-in': data.checkin || '', 'Check-out': data.checkout || '', 'Room Type': x.room || '', 'Guests': (x.adults + x.children) || data.guests || '',
        'Message': first ? (data.message || '') : '', 'Source': data.source || 'Website', 'Status': 'New', 'Gold Card': '',
        'Nights': data.nights || '', 'Adults': x.adults || '', 'Children': x.children || '',
        'Total': x.total ? cur + ' ' + x.total : '', 'Arrival': data.arrival || '', 'Room ID': x.roomId || '',
        'Rate Plan': x.planName || '', 'Promotion': x.promo || '', 'Promo Code': x.promo && data.promoCode ? String(data.promoCode).toUpperCase() : '',
        'Price Before Discount': x.base || '', 'Discount': x.discount || '', 'Taxes': x.taxes || '',
        'Pickup': first ? (data.pickup || '') : '', 'Pickup Status': first && data.pickup ? 'Pending' : '',
        'Trips': first ? (data.trips || '') : '', 'Trips Status': first && data.trips ? 'Pending' : ''
      };
      sheet.appendRow(headers.map(function (h) { return row.hasOwnProperty(h) ? row[h] : ''; }));
    });
    addStatusDropdowns(sheet, headers, rowNumber, units.length);
    try { applyContactLinks(sheet, headers, rowNumber, units.length); } catch (linkErr) { Logger.log(linkErr); }

    var result = buildGoldCard(code, data, timestamp);
    var goldCardCell = sheet.getRange(rowNumber, headers.indexOf('Gold Card') + 1);
    if (result.url) goldCardCell.setFormula('=HYPERLINK("' + result.url + '","Open Gold Card")');
    else goldCardCell.setValue('Failed: ' + result.error);

    spamCount(data, code);
    try {
      if (MailApp.getRemainingDailyQuota() > MAIL_RESERVE) notifyOwner(data, code, result.url, timestamp);
      else Logger.log('E-mail skipped for ' + code + ': daily e-mail quota almost used up.');
    } catch (mailErr) { Logger.log(mailErr); }
    return { status: 'ok', code: code, goldCard: result.url || null };
  } finally {
    lock.releaseLock();
  }
}

/** A booking must have real dates (and a room — checked per room). */
function validateStay(data) {
  data.checkin = String(data.checkin || ''); data.checkout = String(data.checkout || '');
  if (!isRealDate(data.checkin) || !isRealDate(data.checkout)) return 'missing-dates';
  var n = CalmaPricing.nights(data.checkin, data.checkout);
  if (!(n >= 1 && n <= MAX_NIGHTS)) return 'bad-dates';
  var today = cairoToday();
  if (data.checkin < CalmaPricing.add(today, -1)) return 'bad-dates'; // no stays in the past
  if (data.checkin > CalmaPricing.add(today, MAX_LEAD_DAYS)) return 'bad-dates'; // nor years ahead
  data.nights = n; // never trust the browser's count
  if (data.rooms != null && !Array.isArray(data.rooms)) return 'missing-room';
  var list = (data.rooms && data.rooms.length) ? data.rooms : [{ roomId: data.roomId }];
  if (list.length > MAX_ROOMS || list.some(function (x) { return !x || typeof x !== 'object' || !x.roomId; })) return 'missing-room';
  if (list.length * n > MAX_ROOM_NIGHTS) return 'too-many';
  return '';
}
/** 'YYYY-MM-DD' that is a real calendar day (not 2026-13-45). */
function isRealDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && CalmaPricing.iso(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10))) === s;
}
/** Whole number guests, inside the room's limits — negative or huge numbers would change the price. */
function checkGuests(room, adults, children) {
  var max = Math.min(MAX_GUESTS_PER_ROOM, Number(room.maxGuests) || MAX_GUESTS_PER_ROOM);
  if (!(adults % 1 === 0 && children % 1 === 0)) return false;
  return adults >= 1 && children >= 0 && adults + children <= max;
}
/** Unconfirmed bookings from this phone number that still hold a room. */
function activeForPhone(sheet, phone) {
  var digits = String(phone || '').replace(/\D/g, '').slice(-9), last = sheet.getLastRow();
  if (digits.length < 8 || last < 2) return 0;
  var headers = sheetHeaders(sheet), H = function (n) { return headers.indexOf(n); };
  if (H('Phone') < 0 || H('Status') < 0) return 0;
  var start = Math.max(2, last - 499), n = 0, seen = {};
  sheet.getRange(start, 1, last - start + 1, headers.length).getValues().forEach(function (v) {
    if (String(v[H('Status')]) !== 'New' || !holdsRoom(v, H)) return;
    if (String(v[H('Phone')]).replace(/\D/g, '').slice(-9) !== digits) return;
    var code = rootCode(v[H('Booking Code')]); // a booking with 3 rooms counts once
    if (code && seen[code]) return;
    seen[code] = true; n++;
  });
  return n;
}
function holdHours() {
  var v = PropertiesService.getScriptProperties().getProperty('NEW_HOLD_HOURS');
  return v != null && v !== '' && !isNaN(v) ? Number(v) : NEW_HOLD_HOURS;
}
/** Booking time of a sheet row in ms ('yyyy-MM-dd HH:mm' Cairo time, or a Date). null = unknown. */
function rowTime(v) {
  if (v instanceof Date) return v.getTime();
  var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(v || '').trim());
  if (!m) return null;
  var utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  var off = Utilities.formatDate(new Date(utc), HOTEL_TZ, 'Z'); // e.g. +0200 / +0300
  return utc - (off.charAt(0) === '-' ? -1 : 1) * (Number(off.slice(1, 3)) * 60 + Number(off.slice(3, 5))) * 60000;
}
/** Does this row block its room? Confirmed stays always do; "New" ones only for NEW_HOLD_HOURS. */
function holdsRoom(v, H) {
  var st = String(v[H('Status')]);
  if (ACTIVE_STATUSES.indexOf(st) < 0) return false;
  if (st !== 'New') return true;
  var hrs = holdHours();
  if (!(hrs > 0)) return true;
  var t = rowTime(v[H('Timestamp')]);
  return t == null || Date.now() - t < hrs * 3600000;
}

/** Anti-spam limits (counted per hour / day with the script cache). Runs inside the booking lock. */
function spamKeys(data) {
  var h = Utilities.formatDate(new Date(), HOTEL_TZ, 'yyyyMMddHH'), d = h.slice(0, 8);
  var who = [String(data.phone || '').replace(/\D/g, ''), String(data.email || '').toLowerCase()].filter(String);
  var sig = hashCode([who.join('|'), data.checkin, data.checkout, (data.rooms || []).map(function (x) { return x && x.roomId; }).join(',') || data.roomId].join('#')).slice(0, 24);
  var rn = (Array.isArray(data.rooms) && data.rooms.length ? data.rooms.length : 1) * (Number(data.nights) || 1);
  return { hour: 'bk_h_' + h, day: 'bk_d_' + d, rnHour: 'bk_rnh_' + h, rnDay: 'bk_rnd_' + d, rn: rn,
           who: who.map(function (w) { return 'bk_g_' + h + '_' + hashCode(w).slice(0, 16); }), same: 'bk_same_' + sig };
}
function spamCheck(data) {
  var c = CacheService.getScriptCache(), k = spamKeys(data);
  var same = c.get(k.same);
  if (same) return { repeat: same };
  if (Number(c.get(k.hour) || 0) >= LIMIT_ALL_HOUR || Number(c.get(k.day) || 0) >= LIMIT_ALL_DAY) return { error: 'busy' };
  if (Number(c.get(k.rnHour) || 0) + k.rn > LIMIT_ROOM_NIGHTS_HOUR || Number(c.get(k.rnDay) || 0) + k.rn > LIMIT_ROOM_NIGHTS_DAY) return { error: 'busy' };
  if (k.who.some(function (w) { return Number(c.get(w) || 0) >= LIMIT_PER_GUEST_HOUR; })) return { error: 'too-many' };
  return {};
}
function spamCount(data, code) {
  var c = CacheService.getScriptCache(), k = spamKeys(data);
  var up = function (key, ttl) { c.put(key, String(Number(c.get(key) || 0) + 1), ttl); };
  up(k.hour, 3600); up(k.day, 86400);
  c.put(k.rnHour, String(Number(c.get(k.rnHour) || 0) + k.rn), 3600);
  c.put(k.rnDay, String(Number(c.get(k.rnDay) || 0) + k.rn), 86400);
  k.who.forEach(function (w) { up(w, 3600); });
  c.put(k.same, code, 1800); // the same booking again within 30 min → same code, no new row or e-mail
}

/** Approve / Decline / Thinking dropdowns for pickup and trip requests. */
function addStatusDropdowns(sheet, headers, firstRow, count) {
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(REQUEST_STATUSES, true).setAllowInvalid(false).build();
  ['Pickup Status', 'Trips Status'].forEach(function (h) {
    var c = headers.indexOf(h);
    if (c >= 0) sheet.getRange(firstRow, c + 1, count, 1).setDataValidation(rule);
  });
}

function listBookings(limit) {
  var sheet = getBookingSheet();
  var last = sheet.getLastRow();
  if (last < 2) return { status: 'ok', headers: SHEET_HEADERS, rows: [] };
  limit = Math.min(5000, Math.max(1, Number(limit) || 300));
  var headers = sheetHeaders(sheet);
  var first = Math.max(2, last - limit + 1);
  var range = sheet.getRange(first, 1, last - first + 1, headers.length);
  var values = range.getDisplayValues(), raw = range.getValues();
  var ci = headers.indexOf('Check-in'), co = headers.indexOf('Check-out');
  var rows = values.map(function (v, i) {
    var o = { _row: first + i };
    headers.forEach(function (h, k) { o[h] = v[k]; });
    if (/^CLM-\d+/.test(String(o['Booking Code']))) o._card = cardUrl(o['Booking Code']);
    if (ci >= 0) o['Check-in'] = normDate(raw[i][ci]);
    if (co >= 0) o['Check-out'] = normDate(raw[i][co]);
    return o;
  }).filter(function (o) { // a booking cleared by hand leaves a row with only the folded columns filled — hide it
    return String(o['Booking Code'] || o['Full Name'] || o['Phone'] || '').trim();
  }).reverse();
  return { status: 'ok', headers: headers, rows: rows };
}

function updateBooking(row, status) {
  if (BOOKING_STATUSES.indexOf(status) < 0) return { status: 'error', message: 'bad-status' };
  var sheet = getBookingSheet();
  var headers = sheetHeaders(sheet);
  row = Number(row);
  if (!row || row < 2 || row > sheet.getLastRow()) return { status: 'error', message: 'bad-row' };
  sheet.getRange(row, headers.indexOf('Status') + 1).setValue(status);
  return { status: 'ok' };
}

/** Approve / decline / "thinking" for a guest's pickup or trips request. */
function updateRequest(row, field, status) {
  if (['Pickup Status', 'Trips Status'].indexOf(field) < 0) return { status: 'error', message: 'bad-field' };
  if (REQUEST_STATUSES.indexOf(status) < 0) return { status: 'error', message: 'bad-status' };
  var sheet = getBookingSheet();
  var headers = sheetHeaders(sheet);
  row = Number(row);
  if (!row || row < 2 || row > sheet.getLastRow()) return { status: 'error', message: 'bad-row' };
  sheet.getRange(row, headers.indexOf(field) + 1).setValue(status);
  return { status: 'ok' };
}

/** Sheets turns '2026-11-12' into a date — always read it back as YYYY-MM-DD. */
function normDate(v) {
  if (v instanceof Date) return Utilities.formatDate(v, HOTEL_TZ, 'yyyy-MM-dd');
  var s = String(v || '').trim(), m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2) : s;
}
function cairoToday() { return Utilities.formatDate(new Date(), HOTEL_TZ, 'yyyy-MM-dd'); }
function hashCode(code) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(code).trim().toUpperCase(), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}

/** {roomId: {date: count}} of active bookings overlapping [from, to). */
function bookedMap(from, to) {
  var sheet = getBookingSheet(), last = sheet.getLastRow(), map = {};
  if (last < 2) return map;
  var headers = sheetHeaders(sheet);
  var H = function (n) { return headers.indexOf(n); };
  var values = sheet.getRange(2, 1, last - 1, headers.length).getValues();
  var content = readContent() || { rooms: [] };
  values.forEach(function (v) {
    if (!holdsRoom(v, H)) return;
    var cin = normDate(v[H('Check-in')]), cout = normDate(v[H('Check-out')]);
    if (!cin || !cout || cout <= from || cin >= to) return;
    var id = H('Room ID') >= 0 ? String(v[H('Room ID')] || '') : '';
    if (!id) { var r = (content.rooms || []).filter(function (x) { return x.name === v[H('Room Type')]; })[0]; id = r ? r.id : ''; }
    if (!id) return;
    map[id] = map[id] || {};
    for (var d = cin, i = 0; d < cout && i < 120; d = CalmaPricing.add(d, 1), i++) {
      if (d >= from && d < to) map[id][d] = (map[id][d] || 0) + 1;
    }
  });
  return map;
}

/**
 * Server-side check of a website booking: room still available, stay rules
 * respected, and the price re-calculated (never trust the browser's total).
 * Fills data.total / base / discount / taxes / promo / planName in place.
 */
function checkAndPrice(data, pending) {
  var content = readContent();
  if (!content) return { error: 'unavailable' };
  if (!data.roomId || !data.checkin || !data.checkout) return { error: 'missing-room' };
  var room = (content.rooms || []).filter(function (r) { return r.id === data.roomId && r.visible !== false; })[0];
  if (!room) return { error: 'not-available' };
  if (!checkGuests(room, data.adults, data.children)) return { error: 'bad-guests' };
  var q = CalmaPricing.quote(content, room, data.planId, data.checkin, data.checkout, {
    today: cairoToday(), adults: data.adults, children: data.children,
    codeHash: data.promoCode ? hashCode(data.promoCode) : ''
  });
  if (q.closed) return { error: 'not-available' };
  if (!q.minOk || !q.maxOk || q.cta || q.ctd) return { error: 'restricted' };
  var booked = pending || bookedMap(data.checkin, data.checkout);
  var left = CalmaPricing.left(room, data.checkin, data.checkout, booked);
  if (left === 0) return { error: 'sold-out' };
  if (pending) { // count this room as taken so a second unit of the same type is checked correctly
    booked[room.id] = booked[room.id] || {};
    for (var d = data.checkin, n = 0; d < data.checkout && n < 120; d = CalmaPricing.add(d, 1), n++) booked[room.id][d] = (booked[room.id][d] || 0) + 1;
  }
  data.room = room.name;
  data.planName = q.plan.name;
  data.promo = q.promo ? q.promo.name + ' (-' + q.promo.pct + '%)' : '';
  if (q.priced) { data.total = q.grand; data.base = q.base; data.discount = q.discount; data.taxes = q.taxes; } // server price only
  else { data.total = ''; data.base = ''; data.discount = ''; data.taxes = ''; }
  data.currency = (content.settings && content.settings.currency) || data.currency;
  return {};
}

// ---------------------- website content ----------------------

function contentFolder() {
  var it = DriveApp.getFoldersByName(IMAGES_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(IMAGES_FOLDER);
}

function readContent() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('content');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  var files = DriveApp.getFilesByName(CONTENT_FILE);
  if (!files.hasNext()) return null;
  var text = files.next().getBlob().getDataAsString('UTF-8');
  if (text.length < 95000) cache.put('content', text, 300);
  return JSON.parse(text);
}

function saveContent(content) {
  if (!content || typeof content !== 'object' || !Array.isArray(content.rooms) || !content.settings || typeof content.settings !== 'object') return { status: 'error', message: 'bad-content' };
  if (!content.rooms.length) return { status: 'error', message: 'bad-content' }; // never publish an empty hotel by mistake
  var badUrl = findUnsafeText(content);
  if (badUrl) return { status: 'error', message: 'unsafe-link: ' + badUrl };
  content.updatedAt = new Date().toISOString();
  var text = JSON.stringify(content);
  if (text.length > MAX_CONTENT_BYTES) return { status: 'error', message: 'too-large' };
  var files = DriveApp.getFilesByName(CONTENT_FILE);
  if (files.hasNext()) {
    var file = files.next();
    backupContent(file.getBlob().getDataAsString('UTF-8')); // every save keeps the previous version
    file.setContent(text);
  }
  else contentFolder().createFile(CONTENT_FILE, text, 'application/json');
  CacheService.getScriptCache().remove('content');
  return { status: 'ok', updatedAt: content.updatedAt };
}

/** No javascript:/data: links and no HTML tags anywhere in the content (defence in depth —
 *  the website escapes everything too). Returns the first bad value, or ''. */
function findUnsafeText(o, depth) {
  depth = depth || 0;
  if (depth > 12) return 'too-deep';
  if (typeof o === 'string') {
    var t = o.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, '').toLowerCase();
    if (/^(javascript|vbscript|data|file):/.test(t) || /<\s*\/?\s*(script|iframe|object|embed|svg|style|link|meta|base|form)\b/i.test(o) || /\bon[a-z]+\s*=/i.test(o) && /</.test(o)) return o.slice(0, 60);
    return '';
  }
  if (o && typeof o === 'object') {
    var keys = Object.keys(o);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] === '__proto__' || keys[i] === 'constructor' || keys[i] === 'prototype') return keys[i];
      var r = findUnsafeText(o[keys[i]], depth + 1);
      if (r) return r;
    }
  }
  return '';
}

function backupFolder() {
  var name = 'CALMA Website Content Backups', it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}
function backupContent(oldText) {
  try {
    if (!oldText) return;
    var folder = backupFolder();
    folder.createFile('content-' + Utilities.formatDate(new Date(), HOTEL_TZ, 'yyyy-MM-dd_HH-mm-ss') + '.json', oldText, 'application/json');
    var list = [], it = folder.getFiles();
    while (it.hasNext()) list.push(it.next());
    list.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
    list.slice(CONTENT_BACKUPS).forEach(function (f) { f.setTrashed(true); });
  } catch (e) { Logger.log('Content backup failed: ' + e); }
}
/** Run ▷ restoreLatestBackup from the editor to undo the last save of the website content
 *  (e.g. if someone got into the panel and broke the site). Run it again to go one more step back. */
function restoreLatestBackup() {
  var it = backupFolder().getFiles(), list = [];
  while (it.hasNext()) list.push(it.next());
  if (!list.length) { Logger.log('No backups yet.'); return; }
  list.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  var text = list[0].getBlob().getDataAsString('UTF-8');
  JSON.parse(text); // must be valid
  var files = DriveApp.getFilesByName(CONTENT_FILE);
  if (files.hasNext()) files.next().setContent(text); else contentFolder().createFile(CONTENT_FILE, text, 'application/json');
  list[0].setTrashed(true);
  CacheService.getScriptCache().remove('content');
  Logger.log('Restored ' + list[0].getName());
}

function uploadImage(data) {
  if (!data.data) return { status: 'error', message: 'no-data' };
  var mime = String(data.mime || 'image/jpeg').toLowerCase();
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].indexOf(mime) < 0) return { status: 'error', message: 'bad-type' };
  var cache = CacheService.getScriptCache(), hk = 'up_' + Utilities.formatDate(new Date(), HOTEL_TZ, 'yyyyMMddHH');
  if (Number(cache.get(hk) || 0) >= LIMIT_UPLOADS_HOUR) return { status: 'error', message: 'too-many' };
  var bytes = Utilities.base64Decode(String(data.data).replace(/^data:[^,]+,/, ''));
  if (bytes.length > 8 * 1024 * 1024) return { status: 'error', message: 'too-large' };
  if (!looksLikeImage(bytes, mime)) return { status: 'error', message: 'bad-type' }; // the bytes must really be that image type
  cache.put(hk, String(Number(cache.get(hk) || 0) + 1), 3600);
  var name = String(data.name || 'photo').replace(/[^\w.\-]+/g, '-').slice(0, 60);
  var blob = Utilities.newBlob(bytes, mime, Date.now() + '-' + name);
  var file = contentFolder().createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return { status: 'ok', id: file.getId(), url: 'https://lh3.googleusercontent.com/d/' + file.getId() + '=w1600' };
}

/** Checks the file's first bytes (magic number) against the declared type. */
function looksLikeImage(b, mime) {
  var u = function (i) { return (b[i] + 256) % 256; };
  if (b.length < 12) return false;
  if (mime === 'image/jpeg') return u(0) === 0xFF && u(1) === 0xD8 && u(2) === 0xFF;
  if (mime === 'image/png') return u(0) === 0x89 && u(1) === 0x50 && u(2) === 0x4E && u(3) === 0x47;
  if (mime === 'image/gif') return u(0) === 0x47 && u(1) === 0x49 && u(2) === 0x46;
  if (mime === 'image/webp') return u(0) === 0x52 && u(1) === 0x49 && u(2) === 0x46 && u(3) === 0x46 && u(8) === 0x57 && u(9) === 0x45 && u(10) === 0x42 && u(11) === 0x50;
  return false;
}

// ---------------------- admin auth ----------------------

function getAdminPassword() {
  return PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD') || '';
}
function getOwnerEmail() {
  return PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL') || Session.getEffectiveUser().getEmail();
}
function tokenSecret() {
  var p = PropertiesService.getScriptProperties();
  var s = p.getProperty('TOKEN_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('TOKEN_SECRET', s); }
  return s + '|' + (getAdminPassword() || 'unset'); // changing the password logs everyone out
}
function sign(text) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, tokenSecret()));
}
function makeToken() {
  var exp = String(Date.now() + 3 * 24 * 3600 * 1000); // valid for 3 days
  return exp + '.' + sign(exp);
}
function checkToken(token) {
  if (!token) return false;
  var parts = String(token).split('.');
  if (parts.length !== 2 || !/^\d{13}$/.test(parts[0]) || Number(parts[0]) < Date.now() || Number(parts[0]) > Date.now() + 4 * 24 * 3600 * 1000) return false;
  return safeEqual(sign(parts[0]), parts[1]);
}

/** Quick manual test of the booking + Gold Card flow (Run ▷ in the editor). */
function testGoldCard() {
  var result = buildGoldCard('TEST-00000', {
    name: 'Test Guest', phone: '+20 100 000 0000', email: 'test@calmacairohotel.com',
    checkin: '2026-09-01', checkout: '2026-09-03', room: 'Deluxe Double Room', guests: 2
  }, new Date());
  Logger.log(result.url ? ('SUCCESS — Gold Card URL: ' + result.url) : ('FAILED — error was: ' + result.error));
}

// ---------------------- helpers ----------------------

function parseIncoming(e) {
  // The website sends JSON as text/plain to avoid CORS preflight issues.
  if (e && e.postData && e.postData.contents) {
    try { return JSON.parse(e.postData.contents); } catch (err) { /* fall through */ }
  }
  return (e && e.parameter) ? e.parameter : {};
}

function getBookingSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(SHEET_HEADERS);
  } else {
    // add any new columns (Nights, Total, …) to an existing sheet without touching old rows
    var have = sheetHeaders(sheet);
    SHEET_HEADERS.forEach(function (h) {
      if (have.indexOf(h) < 0) { sheet.getRange(1, have.length + 1).setValue(h); have.push(h); }
    });
  }
  sheet.getRange(1, 1, 1, sheet.getLastColumn()).setFontWeight('bold');
  sheet.setFrozenRows(1);
  var tsCol = sheetHeaders(sheet).indexOf('Timestamp');
  if (tsCol >= 0) sheet.setColumnWidth(tsCol + 1, 140); // keep the booking date readable
  return sheet;
}

/** Header names of row 1, trimmed (a stray space must not hide a column). */
function sheetHeaders(sheet) {
  if (sheet.getLastColumn() < 1) return [];
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function (h) { return String(h).trim(); });
}

/** Highest CLM-number already in the sheet + 1. */
function nextBookingNumber(sheet) {
  var c = sheetHeaders(sheet).indexOf('Booking Code'), max = 0;
  if (c < 0 || sheet.getLastRow() < 2) return 1;
  sheet.getRange(2, c + 1, sheet.getLastRow() - 1, 1).getValues().forEach(function (v) {
    var m = /^CLM-(\d+)/.exec(String(v[0]).trim());
    if (m) max = Math.max(max, Number(m[1]));
  });
  return max + 1;
}

/*************************************************************
 *  ONE-TIME REPAIR  —  Run ▷ repairBookingsSheet  (from the editor)
 *  • Saves a full backup copy of the spreadsheet in Google Drive first.
 *  • Puts every column under its right header, in the standard order
 *    (important data + final price first, price details folded at the end).
 *  • Moves the rows of any extra bookings tab into "Bookings" and
 *    deletes that extra tab (and any empty tab such as "Sheet1").
 *  • Gives a CLM code to rows that have none and a new code to repeated ones.
 *  • Keeps the Gold Card links and the Pickup/Trips dropdowns.
 *************************************************************/
function repairBookingsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var stamp = Utilities.formatDate(new Date(), HOTEL_TZ, 'yyyy-MM-dd HH.mm');
  DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' — backup before repair ' + stamp);

  var isBookingTab = function (sh) { var h = sheetHeaders(sh); return h.indexOf('Full Name') >= 0 && h.indexOf('Check-in') >= 0; };
  var main = ss.getSheetByName(SHEET_NAME) || ss.getSheets().filter(isBookingTab)[0];
  if (!main) { Logger.log('No bookings tab found — nothing to repair.'); return; }
  if (main.getName() !== SHEET_NAME) main.setName(SHEET_NAME);
  var tabs = [main].concat(ss.getSheets().filter(function (sh) { return sh.getSheetId() !== main.getSheetId() && isBookingTab(sh); }));

  // 1) read every row of every bookings tab as {header: value}
  var extra = [], rows = [], seen = {};
  tabs.forEach(function (sh) {
    var h = sheetHeaders(sh), n = sh.getLastRow() - 1;
    h.forEach(function (x) { if (x && SHEET_HEADERS.indexOf(x) < 0 && extra.indexOf(x) < 0) extra.push(x); });
    if (n < 1) return;
    var rg = sh.getRange(2, 1, n, h.length);
    var vals = rg.getValues(), forms = rg.getFormulas(), rich = rg.getRichTextValues();
    vals.forEach(function (v, i) {
      if (v.every(function (x) { return x === '' || x === null; })) return; // blank row
      var o = {};
      h.forEach(function (name, k) {
        if (!name) return;
        var link = rich[i][k] && rich[i][k].getLinkUrl();
        if (name === 'Phone' || name === 'Email' || name === 'Booking Code') { if (!o[name]) o[name] = v[k]; return; } // links are rebuilt below
        if (forms[i][k]) o[name] = forms[i][k];
        else if (link) o[name] = '=HYPERLINK("' + link + '","' + (String(v[k]) || 'Open Gold Card').replace(/"/g, '') + '")';
        else if (o[name] === undefined || o[name] === '') o[name] = v[k];
      });
      var key = ['Full Name', 'Phone', 'Email', 'Check-in', 'Check-out', 'Room Type'].map(function (k) {
        var x = o[k]; return x instanceof Date ? normDate(x) : String(x == null ? '' : x).trim().toLowerCase();
      }).join('|');
      if (seen[key]) return; // the same booking copied in two tabs
      seen[key] = true;
      rows.push(o);
    });
  });

  // 2) booking codes: keep good ones, fill missing ones, renumber repeated ones
  var used = {}, max = 0;
  rows.forEach(function (o) { var m = /^CLM-(\d+)/.exec(String(o['Booking Code'] || '').trim()); if (m) max = Math.max(max, Number(m[1])); });
  rows.forEach(function (o) {
    var c = String(o['Booking Code'] || '').trim();
    if (!/^CLM-\d+/.test(c) || used[c]) c = 'CLM-' + Utilities.formatString('%05d', ++max);
    used[c] = true;
    o['Booking Code'] = c;
    if (!o['Nights'] && o['Check-in'] && o['Check-out']) { // fill nights from the dates
      var ci = normDate(o['Check-in']), co = normDate(o['Check-out']);
      if (/^\d{4}-\d{2}-\d{2}$/.test(ci) && /^\d{4}-\d{2}-\d{2}$/.test(co)) {
        var nn = Math.round((Date.parse(co) - Date.parse(ci)) / 864e5);
        if (nn > 0) o['Nights'] = nn;
      }
    }
  });

  // 3) write everything back in the standard column order
  var headers = SHEET_HEADERS.concat(extra);
  var out = rows.map(function (o) { return headers.map(function (h) { return o[h] === undefined || o[h] === null ? '' : o[h]; }); });
  main.clear();
  main.getRange(1, 1, main.getMaxRows(), main.getMaxColumns()).clearDataValidations();
  if (main.getMaxColumns() < headers.length) main.insertColumnsAfter(main.getMaxColumns(), headers.length - main.getMaxColumns());
  main.getRange(1, 1, main.getMaxRows(), main.getMaxColumns()).setNumberFormat('General');
  main.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (out.length) {
    main.getRange(2, 1, out.length, headers.length).setValues(out); // values starting with "=" become formulas (Gold Card links)
    addStatusDropdowns(main, headers, 2, out.length);
    applyContactLinks(main, headers, 2, out.length);
  }

  // 4) remove the extra bookings tabs and empty tabs
  ss.getSheets().forEach(function (sh) {
    if (sh.getSheetId() === main.getSheetId()) return;
    var isExtra = tabs.some(function (t) { return t.getSheetId() === sh.getSheetId(); });
    if (isExtra || (sh.getLastRow() === 0 && sh.getLastColumn() === 0)) ss.deleteSheet(sh);
  });
  getBookingSheet(); // bold header, frozen row, column width
  styleBookingsSheet(main, headers, out.length);
  Logger.log('Done: ' + out.length + ' bookings in "' + SHEET_NAME + '". Backup saved in Drive.');
}

/** Booking Code → booking card, Phone → WhatsApp, Email → e-mail (the text stays the same). */
function applyContactLinks(sh, headers, firstRow, count) {
  var q = function (t) { return String(t).replace(/"/g, '""'); };
  [['Booking Code', function (t) { return /^CLM-\d+/.test(t) ? cardUrl(t) : ''; }],
   ['Phone', function (t) { var n = waNumber(t); return n ? 'https://wa.me/' + n : ''; }],
   ['Email', function (t) { return /^[^\s@"]+@[^\s@"]+\.[^\s@"]{2,}$/.test(t) ? 'mailto:' + t : ''; }]].forEach(function (x) {
    var c = headers.indexOf(x[0]);
    if (c < 0 || count < 1) return;
    var rg = sh.getRange(firstRow, c + 1, count, 1), vals = rg.getDisplayValues();
    vals.forEach(function (v, i) {
      var text = String(v[0]).replace(/^'/, '').trim(), url = text && x[1](text);
      if (url) sh.getRange(firstRow + i, c + 1).setFormula('=HYPERLINK("' + q(url) + '","' + q(text) + '")');
    });
  });
}

/** Any written phone (Arabic digits, 010…, 0020…, +20…) → international digits for WhatsApp. */
function waNumber(t) {
  var d = String(t).replace(/[٠-٩]/g, function (c) { return String(c.charCodeAt(0) - 1632); })
                   .replace(/[۰-۹]/g, function (c) { return String(c.charCodeAt(0) - 1776); }).replace(/\D/g, '');
  if (/^00/.test(d)) d = d.slice(2);
  if (/^0\d{10}$/.test(d)) d = '20' + d.slice(1);      // 010xxxxxxxx  (Egypt mobile)
  else if (/^1\d{9}$/.test(d)) d = '20' + d;           // 10xxxxxxxx   (Egypt mobile without 0)
  return d.length >= 8 ? d : '';
}

/** Booking-style look: coloured header, status colours, stripes, widths, technical columns folded. */
function styleBookingsSheet(sh, headers, n) {
  var cols = headers.length, rows = sh.getMaxRows();
  var col = function (h) { var c = headers.indexOf(h); return c < 0 ? null : sh.getRange(2, c + 1, rows - 1, 1); };
  sh.getRange(1, 1, 1, cols).setBackground('#003580').setFontColor('#ffffff').setFontWeight('bold')
    .setVerticalAlignment('middle').setHorizontalAlignment('center').setWrap(true);
  sh.setRowHeight(1, 40);
  sh.setFrozenRows(1);
  sh.setFrozenColumns(3); // time, code and name stay visible while scrolling
  var W = { 'Timestamp': 135, 'Booking Code': 105, 'Full Name': 170, 'Phone': 135, 'Email': 210, 'Room Type': 160,
    'Guests': 60, 'Check-in': 95, 'Check-out': 95, 'Nights': 60, 'Arrival': 130, 'Total': 115, 'Price Before Discount': 110,
    'Discount': 85, 'Promotion': 130, 'Promo Code': 95, 'Taxes': 80, 'Rate Plan': 120, 'Message': 260, 'Gold Card': 125,
    'Trips': 170, 'Trips Status': 100, 'Pickup': 170, 'Pickup Status': 100, 'Status': 105 };
  headers.forEach(function (h, k) { sh.setColumnWidth(k + 1, W[h] || 100); });

  // body: zebra stripes, tidy alignment
  sh.getBandings().forEach(function (b) { b.remove(); });
  sh.getRange(1, 1, rows, cols).applyRowBanding(SpreadsheetApp.BandingTheme.BLUE, true, false)
    .setHeaderRowColor('#003580').setFirstRowColor('#ffffff').setSecondRowColor('#f2f6fc');
  sh.getRange(2, 1, rows - 1, cols).setVerticalAlignment('middle');
  if (n) sh.setRowHeights(2, n, 34);
  ['Message', 'Trips', 'Pickup'].forEach(function (h) { var r = col(h); if (r) r.setWrap(true); });
  ['Booking Code', 'Guests', 'Nights', 'Check-in', 'Check-out', 'Status', 'Trips Status', 'Pickup Status', 'Gold Card']
    .forEach(function (h) { var r = col(h); if (r) r.setHorizontalAlignment('center'); });
  ['Booking Code', 'Full Name'].forEach(function (h) { var r = col(h); if (r) r.setFontWeight('bold'); });
  var tot = col('Total'); if (tot) tot.setFontWeight('bold').setFontColor('#0a6b2f').setBackground('#fff4d6');

  // status dropdown + colour "chips"
  var st = col('Status');
  if (st) st.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(BOOKING_STATUSES, true).setAllowInvalid(true).build());
  var chip = function (range, text, bg, fg) {
    return SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(text).setBackground(bg).setFontColor(fg).setBold(true).setRanges([range]).build();
  };
  var rules = [];
  if (st) [['New', '#e8f0fe', '#1a56c4'], ['Confirmed', '#e6f4ea', '#137333'], ['Checked-in', '#d2f1ef', '#00695c'],
           ['Completed', '#eeeeee', '#555555'], ['Cancelled', '#fce8e6', '#c5221f'], ['No-show', '#fef3e0', '#b45309']]
    .forEach(function (x) { rules.push(chip(st, x[0], x[1], x[2])); });
  ['Trips Status', 'Pickup Status'].forEach(function (h) {
    var r = col(h); if (!r) return;
    [['Pending', '#fef7e0', '#a36a00'], ['Approved', '#e6f4ea', '#137333'], ['Declined', '#fce8e6', '#c5221f'], ['Thinking', '#eeeeee', '#555555']]
      .forEach(function (x) { rules.push(chip(r, x[0], x[1], x[2])); });
  });
  sh.setConditionalFormatRules(rules);

  // fold the technical columns into one collapsible group
  var d = headers.indexOf(DETAIL_FROM);
  if (d >= 0) {
    try { sh.getRange(1, d + 1, 1, cols - d).shiftColumnGroupDepth(-5); } catch (e) {}
    sh.getRange(1, d + 1, 1, cols - d).shiftColumnGroupDepth(1);
    sh.getColumnGroup(d + 1, 1).collapse();
  }
}

// ---------------------- BOOKING CARD (Booking.com-style page) ----------------------
// Every booking code in the sheet (and in /admin/) links to a page like
//   <web app>/exec?action=card&code=CLM-00026&sig=…
// The sig is a secret signature, so nobody can open other bookings by changing the code.

function webAppUrl() {
  return PropertiesService.getScriptProperties().getProperty('WEB_APP_URL') || WEB_APP_URL;
}
function cardSecret() {
  var p = PropertiesService.getScriptProperties();
  var s = p.getProperty('CARD_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('CARD_SECRET', s); }
  return s;
}
function rootCode(code) { var m = /^(CLM-\d+)/.exec(String(code).trim()); return m ? m[1] : ''; }
function cardSig(code) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature('card|' + rootCode(code), cardSecret())).slice(0, 22);
}
function cardUrl(code) {
  var c = rootCode(code);
  return c ? webAppUrl() + '?action=card&code=' + encodeURIComponent(c) + '&sig=' + cardSig(c) : '';
}

function bookingCardPage(code, sig) {
  var c = rootCode(code);
  var page = function (body, title) {
    return HtmlService.createHtmlOutput(body).setTitle(title || HOTEL_NAME)
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  };
  if (!c || !safeEqual(sig, cardSig(c))) return page(cardShell('<div class="box"><h2>Link not valid</h2><p>Open the booking from the sheet or the admin panel.</p></div>'));
  var sheet = getBookingSheet(), last = sheet.getLastRow();
  if (last < 2) return page(cardShell('<div class="box"><h2>Booking not found</h2></div>'));
  var headers = sheetHeaders(sheet);
  var rg = sheet.getRange(2, 1, last - 1, headers.length), vals = rg.getValues(), disp = rg.getDisplayValues(), rich = rg.getRichTextValues();
  var gc = headers.indexOf('Gold Card'), units = [];
  vals.forEach(function (v, i) {
    var o = {};
    headers.forEach(function (h, k) { o[h] = v[k]; o['~' + h] = disp[i][k]; });
    if (rootCode(o['~Booking Code']) !== c) return;
    if (gc >= 0) {
      var f = sheet.getRange(i + 2, gc + 1).getFormula(), m = /HYPERLINK\("([^"]+)"/i.exec(f || '');
      o._gold = m ? m[1] : (rich[i][gc] && rich[i][gc].getLinkUrl()) || '';
    }
    units.push(o);
  });
  if (!units.length) return page(cardShell('<div class="box"><h2>Booking not found</h2><p>' + esc(c) + '</p></div>'));
  return page(cardShell(renderBookingCard(c, units, readContent() || {})), c + ' · ' + units[0]['~Full Name']);
}

function esc(t) {
  return String(t == null ? '' : t).replace(/[&<>"']/g, function (x) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]; });
}
function numOf(v) { var n = parseFloat(String(v == null ? '' : v).replace(/[^\d.\-]/g, '')); return isNaN(n) ? null : n; }
function fmtDay(iso, pattern) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '—';
  var a = iso.split('-');
  return Utilities.formatDate(new Date(Date.UTC(+a[0], +a[1] - 1, +a[2], 12)), 'UTC', pattern || 'EEE d MMM yyyy');
}

function renderBookingCard(code, units, C) {
  var g = units[0], cur = ((C.settings && C.settings.currency) || (/^([A-Z]{3})\s/.exec(g['~Total']) || [])[1] || '').trim();
  var money = function (n) { return n == null ? '—' : (cur ? cur + ' ' : '') + (Math.round(n * 100) / 100).toLocaleString('en-US'); };
  var cin = normDate(g['Check-in']), cout = normDate(g['Check-out']);
  var nights = Number(g['Nights']) || (cin && cout ? CalmaPricing.nights(cin, cout) : 0);
  var adults = 0, children = 0, guests = 0, total = 0, priced = true;
  units.forEach(function (u) {
    adults += Number(u['Adults']) || 0; children += Number(u['Children']) || 0; guests += Number(u['Guests']) || 0;
    var t = numOf(u['Total']); if (t == null) priced = false; else total += t;
  });
  var people = adults ? adults + ' adult' + (adults > 1 ? 's' : '') + (children ? ', ' + children + ' child' + (children > 1 ? 'ren' : '') : '') : (guests ? guests + ' guest' + (guests > 1 ? 's' : '') : '—');
  var phone = String(g['~Phone']).replace(/^'/, ''), wa = waNumber(phone), email = String(g['~Email']).trim();
  var chip = function (t, kind) { return t ? '<span class="chip ' + (kind || '') + ' s-' + esc(String(t).toLowerCase().replace(/[^a-z]/g, '')) + '">' + esc(t) + '</span>' : ''; };
  var field = function (label, value, cls) { return value === '' || value == null ? '' : '<div class="f ' + (cls || '') + '"><label>' + esc(label) + '</label><div>' + value + '</div></div>'; };
  var received = g['Timestamp'] instanceof Date ? Utilities.formatDate(g['Timestamp'], HOTEL_TZ, 'EEE d MMM yyyy, HH:mm') : esc(g['~Timestamp']);

  var html = '<div class="top"><div><span class="brand">' + esc(HOTEL_NAME) + '</span><span class="code">' + esc(code) + '</span></div>' + chip(g['Status'] || 'New') + '</div>';

  // ---- guest / reservation summary ----
  html += '<div class="box sum"><div class="left">' +
    field('Check-in', '<b class="big">' + esc(fmtDay(cin)) + '</b>') +
    field('Check-out', '<b class="big">' + esc(fmtDay(cout)) + '</b>') +
    field('Length of stay', nights ? nights + ' night' + (nights > 1 ? 's' : '') : '—') +
    field('Total guests', esc(people)) +
    field('Total units', String(units.length)) +
    field('Total price', '<b class="big">' + (priced && total ? esc(money(total)) : 'On request') + '</b>') +
    '</div><div class="right">' +
    '<label>Guest name:</label><h1>' + esc(g['Full Name']) + '</h1>' +
    (email ? '<a class="lnk" href="mailto:' + esc(email) + '">' + esc(email) + '</a>' : '') +
    (phone ? '<div class="lnk ph">📞 <a href="tel:+' + esc(wa || phone) + '">' + esc(phone) + '</a></div>' : '') +
    '<div class="btns">' +
      (wa ? '<a class="btn wa" target="_blank" href="https://wa.me/' + wa + '?text=' + encodeURIComponent('Hello ' + (g['Full Name'] || '') + ', this is ' + HOTEL_NAME + ' about your booking ' + code + '.') + '">WhatsApp</a>' : '') +
      (email ? '<a class="btn" href="mailto:' + esc(email) + '?subject=' + encodeURIComponent(HOTEL_NAME + ' — booking ' + code) + '">Email</a>' : '') +
      (g._gold ? '<a class="btn gold" target="_blank" href="' + esc(g._gold) + '">Gold Card</a>' : '') +
    '</div><div class="grid">' +
      field('Channel', esc(g['Source'] || 'Website')) +
      field('Booking number', esc(code)) +
      field('Received', received) +
      field('Arrival time', esc(g['Arrival'])) +
      field('Rate plan', esc(units.map(function (u) { return u['Rate Plan']; }).filter(function (x, k, a) { return x && a.indexOf(x) === k; }).join(' + '))) +
      field('Promo code', esc(g['Promo Code'])) +
      field('Airport pickup', g['Pickup'] ? esc(g['Pickup']) + ' ' + chip(g['Pickup Status'], 'sm') : '') +
      field('Trips', g['Trips'] ? esc(g['Trips']) + ' ' + chip(g['Trips Status'], 'sm') : '') +
    '</div>' +
    (g['Message'] ? '<div class="note"><label>Important information about this guest</label><p>' + esc(g['Message']) + '</p></div>' : '') +
    '</div></div>';

  // ---- one block per room ----
  units.forEach(function (u) {
    var room = (C.rooms || []).filter(function (r) { return r.id === u['Room ID']; })[0] ||
               (C.rooms || []).filter(function (r) { return r.name === u['Room Type']; })[0] || {};
    var img = (room.images || [])[0] || '';
    if (img && img.charAt(0) === '/') img = SITE_URL + img;
    var base = numOf(u['Price Before Discount']), disc = numOf(u['Discount']) || 0, tax = numOf(u['Taxes']) || 0, tot = numOf(u['Total']);
    // night-by-night prices: today's price list if it still matches what was booked, otherwise the average
    var nightsRows = [], perNight = null;
    try {
      if (room.id && cin && cout) {
        var plan = (CalmaPricing.plans(C, room) || []).filter(function (p) { return p.name === u['Rate Plan']; })[0];
        var q = CalmaPricing.quote(C, room, plan ? plan.id : '', cin, cout, {});
        if (q.priced && base != null && Math.abs(q.base - base) < 1) perNight = q.perNight;
      }
    } catch (e) {}
    if (!perNight && base != null && nights) {
      perNight = [];
      for (var d = cin, k = 0; k < nights; d = CalmaPricing.add(d, 1), k++) perNight.push({ date: d, price: Math.round(base / nights * 100) / 100 });
    }
    var rateText = esc([u['Rate Plan'] || 'Standard rate', u['Promotion']].filter(String).join(', '));
    (perNight || []).forEach(function (x) {
      nightsRows.push('<tr><td>' + esc(fmtDay(x.date, 'd') + ' – ' + fmtDay(CalmaPricing.add(x.date, 1), 'd MMMM')) + '</td><td>' + rateText + '</td><td class="r">' + esc(money(x.price)) + '</td></tr>');
    });
    var taxLabel = ((C.settings && C.settings.taxes) || []).filter(function (t) { return t && !t.included; })
      .map(function (t) { return (t.name || 'Tax') + (t.pct ? ' ' + t.pct + '%' : ''); }).join(' + ') || 'Taxes';
    var occ = (Number(u['Adults']) || Number(u['Guests']) || 0);
    var occText = u['Adults'] ? occ + ' adult' + (occ > 1 ? 's' : '') + (+u['Children'] ? ', ' + u['Children'] + ' child' + (+u['Children'] > 1 ? 'ren' : '') : '') : (occ ? occ + ' guest' + (occ > 1 ? 's' : '') : '—');

    html += '<div class="box room"><div class="rh"><h2>' + esc(u['Room Type'] || room.name || 'Room') + '</h2><b class="big">' + (tot != null ? esc(money(tot)) : 'On request') + '</b></div>' +
      '<div class="meta"><span>→ ' + esc(fmtDay(cin)) + '</span><span>↦ ' + esc(fmtDay(cout)) + '</span>' + (room.breakfast ? '<span>☕ Breakfast</span>' : '') +
      (u['Rate Plan'] ? '<span>🏷 ' + esc(u['Rate Plan']) + '</span>' : '') + '</div>' +
      (u['Promotion'] ? '<div class="info">ⓘ Promotion applied: <b>' + esc(u['Promotion']) + '</b>' + (u['Promo Code'] ? ' (code ' + esc(u['Promo Code']) + ')' : '') + '</div>' : '') +
      '<div class="rb"><div class="left">' +
        field('Guest name', esc(g['Full Name'])) +
        field('Booked occupancy', esc(occText)) +
        field('Max occupancy', room.maxGuests ? room.maxGuests + ' guest' + (room.maxGuests > 1 ? 's' : '') : '') +
        field('Meal options', room.breakfast ? 'Breakfast (included in rate)' : 'Room only') +
        field('Beds', esc(room.beds || '')) +
        (img ? '<div class="f"><label>Room photo</label><img src="' + esc(img) + '" alt=""></div>' : '') +
      '</div><div class="right"><table><thead><tr><th>Date</th><th>Rate</th><th class="r">Price per night</th></tr></thead><tbody>' +
        (nightsRows.join('') || '<tr><td colspan="3" class="muted">Price on request</td></tr>') +
        (base != null ? '<tr class="sub"><td colspan="2">Subtotal</td><td class="r">' + esc(money(base)) + '</td></tr>' : '') +
        (disc ? '<tr><td>Discount</td><td>' + esc(u['Promotion'] || '') + '</td><td class="r neg">− ' + esc(money(disc)) + '</td></tr>' : '') +
        (tax ? '<tr><td>Tax</td><td>' + esc(taxLabel) + '</td><td class="r">' + esc(money(tax)) + '</td></tr>' : '') +
        '<tr class="tot"><td colspan="2">Total room price</td><td class="r">' + (tot != null ? esc(money(tot)) : '—') + '</td></tr>' +
      '</tbody></table></div></div></div>';
  });
  return html;
}

function cardShell(body) {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
    '*{box-sizing:border-box}body{margin:0;background:#f2f2f2;font:15px/1.45 -apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1a1a1a}' +
    '.wrap{max-width:860px;margin:0 auto;padding:16px}' +
    '.top{display:flex;justify-content:space-between;align-items:center;background:#003580;color:#fff;border-radius:8px;padding:12px 16px;margin-bottom:14px}' +
    '.brand{font-weight:700;letter-spacing:.5px;margin-right:12px}.code{opacity:.85;font-family:monospace;font-size:15px}' +
    '.box{background:#fff;border:1px solid #e0e0e0;border-radius:8px;padding:22px;margin-bottom:14px}' +
    '.sum,.rb{display:grid;grid-template-columns:220px 1fr;gap:28px}' +
    '.f{margin-bottom:14px}label{display:block;color:#595959;font-size:13px;margin-bottom:2px}.big{font-size:19px}' +
    'h1{font-size:22px;font-style:italic;margin:0 0 10px}h2{font-size:18px;margin:0}' +
    '.lnk{display:block;color:#0071c2;font-style:italic;margin:4px 0;text-decoration:none}.lnk a{color:#0071c2;text-decoration:none}' +
    '.btns{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0 16px}.btn{border:1px solid #0071c2;color:#0071c2;border-radius:6px;padding:7px 14px;text-decoration:none;font-weight:600;font-size:14px}' +
    '.btn.wa{background:#25d366;border-color:#25d366;color:#fff}.btn.gold{background:#c9a227;border-color:#c9a227;color:#fff}' +
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 24px}' +
    '.note{border-top:1px solid #eee;padding-top:12px;margin-top:4px}.note p{margin:4px 0 0;white-space:pre-wrap}' +
    '.rh{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.meta{display:flex;flex-wrap:wrap;gap:18px;margin:10px 0;color:#333}' +
    '.info{font-weight:600;margin:6px 0 14px;font-size:14px}.room .rb{border-top:1px solid #e0e0e0;padding-top:18px}' +
    'img{width:100%;max-width:220px;border-radius:4px;display:block}' +
    'table{width:100%;border-collapse:collapse;font-size:14px}th{text-align:left;padding:8px 6px;border-bottom:1px solid #ddd}td{padding:10px 6px;border-bottom:1px solid #eee;vertical-align:top}' +
    '.r{text-align:right;white-space:nowrap}.sub td{font-weight:700}.tot td{font-weight:700;background:#f5f5f5}.neg{color:#137333}.muted{color:#777}' +
    '.chip{display:inline-block;border-radius:4px;padding:3px 10px;font-weight:700;font-size:13px;background:#e8f0fe;color:#1a56c4}.chip.sm{font-size:11px;padding:1px 7px}' +
    '.s-confirmed,.s-approved{background:#e6f4ea;color:#137333}.s-checkedin{background:#d2f1ef;color:#00695c}.s-completed,.s-thinking{background:#eee;color:#555}' +
    '.s-cancelled,.s-declined{background:#fce8e6;color:#c5221f}.s-noshow{background:#fef3e0;color:#b45309}.s-pending{background:#fef7e0;color:#a36a00}' +
    '@media(max-width:640px){.sum,.rb,.grid{grid-template-columns:1fr;gap:4px}.box{padding:16px}}' +
    '</style></head><body><div class="wrap">' + body + '</div></body></html>';
}

function getGoldCardFolder() {
  var folders = DriveApp.getFoldersByName(DRIVE_FOLDER);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(DRIVE_FOLDER);
}

function notifyOwner(data, code, cardUrl, timestamp) {
  data = data || {};
  var subject = 'New website booking — ' + HOTEL_NAME + ' (' + code + ')';
  var lines = [
    'A new booking request just came in from the website.', '',
    'Booking Code: ' + code,
    'Name: ' + (data.name || '-'),
    'Phone: ' + (data.phone || '-'),
    'Email: ' + (data.email || '-'),
    'Room: ' + (data.room || '-'),
    'Rate plan: ' + (data.planName || '-'),
    'Offer: ' + (data.promo ? data.promo + (data.promoCode ? ' · code ' + String(data.promoCode).toUpperCase() : '') : '-'),
    'Check-in: ' + (data.checkin || '-'),
    'Check-out: ' + (data.checkout || '-') + (data.nights ? ' (' + data.nights + ' nights)' : ''),
    'Guests: ' + (data.adults || data.guests || '-') + ' adults' + (data.children ? ', ' + data.children + ' children' : ''),
    (data.rooms && data.rooms.length > 1 ? 'Rooms:\n' + data.rooms.map(function (x, k) { return '  ' + (k + 1) + '. ' + x.room + ' — ' + (x.planName || '') + ' (' + (x.adults + x.children) + ' guests)' + (x.total ? ' — ' + (data.currency || '') + ' ' + x.total : ''); }).join('\n') : 'Rooms: 1'),
    'Price before discount: ' + (data.base ? (data.currency || '') + ' ' + data.base : '-'),
    'Discount: ' + (data.discount ? (data.currency || '') + ' ' + data.discount : '-'),
    'Taxes: ' + (data.taxes ? (data.currency || '') + ' ' + data.taxes : '-'),
    'Total: ' + (data.total ? (data.currency || '') + ' ' + data.total : 'price on request'),
    'Airport / station pickup request: ' + (data.pickup || 'none') + (data.pickup ? '  → set "Pickup Status" in the sheet (Approved / Declined / Thinking)' : ''),
    'Trips request: ' + (data.trips || 'none') + (data.trips ? '  → set "Trips Status" in the sheet' : ''),
    'Arrival: ' + (data.arrival || '-'),
    'Notes: ' + (data.message || '-'),
    'Received: ' + timestamp, '',
    cardUrl ? ('Gold Card (15% voucher) PDF: ' + cardUrl) : 'Gold Card could not be generated automatically — check the sheet for the error.', '',
    'Manage bookings: https://calmacairohotel.com/admin/',
    'Full record: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl()
  ];
  MailApp.sendEmail(getOwnerEmail(), subject, lines.join('\n'));
}

function jsonOutput(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Builds a "Gold Card" PDF for one booking: guest name, booking code,
 * stay details and a 15% voucher. Returns { url, error }: url is a
 * shareable Drive link on success, or null with `error` set to the
 * exact failure message on failure.
 */
function buildGoldCard(code, data, timestamp) {
  var doc, docFile;
  try {
    doc = DocumentApp.create(HOTEL_NAME + ' Gold Card — ' + code);
    var body = doc.getBody();
    body.setMarginTop(0).setMarginBottom(0).setMarginLeft(0).setMarginRight(0);
    body.setPageWidth(560).setPageHeight(340);

    var GOLD = '#B58A45';
    var GOLD_LIGHT = '#D8A85E';
    var ESPRESSO = '#241B12';
    var IVORY = '#F6F1E7';

    // Outer single-cell "card" table gives us a full-bleed dark background + gold border.
    var table = body.appendTable([['']]);
    table.setBorderWidth(2);
    table.setBorderColor(GOLD);
    var cell = table.getCell(0, 0);
    cell.setBackgroundColor(ESPRESSO);
    cell.setPaddingTop(26).setPaddingBottom(26).setPaddingLeft(34).setPaddingRight(34);

    // Docs adds one empty paragraph to a new cell automatically. Calling
    // setText('') on it throws "Cannot insert an empty text element", so
    // instead we reuse that very paragraph for our first line of text
    // below, and only appendParagraph() for every line after it.
    var firstLineUsed = false;

    function line(text, opts) {
      opts = opts || {};
      var p;
      if (!firstLineUsed) {
        p = cell.getChild(0).asParagraph();
        p.setText(text);
        firstLineUsed = true;
      } else {
        p = cell.appendParagraph(text);
      }
      p.setAlignment(opts.align || DocumentApp.HorizontalAlignment.LEFT);
      p.editAsText()
        .setForegroundColor(opts.color || IVORY)
        .setBold(!!opts.bold)
        .setFontSize(opts.size || 11)
        .setFontFamily('Georgia');
      p.setSpacingAfter(opts.spacingAfter != null ? opts.spacingAfter : 4);
      return p;
    }

    line('CALMA HOTEL', { color: GOLD_LIGHT, bold: true, size: 22, align: DocumentApp.HorizontalAlignment.CENTER, spacingAfter: 0 });
    line('G O L D   C A R D', { color: GOLD, bold: true, size: 11, align: DocumentApp.HorizontalAlignment.CENTER, spacingAfter: 16 });

    line('Guest', { color: GOLD, size: 9, spacingAfter: 0 });
    line(data.name || '-', { color: IVORY, bold: true, size: 15, spacingAfter: 6 });

    var contactLine = (data.email || '-') + '   |   ' + (data.phone || '-');
    line(contactLine, { color: IVORY, size: 10, spacingAfter: 10 });

    line('Booking Code', { color: GOLD, size: 9, spacingAfter: 0 });
    line(code, { color: IVORY, bold: true, size: 15, spacingAfter: 10 });

    var stayDetails = 'Room: ' + (data.room || '-') +
      '   |   Check-in: ' + (data.checkin || '-') +
      '   |   Check-out: ' + (data.checkout || '-') +
      '   |   Guests: ' + (data.guests || '-');
    line(stayDetails, { color: IVORY, size: 10.5, spacingAfter: 18 });

    // Voucher banner — plain highlighted text lines. IMPORTANT: Google Docs'
    // Apps Script API does NOT support nesting a table inside another
    // table's cell, so we simulate the "banner" look with a gold text
    // background instead of appendTable() here.
    var vp1 = cell.appendParagraph('   ' + VOUCHER_PCT + ' OFF YOUR NEXT STAY   ');
    vp1.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    vp1.setSpacingBefore(4).setSpacingAfter(2);
    vp1.editAsText()
      .setForegroundColor(ESPRESSO)
      .setBackgroundColor(GOLD)
      .setBold(true)
      .setFontSize(14)
      .setFontFamily('Georgia');

    var vp2 = cell.appendParagraph('   Present this card and booking code at check-in. One use per stay.   ');
    vp2.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    vp2.setSpacingBefore(0).setSpacingAfter(14);
    vp2.editAsText()
      .setForegroundColor(ESPRESSO)
      .setBackgroundColor(GOLD)
      .setFontSize(9)
      .setFontFamily('Georgia');

    var footer = cell.appendParagraph(HOTEL_NAME + '   ·   ' + HOTEL_PHONE + '   ·   Issued ' + Utilities.formatDate(timestamp, Session.getScriptTimeZone() || 'GMT+2', 'dd MMM yyyy'));
    footer.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    footer.setSpacingBefore(16);
    footer.editAsText().setForegroundColor(GOLD).setFontSize(8).setFontFamily('Georgia');

    doc.saveAndClose();

    docFile = DriveApp.getFileById(doc.getId());
    var pdfBlob = docFile.getAs('application/pdf').setName(HOTEL_NAME + ' Gold Card - ' + code + '.pdf');

    var folder = getGoldCardFolder();
    var pdfFile = folder.createFile(pdfBlob);
    pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    // Clean up the intermediate Google Doc — we only need to keep the PDF.
    docFile.setTrashed(true);

    return { url: pdfFile.getUrl(), error: null };
  } catch (err) {
    if (docFile) { try { docFile.setTrashed(true); } catch (e2) {} }
    Logger.log('Gold Card generation failed: ' + err);
    return { url: null, error: String(err) };
  }
}

// ======== PRICING ENGINE — identical copy of /assets/js/pricing.js (keep in sync) ========
/* =========================================================
   CALMA HOTEL — pricing engine (shared)
   The SAME code runs on the website, in the admin panel and inside the
   Google Apps Script backend (pasted into Code.gs), so the price a guest
   sees is exactly the price saved with the booking.

   Content model (all edited from /admin/):
   room.price            base nightly price
   room.rates[date]      price for one exact night (calendar override)
   room.inventory        how many rooms of this type exist (blank = not tracked)
   room.minNights        minimum stay for this room
   room.blocked[]        closed date ranges {from,to}
   room.maxNights        maximum stay
   room.cta / room.ctd   {date:1} closed to arrival / closed to departure
   room.baseOcc          guests included in the price (default = maxGuests)
   room.extraAdult       fee per extra adult per night;  room.childFee per child per night
   C.settings.taxes[]    {name, pct, perNight, included}
   C.seasons[]           {name, from, to, days[0-6], mode 'pct'|'fixed', value, rooms[], active}
   C.ratePlans[]         {id, name, adjust %, breakfast, refundable, cancellation, minNights, rooms[], active}
   C.promos[]            {id, name, type 'basic'|'early'|'last'|'los'|'code', pct, days, minNights,
                          codeHash, bookFrom, bookTo, stayFrom, stayTo, rooms[], plans[], active}
   Dates are 'YYYY-MM-DD' strings; all maths is done in UTC.
   ========================================================= */
(function (root) {
  var DAY = 864e5;
  function P(s) { var a = String(s).split('-'); return Date.UTC(+a[0], +a[1] - 1, +a[2]); }
  function iso(t) { return new Date(t).toISOString().slice(0, 10); }
  function add(s, n) { return iso(P(s) + n * DAY); }
  function nights(a, b) { return a && b ? Math.round((P(b) - P(a)) / DAY) : 0; }
  function dow(s) { return new Date(P(s)).getUTCDay(); }
  function num(v) { return v == null || v === '' || isNaN(v) ? null : Number(v); }
  function applies(list, id) { return !list || !list.length || list.indexOf(id) >= 0; }
  function inRange(d, f, t) { return (!f || d >= f) && (!t || d <= t); }
  function each(cin, cout, fn) { for (var d = cin, i = 0; d < cout && i < 400; d = add(d, 1), i++) fn(d); }

  /** Base price of one night (before rate plan & promotions). null = price on request. */
  function nightly(C, r, d) {
    var ov = r.rates ? num(r.rates[d]) : null;
    if (ov != null && ov > 0) return ov;
    var p = num(r.price);
    if (p == null || p <= 0) return null;
    var base = p;
    (C.seasons || []).forEach(function (s) {
      if (s.active === false || !applies(s.rooms, r.id) || !inRange(d, s.from, s.to)) return;
      if (s.days && s.days.length && s.days.indexOf(dow(d)) < 0) return;
      var v = num(s.value); if (v == null) return;
      p = s.mode === 'fixed' ? v : p + base * v / 100;
    });
    return Math.max(0, Math.round(p));
  }
  /** Is this night closed for the room? */
  function closed(r, d) { return (r.blocked || []).some(function (x) { return x && x.from && x.to && d >= x.from && d <= x.to; }); }
  function closedFor(r, cin, cout) { var c = false; each(cin, cout, function (d) { if (closed(r, d)) c = true; }); return c; }

  var DEFAULT_PLAN = { id: 'standard', name: 'Standard rate', adjust: 0, breakfast: true, refundable: true, cancellation: '' };
  function plans(C, r) {
    var L = (C.ratePlans || []).filter(function (p) { return p.active !== false && applies(p.rooms, r.id); });
    return L.length ? L : [DEFAULT_PLAN];
  }

  function promoBasicOk(pr, r, plan, cin, cout, today, codeHash) {
    if (pr.active === false || !(num(pr.pct) > 0)) return false;
    if (!applies(pr.rooms, r.id) || !applies(pr.plans, plan.id)) return false;
    if (!inRange(today, pr.bookFrom, pr.bookTo)) return false;
    var n = nights(cin, cout), lead = nights(today, cin);
    if (num(pr.minNights) && n < num(pr.minNights)) return false;
    if (pr.type === 'early' && lead < (num(pr.days) || 0)) return false;
    if (pr.type === 'last' && lead > (num(pr.days) || 0)) return false;
    if (pr.type === 'code' && (!codeHash || !pr.codeHash || codeHash !== pr.codeHash)) return false;
    return true;
  }

  /**
   * Full price for a stay.
   * o = { today:'YYYY-MM-DD', codeHash:'…', adults, children }
   * → { plan, nights, priced, base, discount, extras, total, taxes, grand, promo, perNight[],
   *     minNights, minOk, maxNights, maxOk, closed, cta, ctd, ok }
   */
  function quote(C, r, planId, cin, cout, o) {
    o = o || {};
    var today = o.today || iso(Date.now()), n = nights(cin, cout);
    var pl = plans(C, r), plan = pl.filter(function (x) { return x.id === planId; })[0] || pl[0];
    var adj = 1 + (num(plan.adjust) || 0) / 100;
    var res = { plan: plan, nights: n, priced: n > 0, base: 0, discount: 0, total: 0, promo: null, perNight: [] };
    each(cin, cout, function (d) {
      var b = nightly(C, r, d);
      if (b == null) res.priced = false;
      res.perNight.push({ date: d, price: b == null ? null : Math.round(b * adj) });
    });
    var mn = Math.max(num(r.minNights) || 0, num(plan.minNights) || 0);
    var mx = num(r.maxNights) || num(plan.maxNights) || 0;
    res.minNights = mn; res.minOk = n >= Math.max(1, mn); res.maxNights = mx; res.maxOk = !mx || n <= mx;
    res.closed = closedFor(r, cin, cout); res.cta = false; res.ctd = false; // arrival/departure restrictions were removed
    res.ok = n > 0 && res.minOk && res.maxOk && !res.closed && !res.cta && !res.ctd;
    if (!res.priced) { res.base = res.total = res.grand = null; return res; }
    res.perNight.forEach(function (x) { res.base += x.price; });
    var best = null, bestOff = 0;
    (C.promos || []).forEach(function (pr) {
      if (!promoBasicOk(pr, r, plan, cin, cout, today, o.codeHash)) return;
      var off = 0;
      res.perNight.forEach(function (x) { if (inRange(x.date, pr.stayFrom, pr.stayTo)) off += x.price * num(pr.pct) / 100; });
      if (off > bestOff) { bestOff = off; best = pr; }
    });
    res.discount = Math.round(bestOff);
    // occupancy: extra adults / children beyond what the price includes
    var ad = num(o.adults) || 0, ch = num(o.children) || 0, inc = num(r.baseOcc) || num(r.maxGuests) || 2;
    res.extras = Math.round(n * (Math.max(0, ad - inc) * (num(r.extraAdult) || 0) + ch * (num(r.childFee) || 0)));
    res.total = res.base - res.discount + res.extras;
    // taxes & fees (only the ones not already included in the price)
    res.taxes = 0; res.taxLines = [];
    ((C.settings && C.settings.taxes) || []).forEach(function (t) {
      if (!t || t.included) return;
      var v = Math.round((num(t.pct) || 0) * res.total / 100 + (num(t.perNight) || 0) * n);
      if (v > 0) { res.taxes += v; res.taxLines.push({ name: t.name, amount: v }); }
    });
    res.grand = res.total + res.taxes;
    if (best) res.promo = { id: best.id, name: best.name, pct: num(best.pct), type: best.type };
    return res;
  }

  /** Rooms left for the stay. booked = {roomId:{date:count}}. null = not tracked. */
  function left(r, cin, cout, booked) {
    var inv = num(r.inventory); if (inv == null) return null;
    var m = 0;
    each(cin, cout, function (d) { var c = (booked && booked[r.id] && booked[r.id][d]) || 0; if (c > m) m = c; });
    return Math.max(0, inv - m);
  }

  /** Lowest one-night price to show on room cards ("From …"). */
  function fromPrice(C, r, today) {
    today = today || iso(Date.now());
    var cin = add(today, 1), cout = add(today, 2), best = null;
    plans(C, r).forEach(function (p) {
      if ((num(p.minNights) || 0) > 1) return;
      var q = quote(C, r, p.id, cin, cout, { today: today });
      if (q.priced && (!best || q.total < best.total)) best = q;
    });
    if (!best) return null;
    var std = quote(C, r, plans(C, r)[0].id, cin, cout, { today: today });
    return { price: best.total, was: std.priced && std.base > best.total ? std.base : null, promo: best.promo };
  }
  /** The best public deal for a room (for badges). */
  function bestDeal(C, r, today) {
    today = today || iso(Date.now());
    var b = null;
    (C.promos || []).forEach(function (pr) {
      if (pr.active === false || pr.type === 'code' || !(num(pr.pct) > 0) || !applies(pr.rooms, r.id)) return;
      if (!inRange(today, pr.bookFrom, pr.bookTo) || (pr.stayTo && pr.stayTo < today)) return;
      if (!b || num(pr.pct) > num(b.pct)) b = pr;
    });
    return b;
  }

  root.CalmaPricing = { nightly: nightly, quote: quote, plans: plans, left: left, closed: closed, closedFor: closedFor, fromPrice: fromPrice, bestDeal: bestDeal, add: add, nights: nights, dow: dow, iso: iso };
})(typeof window !== 'undefined' ? window : this);
