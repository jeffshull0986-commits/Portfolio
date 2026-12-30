/**
 * Pick'em → Google Sheets
 *
 * Setup, once:
 *   1. Make a new Google Sheet. Extensions → Apps Script.
 *   2. Delete whatever's in Code.gs, paste this in, save.
 *   3. Deploy → New deployment → type "Web app".
 *        Execute as:      Me
 *        Who has access:  Anyone            <-- must be "Anyone", not "Anyone with a Google account"
 *   4. Copy the /exec URL it gives you into the pick'em page (DEFAULT_EP in
 *      pickem.html), or into Commissioner tools to point one browser at it.
 *
 * "Anyone" is what keeps your friends from having to sign in. The URL is
 * long and unguessable, but treat it as semi-public: anyone who gets it can
 * append a row. That's fine for a pick'em pool and not fine for anything else.
 *
 * If you ever edit this file, you have to Deploy → Manage deployments →
 * edit → New version, or the live URL keeps running the old code.
 *
 * Five tabs, made as needed:
 *   Picks    one row per player per card, newest submission wins
 *   Cards    the card each week's picks are supposed to be against
 *   Results  which side covered, per card — the season is added up from this
 *   Ledger   weeks carried in from before the sheet kept the season
 *   Log      what went wrong, and what went right after going wrong
 */

var SHEET_NAME = 'Picks';
var CARDS_NAME = 'Cards';
var RESULTS_NAME = 'Results';
var LEDGER_NAME = 'Ledger';
var LOG_NAME   = 'Log';
var MAX_GAMES  = 50;   // bowl season grows as the playoff fills in; raising this re-shapes the Picks tab
var LOG_LIMIT  = 300;   // rows handed back to the commissioner's Trouble panel

/* ---------------------------------------------------------------- write */

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return json_({ ok: false, error: 'busy' });
  }
  try {
    var data = JSON.parse(e.postData.contents);
    var action = String(data.action || 'picks');
    if (action === 'register') return registerCard_(data);
    if (action === 'results')  return storeResults_(data);
    if (action === 'ledger')   return storeLedger_(data);
    return storePicks_(data);
  } catch (err) {
    log_('error', '', '', 'could not read the submission: ' + err, '', '');
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function storePicks_(data) {
  var week = String(data.week || '').trim();
  var name = String(data.name || '').trim();
  var fp   = String(data.fp || '').trim();
  var games = data.games || [];

  if (!name) {
    log_('error', week, '', 'a card arrived with no name on it', fp, '');
    return json_({ ok: false, error: 'no name' });
  }

  var ref = reference_(week);
  var flag = '';

  if (!ref.fp && fp) {
    // nobody has registered this week's card, so the first one in sets it
    setReference_(week, fp, games, 'first submission (' + name + ')', data.starts);
    ref = reference_(week);
    log_('info', week, name, 'no card was registered, so this one became the reference', fp, fp);
  }

  if (ref.fp && fp && fp !== ref.fp) {
    if (sharePrefix_(ref.games, games)) {
      // games were added to the end of the same card, so this is not a different one
      if (games.length > ref.games.length) {
        setReference_(week, fp, games, 'grew to ' + games.length + ' games (' + name + ')', data.starts);
        log_('info', week, name, 'card grew from ' + ref.games.length + ' games to ' + games.length +
             '; the registered card now matches', fp, ref.fp);
        ref = reference_(week);
      }
    } else {
      flag = 'MISMATCH';
      log_('warn', week, name, 'picked a different card — ' + diff_(ref.games, games), fp, ref.fp);
    }
  }

  if (data.retryOf) {
    log_('info', week, name, 'this card failed to send at ' + data.retryOf + ' and went through on a retry', fp, ref.fp);
  }

  var sh = picksSheet_();
  var before = existingPicks_(sh, week, name);          // read it before it is replaced
  removeExisting_(sh, week, name);

  var picks = (data.picks || []).slice(0, MAX_GAMES).map(String);
  while (picks.length < MAX_GAMES) picks.push('');

  // whatever has already kicked off is settled: it keeps the pick it had
  var now = new Date().getTime(), late = [], knowKickoffs = false;
  for (var i = 0; i < picks.length; i++) {
    var t = Date.parse(String((ref.starts || [])[i] || ''));
    if (!isFinite(t)) continue;
    knowKickoffs = true;
    if (now < t) continue;
    var held = String(before[i] || '');
    if (String(picks[i]) !== held) {
      late.push((i + 1) + ' ' + (String(picks[i]) || 'blank'));
      picks[i] = held;
    }
  }
  if (late.length) {
    log_('warn', week, name, 'tried to change ' + late.length + ' game(s) already kicked off: ' +
         late.slice(0, 4).join(', ') + (late.length > 4 ? ', …' : '') + ' — kept what was there', fp, ref.fp);
  }
  if (!knowKickoffs) {
    log_('info', week, name, 'kickoffs are not on the registered card, so late changes cannot be refused', fp, ref.fp);
  }

  sh.appendRow([new Date(), week, name].concat(picks).concat([flag, fp]));
  log_('info', week, name, describeTurnIn_(before, picks), fp, ref.fp);
  return json_({ ok: true, flagged: !!flag, reference: ref.fp, refused: late.length });
}

/** The commissioner says which card this week's picks are supposed to be against. */
function registerCard_(data) {
  var week = String(data.week || '').trim();
  var fp   = String(data.fp || '').trim();
  if (!week || !fp) return json_({ ok: false, error: 'need a card name and fingerprint' });

  var had = reference_(week);
  setReference_(week, fp, data.games || [], 'commissioner', data.starts);
  log_('info', week, '', had.fp && had.fp !== fp
      ? 'the registered card was replaced'
      : 'card registered', fp, had.fp || fp);

  // a card that only grew leaves earlier rows alone: they picked these same games
  var grew = sharePrefix_(had.games, data.games || []);
  var stale = grew ? 0 : reflag_(week, fp);
  if (grew && had.fp && had.fp !== fp) {
    log_('info', week, '', 'registered card grew to ' + (data.games || []).length + ' games', fp, had.fp);
  }
  if (stale) log_('warn', week, '', stale + ' row(s) already in the sheet are against a different card', fp, had.fp || '');

  return json_({ ok: true, reflagged: stale });
}

/** Which side covered each game, so the season can be added up from one place. */
function storeResults_(data) {
  var week = String(data.week || '').trim();
  var grades = data.grades || [];
  if (!week) return json_({ ok: false, error: 'need a card name' });
  if (!grades.length) return json_({ ok: false, error: 'nothing graded yet' });

  var sh = resultsSheet_();
  if (sh.getLastRow() >= 2) {
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]).trim().toLowerCase() === week.toLowerCase()) sh.deleteRow(i + 2);
    }
  }
  var done = data.done !== false;                       // a save mid-grading says done:false
  sh.appendRow([week, grades.join(','), new Date(), String(data.fp || ''), done ? 'final' : 'grading']);
  if (done) {
    log_('info', week, '', 'results banked for ' + graded_(grades) + ' game(s)', String(data.fp || ''), '');
  }
  return json_({ ok: true, done: done, season: season_() });
}

function graded_(grades) {
  var n = 0;
  for (var i = 0; i < grades.length; i++) if (String(grades[i] || '').trim()) n++;
  return n;
}

/** Weeks played before the sheet kept score, carried in from an exported ledger. */
function storeLedger_(data) {
  var rows = data.ledger || [];
  if (!rows.length) return json_({ ok: false, error: 'nothing to import' });

  var sh = ledgerSheet_();
  var weeks = {};
  rows.forEach(function (r) { if (String(r.week || '').trim()) weeks[String(r.week).trim().toLowerCase()] = 1; });

  // an import replaces those weeks rather than stacking onto them
  if (sh.getLastRow() >= 2) {
    var have = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (var i = have.length - 1; i >= 0; i--) {
      if (weeks[String(have[i][0]).trim().toLowerCase()]) sh.deleteRow(i + 2);
    }
  }
  var added = 0;
  rows.forEach(function (r) {
    var week = String(r.week || '').trim(), name = String(r.name || '').trim();
    if (!week || !name) return;
    sh.appendRow([week, name, Number(r.w) || 0, Number(r.l) || 0, new Date()]);
    added++;
  });
  log_('info', '', '', 'carried in ' + added + ' row(s) across ' + Object.keys(weeks).length + ' week(s)', '', '');
  return json_({ ok: true, added: added, season: season_() });
}

function allLedger_() {
  var sh = ledgerSheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues()
    .filter(function (r) { return String(r[0]).trim() && String(r[1]).trim(); })
    .map(function (r) {
      return { week: String(r[0]).trim(), name: String(r[1]).trim(), w: Number(r[2]) || 0, l: Number(r[3]) || 0 };
    });
}

/** Adds up every banked card. No browser holds any of this. */
function season_() {
  var results = allResults_(), ledger = allLedger_();
  if (!results.length && !ledger.length) return { weeks: [], players: [], skipped: 0 };
  var graded = {};

  var picks = allPicks_(), players = {}, weeks = [], skipped = 0;

  results.forEach(function (r) {
    if (!r.done) return;                                 // still being graded: not in the standings yet
    var card = reference_(r.week);
    if (!card.games.length) return;          // no game list, so a/h means nothing
    weeks.push(r.week);
    graded[r.week.toLowerCase()] = 1;

    picks.forEach(function (p) {
      if (String(p.week).trim().toLowerCase() !== r.week.toLowerCase()) return;
      if (p.flag) { skipped++; return; }      // picked a different card, cannot be scored
      var name = p.name, w = 0, l = 0;
      for (var i = 0; i < r.grades.length && i < card.games.length; i++) {
        var g = String(r.grades[i] || '').trim();
        if (!g) continue;
        if (g === 'push') { w++; continue; }
        var sides = String(card.games[i]).split('>');
        var covered = (g === 'a' ? sides[0] : sides[1]) || '';
        var took = String(p.picks[i] || '');
        if (!took) { l++; continue; }
        if (took.trim().toLowerCase() === covered.trim().toLowerCase()) w++; else l++;
      }
      if (!players[name]) players[name] = { name: name, w: 0, l: 0, weeks: 0 };
      players[name].w += w; players[name].l += l; players[name].weeks++;
    });
  });

  // carried-in weeks count too, unless this sheet graded that week itself
  ledger.forEach(function (r) {
    if (graded[r.week.toLowerCase()]) return;
    if (weeks.indexOf(r.week) === -1) weeks.push(r.week);
    if (!players[r.name]) players[r.name] = { name: r.name, w: 0, l: 0, weeks: 0 };
    players[r.name].w += r.w; players[r.name].l += r.l; players[r.name].weeks++;
  });

  var rows = Object.keys(players).map(function (k) { return players[k]; });
  rows.sort(function (a, b) { return (b.w - b.l) - (a.w - a.l) || b.w - a.w; });
  return { weeks: weeks, players: rows, skipped: skipped };
}

function allResults_() {
  var sh = resultsSheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues()
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) {
      // a row from before grading-in-progress existed was always a finished one
      return { week: String(r[0]).trim(), grades: String(r[1] || '').split(','),
               at: (r[2] instanceof Date) ? r[2].toISOString() : String(r[2] || ''),
               fp: String(r[3] || ''),
               done: String(r[4] || 'final').trim().toLowerCase() !== 'grading' };
    });
}

function allPicks_() {
  var sh = picksSheet_();
  if (sh.getLastRow() < 2) return [];
  var width = 3 + MAX_GAMES + 2;
  return sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues()
    .filter(function (r) { return String(r[2]).trim(); })
    .map(function (r) {
      return {
        week: String(r[1]), name: String(r[2]),
        picks: r.slice(3, 3 + MAX_GAMES).map(String),
        flag: String(r[3 + MAX_GAMES] || '')
      };
    });
}

/* ----------------------------------------------------------------- read */

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (String(p.log || '') === '1') return json_({ ok: true, log: readLog_() });
    if (String(p.season || '') === '1') return json_({ ok: true, season: season_() });

    // the grading done on another device, so it can be picked up here
    if (String(p.grades || '') === '1') {
      var want = String(p.week || '').trim(), row = null;
      allResults_().forEach(function (r) {
        if (!want || r.week.toLowerCase() === want.toLowerCase()) row = r;
      });
      return json_({ ok: true, found: !!row, week: row ? row.week : want,
                     grades: row ? row.grades : [], banked: row ? row.at : '',
                     done: row ? row.done : false });
    }

    var week = String(p.week || '').trim().toLowerCase();
    var sh = picksSheet_();
    if (sh.getLastRow() < 2) return json_({ ok: true, entries: [], log: [] });

    var width = 3 + MAX_GAMES + 2;
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues();
    var entries = [];
    rows.forEach(function (r) {
      if (!String(r[2]).trim()) return;
      if (week && String(r[1]).trim().toLowerCase() !== week) return;
      // blanks are kept: a card can be turned in part-done, and which game a
      // pick belongs to is its position, so squeezing the gaps out moves them
      var picks = r.slice(3, 3 + MAX_GAMES).map(String);
      while (picks.length && !picks[picks.length - 1].trim()) picks.pop();
      entries.push({
        name: String(r[2]),
        picks: picks,
        flag: String(r[3 + MAX_GAMES] || ''),
        at: (r[0] instanceof Date) ? r[0].toISOString() : String(r[0] || '')
      });
    });
    return json_({ ok: true, entries: entries });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function readLog_() {
  var sh = logSheet_();
  if (sh.getLastRow() < 2) return [];
  var n = Math.min(LOG_LIMIT, sh.getLastRow() - 1);
  var rows = sh.getRange(sh.getLastRow() - n + 1, 1, n, 6).getValues();
  return rows.map(function (r) {
    return {
      at: r[0] instanceof Date ? r[0].toISOString() : String(r[0]),
      level: String(r[1]), card: String(r[2]), who: String(r[3]),
      detail: String(r[4]), fp: String(r[5])
    };
  }).reverse();
}

/* ------------------------------------------------------------ the card */

function reference_(week) {
  var sh = cardsSheet_();
  if (sh.getLastRow() < 2) return { fp: '', games: [] };
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][0]).trim().toLowerCase() === week.toLowerCase()) {
      return { fp: String(rows[i][1]),
               games: String(rows[i][2] || '').split('|').filter(String),
               starts: String(rows[i][5] || '').split('|') };
    }
  }
  return { fp: '', games: [], starts: [] };
}

function setReference_(week, fp, games, source, starts) {
  var sh = cardsSheet_();
  if (sh.getLastRow() >= 2) {
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]).trim().toLowerCase() === week.toLowerCase()) sh.deleteRow(i + 2);
    }
  }
  sh.appendRow([week, fp, (games || []).join('|'), new Date(), source, (starts || []).join('|')]);
}

/** True when one game list is the start of the other: the card grew, rather than changed. */
function sharePrefix_(a, b) {
  a = a || []; b = b || [];
  if (!a.length || !b.length) return false;
  var n = Math.min(a.length, b.length);
  for (var i = 0; i < n; i++) {
    if (String(a[i]) !== String(b[i])) return false;
  }
  return true;
}

/** Says what is actually different, rather than just that something is. */
function diff_(refGames, gotGames) {
  if (!refGames.length || !gotGames.length) return 'no game list to compare';
  if (refGames.length !== gotGames.length) {
    return 'their card has ' + gotGames.length + ' games, the registered one has ' + refGames.length;
  }
  var off = [];
  for (var i = 0; i < refGames.length; i++) {
    if (String(refGames[i]) !== String(gotGames[i])) {
      off.push('#' + (i + 1) + ' ' + gotGames[i] + ' instead of ' + refGames[i]);
    }
  }
  if (!off.length) return 'same games in the same order — the fingerprints should not differ';
  return off.length + ' of ' + refGames.length + ' differ: ' + off.slice(0, 3).join('; ') + (off.length > 3 ? '; …' : '');
}

/** Marks rows already in the sheet that were against some other card. */
function reflag_(week, fp) {
  var sh = picksSheet_();
  if (sh.getLastRow() < 2) return 0;
  var col = 3 + MAX_GAMES;                       // Flag
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, col + 2).getValues();
  var n = 0;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][1]).trim().toLowerCase() !== week.toLowerCase()) continue;
    var rowFp = String(rows[i][col + 1] || '');
    var want = (rowFp && rowFp !== fp) ? 'MISMATCH' : '';
    if (String(rows[i][col] || '') !== want) {
      sh.getRange(i + 2, col + 1).setValue(want);
      if (want) n++;
    } else if (want) { n++; }
  }
  return n;
}

/* --------------------------------------------------------------- sheets */

/** What this player's row holds right now, so a resubmission can be compared to it. */
function existingPicks_(sh, week, name) {
  if (sh.getLastRow() < 2) return [];
  var width = 3 + MAX_GAMES + 2;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][1]).trim().toLowerCase() === week.toLowerCase() &&
        String(rows[i][2]).trim().toLowerCase() === name.toLowerCase()) {
      return rows[i].slice(3, 3 + MAX_GAMES).map(String);
    }
  }
  return [];
}

/** One line saying what this turn-in actually did, so the Log is a trail. */
function describeTurnIn_(before, after) {
  var made = 0, i;
  for (i = 0; i < after.length; i++) if (String(after[i]).trim()) made++;
  if (!before.length) return 'turned in a new card, ' + made + ' pick(s)';
  var added = [], changed = [];
  for (i = 0; i < after.length; i++) {
    var b = String(before[i] || '').trim(), a = String(after[i] || '').trim();
    if (b === a) continue;
    if (!b) added.push((i + 1) + ' ' + a);
    else changed.push((i + 1) + ' ' + b + '\u2192' + (a || 'blank'));
  }
  if (!added.length && !changed.length) return 'turned the same card in again, ' + made + ' pick(s)';
  var bits = [];
  if (added.length) bits.push('added ' + added.length + ' (' + added.slice(0, 4).join(', ') + (added.length > 4 ? ', …' : '') + ')');
  if (changed.length) bits.push('changed ' + changed.length + ' (' + changed.slice(0, 4).join(', ') + (changed.length > 4 ? ', …' : '') + ')');
  return 'turned in ' + made + ' pick(s): ' + bits.join('; ');
}

/** A resubmitted card replaces the earlier one instead of stacking up. */
function removeExisting_(sh, week, name) {
  if (sh.getLastRow() < 2) return;
  var rows = sh.getRange(2, 2, sh.getLastRow() - 1, 2).getValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    var sameWeek = String(rows[i][0]).trim().toLowerCase() === week.toLowerCase();
    var sameName = String(rows[i][1]).trim().toLowerCase() === name.toLowerCase();
    if (sameWeek && sameName) sh.deleteRow(i + 2);
  }
}

function picksHeader_() {
  var head = ['Submitted', 'Card', 'Player'];
  for (var i = 1; i <= MAX_GAMES; i++) head.push('Game ' + i);
  head.push('Flag', 'Card id');
  return head;
}

function picksSheet_() {
  var sh = sheet_(SHEET_NAME, picksHeader_());
  widenPicks_(sh);          // rows written under a narrower card are moved across once
  return sh;
}

/**
 * Picks are read by position, so raising MAX_GAMES moves the Flag and Card id
 * columns and would leave older rows holding them where a pick now belongs.
 * This puts every row into the current shape. It runs once, on the first use
 * after the change, and does nothing from then on. Running it by hand from the
 * editor is harmless. Sheet > File > Version history undoes it if needed.
 */
function widenPicks_(sh) {
  var head = picksHeader_();
  var width = sh.getLastColumn();
  if (width < 4) return '';

  var cur = sh.getRange(1, 1, 1, width).getValues()[0].map(function (v) { return String(v).trim(); });
  var flagAt = cur.indexOf('Flag'), idAt = cur.indexOf('Card id');
  if (flagAt < 0 || idAt < 0) return '';                                   // nothing to go by
  if (flagAt === head.length - 2 && idAt === head.length - 1) return '';   // already right

  var rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues() : [];
  var out = [];
  for (var r = 0; r < rows.length; r++) {
    var from = rows[r], line = [];
    for (var c = 0; c < head.length; c++) line.push('');
    line[0] = from[0]; line[1] = from[1]; line[2] = from[2];
    for (var g = 3; g < flagAt && (g - 3) < MAX_GAMES; g++) line[g] = from[g];
    line[head.length - 2] = from[flagAt];
    line[head.length - 1] = from[idAt];
    out.push(line);
  }

  ensureColumns_(sh, head.length);
  sh.clear();
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (out.length) sh.getRange(2, 1, out.length, head.length).setValues(out);
  sh.setFrozenRows(1);
  log_('info', '', '', 'Picks tab reshaped for ' + MAX_GAMES + ' games; ' + out.length + ' row(s) moved', '', '');
  return 'moved ' + out.length;
}

/** Run from the editor if you would rather do the move yourself than wait for the first submission. */
function reshapePicksTab() {
  var done = widenPicks_(picksSheet_());
  return done ? done + ' row(s) moved into the wider layout.' : 'Nothing to move.';
}
function cardsSheet_()   { return sheet_(CARDS_NAME, ['Card', 'Card id', 'Games', 'Registered', 'By', 'Kickoffs']); }
function resultsSheet_() { return sheet_(RESULTS_NAME, ['Card', 'Who covered', 'Banked', 'Card id', 'Status']); }
function ledgerSheet_()  { return sheet_(LEDGER_NAME,  ['Card', 'Player', 'Won', 'Lost', 'Carried in']); }
function logSheet_()   { return sheet_(LOG_NAME,   ['When', 'Level', 'Card', 'Player', 'What happened', 'Card id']); }

function sheet_(name, head) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  ensureColumns_(sh, head.length);
  if (sh.getLastRow() === 0) {
    sh.appendRow(head);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  } else if (sh.getLastColumn() < head.length && isPrefix_(sh, head)) {
    // an older sheet from before these columns existed
    var from = sh.getLastColumn() + 1;
    var add = head.slice(from - 1);
    sh.getRange(1, from, 1, add.length).setValues([add]).setFontWeight('bold');
  }
  return sh;
}

/** A sheet's grid starts at 26 columns; a wide card needs more than that. */
function ensureColumns_(sh, n) {
  var have = sh.getMaxColumns();
  if (have < n) sh.insertColumnsAfter(have, n - have);
}

/** True when the sheet's header is the start of this one, so appending is safe. */
function isPrefix_(sh, head) {
  var w = sh.getLastColumn();
  if (w < 1 || w > head.length) return false;
  var cur = sh.getRange(1, 1, 1, w).getValues()[0];
  for (var i = 0; i < w; i++) {
    if (String(cur[i]).trim() !== String(head[i])) return false;
  }
  return true;
}

function log_(level, card, who, detail, fp, ref) {
  try {
    logSheet_().appendRow([new Date(), level, card, who,
      detail + (ref && fp && ref !== fp ? ' (registered card ' + ref + ')' : ''), fp]);
  } catch (err) { /* a log that breaks the submission is worse than no log */ }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
