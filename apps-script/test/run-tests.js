/*
 * Tests Code.gs against a stand-in Google Sheet, without touching Google.
 * Run:  node apps-script/test/run-tests.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');

// ---------- stand-in Google services ----------
function chain(target) {
  // Any formatting call we do not model (setFontWeight, setBackground...) just returns the object.
  return new Proxy(target, { get: (t, k) => (k in t ? t[k] : () => chain(t)) });
}
function makeSheet(name) {
  const data = []; // array of rows (arrays)
  const sh = {
    name, data, frozen: 0, validations: [],
    getLastRow() {
      for (let i = data.length - 1; i >= 0; i--) if (data[i].some(v => v !== '' && v !== null && v !== undefined)) return i + 1;
      return 0;
    },
    getRange(r, c, nr = 1, nc = 1) {
      return chain({
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const row = [];
            for (let j = 0; j < nc; j++) { let v = (data[r - 1 + i] || [])[c - 1 + j]; if (typeof v === 'string' && v[0] === "'") v = v.slice(1); /* like Google Sheets: the apostrophe is not part of the value */ row.push(v === undefined ? '' : v); }
            out.push(row);
          }
          return out;
        },
        setValues(vals) {
          vals.forEach((row, i) => { data[r - 1 + i] = data[r - 1 + i] || []; row.forEach((v, j) => { data[r - 1 + i][c - 1 + j] = v; }); });
          return this;
        },
        setDataValidation(rule) { sh.validations.push({ c, rule }); return this; }
      });
    },
    appendRow(row) { data[sh.getLastRow()] = row.slice(); },
    setFrozenRows(n) { sh.frozen = n; }
  };
  return sh;
}
function makeSpreadsheet() {
  const sheets = {};
  return { sheets,
    getSheetByName: n => sheets[n] || null,
    insertSheet: n => (sheets[n] = makeSheet(n)) };
}

let ss = makeSpreadsheet();
const ctx = {
  SpreadsheetApp: {
    getActiveSpreadsheet: () => ss,
    newDataValidation: () => chain({ build: () => ({ rule: true }) }),
    getUi: () => chain({})
  },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => chain({ body: s, setMimeType() { return this; } }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  Utilities: { getUuid: () => crypto.randomUUID() },
  console, Date, JSON, Math, Object, Array, String, Number, isFinite
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), ctx);

// Call through the real web entry points, the same way the site will.
function post(body) {
  const out = ctx.doPost({ postData: { contents: JSON.stringify(body) } });
  return JSON.parse(out.body);
}
function get(params) { return JSON.parse(ctx.doGet({ parameter: params }).body); }

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}
const settingsVal = key => ss.sheets.Settings.data.find(r => r[0] === key)[1];

// ---------- tests ----------
console.log('Setup');
test('setup creates the 13 tabs with headers', () => {
  assert.strictEqual(ctx.setup(), 'Setup complete');
  const tabs = Object.keys(ss.sheets);
  assert.strictEqual(tabs.length, 13);
  assert.deepStrictEqual(ss.sheets.Students.data[0], ['Code', 'Name', 'Level', 'Batch', 'Active', 'Created', 'Email', 'Phone', 'WhatsApp', 'Details updated']);
  assert.strictEqual(ss.sheets.Students.frozen, 1);
});
test('setup seeds 12 Level 6 sessions, all Closed, exams at S6 and S12', () => {
  const rows = ss.sheets.Sessions.data.slice(1).filter(r => r[0] === 6);
  assert.strictEqual(rows.length, 12);
  assert(rows.every(r => r[0] === 6 && r[5] === 'Closed'));
  assert.deepStrictEqual(rows.filter(r => r[4] === 'Exam').map(r => r[1]), [6, 12]);
});
test('setup seeds 12 Level 4 sessions, all Closed, exams at S6 and S12', () => {
  const rows = ss.sheets.Sessions.data.slice(1).filter(r => r[0] === 4);
  assert.strictEqual(rows.length, 12);
  assert(rows.every(r => r[5] === 'Closed'));
  assert.deepStrictEqual(rows.filter(r => r[4] === 'Exam').map(r => r[1]), [6, 12]);
  assert.strictEqual(ss.sheets.Sessions.data.length, 25);
});
test('setup adds a Level 4 test learner in L4 Batch 1', () => {
  const r = ss.sheets.Students.data.slice(1).find(r => r[0] === 'L4-TEST');
  assert(r && r[2] === 4 && r[3] === 'L4 Batch 1');
});
test('setup seeds Levels 4 and 5 as Coming soon, 6 as Live', () => {
  assert.deepStrictEqual(ss.sheets.Levels.data.slice(1).map(r => [r[0], r[2]]), [[4, 'Coming soon'], [5, 'Coming soon'], [6, 'Live']]);
});
test('setup makes a random teacher code', () => assert(/^MARIA-[A-Z0-9]{6}$/.test(settingsVal('TEACHER_CODE'))));
test('running setup again does not duplicate anything', () => {
  ctx.setup();
  assert.strictEqual(ss.sheets.Sessions.data.length, 25);
  assert.strictEqual(ss.sheets.Settings.data.length, 15);
  assert.strictEqual(ss.sheets.Students.data.length, 3);
});

const T = settingsVal('TEACHER_CODE');

console.log('Learner');
test('ping works through GET', () => { const r = get({}); assert(r.ok && r.version); });
test('wrong code is refused with a clear message', () => {
  const r = post({ action: 'login', code: 'NOPE' });
  assert(!r.ok && /not found/.test(r.error));
});
test('test learner can sign in (code is not case-sensitive)', () => {
  const r = post({ action: 'login', code: ' l6-test ' });
  assert(r.ok, r.error);
  assert.strictEqual(r.student.level, '6');
  assert.strictEqual(r.sessions.length, 12);
  assert.strictEqual(r.levels.find(l => l.level === '4').status, 'Coming soon');
});
test('closed sessions do not send their links to learners', () => {
  const r = post({ action: 'login', code: 'L6-TEST' });
  assert(r.sessions.every(s => s.canva === undefined));
});
test('quiz on a closed session is refused', () => {
  const r = post({ action: 'submitQuiz', code: 'L6-TEST', session: 1, score: 5, total: 10 });
  assert(!r.ok && /not open/.test(r.error));
});

console.log('Teacher');
test('wrong teacher code is refused', () => assert(!post({ action: 'tLogin', teacherCode: 'x' }).ok));
test('teacher signs in and sees 3 levels', () => {
  const r = post({ action: 'tLogin', teacherCode: T.toLowerCase() });
  assert(r.ok, r.error); assert.strictEqual(r.levels.length, 3);
});
test('teacher opens Session 1 with a Canva link', () => {
  const r = post({ action: 'tSetSession', teacherCode: T, level: 6, session: 1, status: 'Open', canva: 'https://www.canva.com/design/abc/view' });
  assert(r.ok, r.error);
  assert.strictEqual(r.sessions[0].status, 'Open');
  assert(r.sessions[0].openedOn);
});
test('a link that is not https is refused', () => {
  const r = post({ action: 'tSetSession', teacherCode: T, level: 6, session: 2, canva: 'javascript:alert(1)' });
  assert(!r.ok);
});
test('learner now sees Session 1 open with its link', () => {
  const r = post({ action: 'state', code: 'L6-TEST' });
  assert.strictEqual(r.sessions[0].status, 'Open');
  assert(r.sessions[0].canva.startsWith('https://www.canva.com'));
  assert.strictEqual(r.sessions[1].canva, undefined);
});
test('teacher posts an announcement; learner sees it', () => {
  assert(post({ action: 'tAnnounce', teacherCode: T, level: 6, text: 'Welcome to Level 6!' }).ok);
  const r = post({ action: 'state', code: 'L6-TEST' });
  assert.strictEqual(r.announcements[0].text, 'Welcome to Level 6!');
});
test('teacher hides the announcement; learner no longer sees it', () => {
  const id = post({ action: 'tOverview', teacherCode: T, level: 6 }).announcements[0].id;
  assert(post({ action: 'tShowAnnouncement', teacherCode: T, id, show: false }).ok);
  assert.strictEqual(post({ action: 'state', code: 'L6-TEST' }).announcements.length, 0);
});

let newCode;
test('teacher adds a learner; a code like L6-XXXXX is made', () => {
  const r = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Aisha Rahman', batch: 'Batch 1' });
  assert(r.ok, r.error); newCode = r.student.code;
  assert(/^L6-[A-Z2-9]{5}$/.test(newCode));
  assert(post({ action: 'login', code: newCode }).ok);
});

console.log('Submissions');
test('quiz scores are saved with attempt numbers', () => {
  assert.strictEqual(post({ action: 'submitQuiz', code: newCode, session: 1, score: 7, total: 10 }).attempt, 1);
  const r = post({ action: 'submitQuiz', code: newCode, session: 1, score: 9, total: 10 });
  assert.strictEqual(r.attempt, 2); assert.strictEqual(r.percent, 90);
  assert.strictEqual(post({ action: 'state', code: newCode }).results.quiz['1'].best, 90);
});
test('an impossible score is refused', () => assert(!post({ action: 'submitQuiz', code: newCode, session: 1, score: 11, total: 10 }).ok));
test('workbook is saved; sending again updates the same row', () => {
  const a = post({ action: 'submitWorkbook', code: newCode, session: 1, answers: { q1: 'Plan, Source, Make, Deliver, Return' } });
  const b = post({ action: 'submitWorkbook', code: newCode, session: 1, answers: { q1: 'Updated answer' } });
  assert(a.ok && b.ok); assert.strictEqual(a.id, b.id);
  assert.strictEqual(ss.sheets.Workbook.data.length, 2);
});
test('text starting with = is stored as text, not a formula', () => {
  post({ action: 'submitExit', code: newCode, session: 1, answers: { q1: '=HYPERLINK("x")' } });
  const cell = ss.sheets.Exit_Tickets.data[1][6];
  assert(cell.includes('=HYPERLINK') && cell.startsWith('{'));
  post({ action: 'tAddStudent', teacherCode: T, level: 6, name: '=1+1' });
  assert.strictEqual(ss.sheets.Students.data.at(-1)[1], "'=1+1");
});
test('teacher reads workbooks for Level 6 and marks one', () => {
  const rows = post({ action: 'tList', teacherCode: T, level: 6, tab: 'Workbook' }).rows;
  assert.strictEqual(rows.length, 1);
  assert(post({ action: 'tMark', teacherCode: T, tab: 'Workbook', id: rows[0].ID, mark: '8/10', comment: 'Good use of SCOR.' }).ok);
  const mine = post({ action: 'state', code: newCode }).results.workbook['1'];
  assert.strictEqual(mine.mark, '8/10'); assert.strictEqual(mine.comment, 'Good use of SCOR.');
});
test('lab step is saved and progress is recorded', () => {
  assert(post({ action: 'submitLab', code: newCode, step: 1, data: { company: 'Doha Fresh Imports' } }).ok);
  assert(post({ action: 'saveProgress', code: newCode, data: { sessionsDone: [1], cardsKnown: 12, quizzesTaken: 2, labSteps: 1 } }).ok);
  const p = ss.sheets.Progress.data[1];
  assert.strictEqual(p[3], 1); assert.strictEqual(p[5], 12);
  assert.deepStrictEqual(post({ action: 'state', code: newCode }).progress.sessionsDone, [1]);
});
test('overview counts things to mark', () => {
  const c = post({ action: 'tOverview', teacherCode: T, level: 6 }).counts;
  assert.strictEqual(c.workbooksToMark, 0); assert.strictEqual(c.exitToMark, 1); assert.strictEqual(c.labToMark, 1);
  assert.strictEqual(c.quizzes, 2); assert.strictEqual(c.activeThisWeek, 1);
});

console.log('Levels');
test('a Level 4 learner cannot sign in while Level 4 is Coming soon', () => {
  const code = post({ action: 'tAddStudent', teacherCode: T, level: 4, name: 'Future Learner' }).student.code;
  assert(/not open yet/.test(post({ action: 'login', code }).error));
  assert(post({ action: 'tSetLevel', teacherCode: T, level: 4, status: 'Live' }).ok);
  const r = post({ action: 'login', code });
  assert(r.ok, r.error); assert.strictEqual(r.student.level, '4');
  assert.strictEqual(r.sessions.length, 12); assert(r.sessions.every(x => x.status === 'Closed' && !x.canva));
});
test('Level 6 lists do not include Level 4 learners', () => {
  const rows = post({ action: 'tList', teacherCode: T, level: 6, tab: 'Students' }).rows;
  assert(rows.every(r => String(r.Level) === '6'));
});
test('a deactivated learner cannot sign in', () => {
  assert(post({ action: 'tSetStudent', teacherCode: T, code: newCode, active: false }).ok);
  assert(/not active/.test(post({ action: 'login', code: newCode }).error));
});
test('unknown actions and broken requests fail safely', () => {
  assert(!post({ action: 'deleteEverything' }).ok);
  assert(!JSON.parse(ctx.doPost({ postData: { contents: '{bad' } }).body).ok);
});


console.log('Learner details');
test('setup adds the new Email/Phone columns to an old Students tab without losing data', () => {
  const sh = ss.sheets.Students;
  const before = sh.data.length;
  sh.data[0] = ['Code', 'Name', 'Level', 'Batch', 'Active', 'Created']; // an old Sheet
  ctx.setup();
  assert.deepStrictEqual(sh.data[0].slice(6), ['Email', 'Phone', 'WhatsApp', 'Details updated']);
  assert.strictEqual(sh.data.length, before);
});
test('a new learner has empty details; saving them works and is returned on sign-in', () => {
  const code = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Noor Khan' }).student.code;
  assert.strictEqual(post({ action: 'login', code }).student.email, '');
  const r = post({ action: 'saveProfile', code, email: ' Noor.Khan@Example.com ', phone: '+974 5512 3456', whatsapp: '' });
  assert(r.ok, r.error);
  const st = post({ action: 'login', code }).student;
  assert.strictEqual(st.email, 'noor.khan@example.com'); assert.strictEqual(st.phone, '+97455123456');
});
test('bad email or phone is refused with a clear message', () => {
  const code = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Test Two' }).student.code;
  assert(/email/.test(post({ action: 'saveProfile', code, email: 'not-an-email', phone: '55123456' }).error));
  assert(/mobile/.test(post({ action: 'saveProfile', code, email: 'a@b.qa', phone: '12' }).error));
  assert(/mobile number/.test(post({ action: 'saveProfile', code, email: 'a@b.qa', phone: '' }).error));
});
test('teacher sees and can edit learner details', () => {
  const s = post({ action: 'tOverview', teacherCode: T, level: 6 }).students.find(x => x.name === 'Noor Khan');
  assert.strictEqual(s.phone, '+97455123456');
  assert(post({ action: 'tSetStudent', teacherCode: T, code: s.code, whatsapp: '+97466000000' }).ok);
  assert.strictEqual(post({ action: 'login', code: s.code }).student.whatsapp, '+97466000000');
});

console.log('Attendance and grades');
let g1, g2;
test('teacher records attendance; Late counts as attended, Excused is left out', () => {
  g1 = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Grade One' }).student.code;
  g2 = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Grade Two' }).student.code;
  assert(post({ action: 'tSetAttendance', teacherCode: T, level: 6, session: 1, records: [{ code: g1, status: 'Present' }, { code: g2, status: 'Absent' }] }).ok);
  assert(post({ action: 'tSetAttendance', teacherCode: T, level: 6, session: 2, records: [{ code: g1, status: 'Late' }, { code: g2, status: 'Excused' }] }).ok);
  // saving again updates, not duplicates
  assert(post({ action: 'tSetAttendance', teacherCode: T, level: 6, session: 1, records: [{ code: g2, status: 'Present' }, { code: g1, status: 'Bad' }] }).ok);
  const list = post({ action: 'tAttendance', teacherCode: T, level: 6, session: 1 }).students;
  assert.strictEqual(list.find(s => s.code === g2).status, 'Present');
  assert.strictEqual(post({ action: 'state', code: g1 }).results.attendance.pct, 100);
  assert.strictEqual(post({ action: 'state', code: g2 }).results.attendance.pct, 100);
  assert.strictEqual(ss.sheets.Attendance.data.length, 5);
});
test('grades: typed marks + workbook average + attendance give a weighted grade', () => {
  post({ action: 'tSetSession', teacherCode: T, level: 6, session: 2, status: 'Open' });
  post({ action: 'submitWorkbook', code: g1, session: 1, answers: { q1: 'x' } });
  post({ action: 'submitWorkbook', code: g1, session: 2, answers: { q1: 'y' } });
  const rows = post({ action: 'tList', teacherCode: T, level: 6, tab: 'Workbook' }).rows.filter(r => r.Code === g1);
  post({ action: 'tMark', teacherCode: T, tab: 'Workbook', id: rows[0].ID, mark: '8/10' });
  post({ action: 'tMark', teacherCode: T, tab: 'Workbook', id: rows[1].ID, mark: 'Good' }); // text mark is ignored
  assert(post({ action: 'tSetGrade', teacherCode: T, level: 6, code: g1, midterm: 70 }).ok);
  let g = post({ action: 'state', code: g1 }).results.grades;
  assert.strictEqual(g.workbooks, 80); assert.strictEqual(g.attendance, 100); assert.strictEqual(g.complete, false);
  // so far: (70*30 + 80*20 + 100*10) / 60 = 78.3
  assert.strictEqual(g.grade, 78.3);
  assert(post({ action: 'tSetGrade', teacherCode: T, level: 6, code: g1, final: '90' }).ok);
  g = post({ action: 'tGrades', teacherCode: T, level: 6 }).rows.find(r => r.code === g1);
  // (70*30 + 90*40 + 80*20 + 100*10) / 100 = 83
  assert.strictEqual(g.grade, 83); assert.strictEqual(g.complete, true);
  assert.strictEqual(ss.sheets.Grades.data.length, 2);
});
test('bad grades and weights that do not add up are refused', () => {
  assert(/0 to 100/.test(post({ action: 'tSetGrade', teacherCode: T, level: 6, code: g1, midterm: 120 }).error));
  assert(/add up to 100/.test(post({ action: 'tGradeSettings', teacherCode: T, weights: { midterm: 50, final: 50, workbooks: 10, attendance: 0, participation: 0 } }).error));
  const r = post({ action: 'tGradeSettings', teacherCode: T, weights: { midterm: 25, final: 35, workbooks: 20, attendance: 10, participation: 10 } });
  assert(r.ok, r.error); assert.strictEqual(r.weights.participation, 10);
});
test('teacher can hide grades from learners; attendance stays visible', () => {
  assert(post({ action: 'tGradeSettings', teacherCode: T, showGrades: false }).ok);
  const st = post({ action: 'state', code: g1 });
  assert.strictEqual(st.results.grades, null); assert.strictEqual(st.results.attendance.pct, 100);
  post({ action: 'tGradeSettings', teacherCode: T, showGrades: true });
  assert(post({ action: 'state', code: g1 }).results.grades);
});

test('workbook auto score is stored, shown to the learner and added to the teacher mark', () => {
  post({ action: 'tSetSession', teacherCode: T, level: 6, session: 3, status: 'Open' });
  assert(/not valid/.test(post({ action: 'submitWorkbook', code: g1, session: 3, answers: {}, score: 9, total: 5 }).error));
  assert(post({ action: 'submitWorkbook', code: g1, session: 3, answers: { W1: 'x' }, score: 18, total: 20 }).ok);
  const wb = post({ action: 'state', code: g1 }).results.workbook['3'];
  assert.strictEqual(wb.score, 18); assert.strictEqual(wb.total, 20);
  const row = post({ action: 'tList', teacherCode: T, level: 6, tab: 'Workbook' }).rows.find(r => r.Code === g1 && String(r.Session) === '3');
  assert.strictEqual(row.Score, 18);
  // auto 18/20 + written 8/10 = 26/30
  assert.strictEqual(Math.round(ctx.workbookPct_({ Score: 18, Total: 20, Mark: '8/10' }) * 10) / 10, 86.7);
  assert.strictEqual(ctx.workbookPct_({ Score: 18, Total: 20, Mark: '' }), 90);
  assert.strictEqual(ctx.workbookPct_({ Score: 18, Total: 20, Mark: '70%' }), 80);
  assert.strictEqual(ctx.workbookPct_({ Score: '', Total: '', Mark: '6/10' }), 60);
});
test('exams: hidden until open, link checked, first attempt goes to Grades', () => {
  assert(/not open/.test(post({ action: 'submitExam', code: g1, exam: 'midterm', score: 40, total: 50 }).error));
  assert.deepStrictEqual(post({ action: 'state', code: g1 }).exams, []);
  assert(/https/.test(post({ action: 'tExams', teacherCode: T, set: { midterm: { url: 'javascript:alert(1)' } } }).error));
  const r = post({ action: 'tExams', teacherCode: T, set: { midterm: { url: 'https://example.org/midterm.html', open: true } } });
  assert(r.ok, r.error); assert.strictEqual(r.exams[0].open, true);
  const ex = post({ action: 'state', code: g1 }).exams;
  assert.strictEqual(ex.length, 1); assert.strictEqual(ex[0].session, 6);
  assert(/not valid/.test(post({ action: 'submitExam', code: g1, exam: 'midterm', score: 60, total: 50 }).error));
  let s1 = post({ action: 'submitExam', code: g1, exam: 'midterm', score: 41, total: 50 });
  assert(s1.ok && s1.counted && s1.percent === 82, JSON.stringify(s1));
  let s2 = post({ action: 'submitExam', code: g1, exam: 'midterm', score: 50, total: 50 });
  assert(s2.ok && !s2.counted && s2.attempt === 2);
  const g = post({ action: 'tGrades', teacherCode: T, level: 6 }).rows.find(x => x.code === g1);
  assert.strictEqual(g.midterm, 82);
  assert.strictEqual(post({ action: 'tExams', teacherCode: T, level: 6 }).log.length, 2);
  assert(/Unknown exam/.test(post({ action: 'submitExam', code: g1, exam: 'quiz', score: 1, total: 2 }).error));
});

test('practice quizzes: best score per session, averaged, counts only with a weight', () => {
  const q = 'L6-QZ' + Date.now().toString().slice(-4);
  const code = post({ action: 'tAddStudent', teacherCode: T, level: 6, name: 'Quiz Learner', batch: 'B' }).student.code;
  post({ action: 'tSetSession', teacherCode: T, level: 6, session: 4, status: 'Open' });
  post({ action: 'submitQuiz', code, session: 4, score: 6, total: 10 });
  post({ action: 'submitQuiz', code, session: 4, score: 9, total: 10 });
  post({ action: 'submitQuiz', code, session: 3, score: 7, total: 10 });
  let g = post({ action: 'tGrades', teacherCode: T, level: 6 }).rows.find(r => r.code === code);
  assert.strictEqual(g.quizzes, 80); // best 90 (S4) and 70 (S3) → 80
  assert.strictEqual(g.grade, null); // quizzes weight is 0 by default, nothing else marked
  const r = post({ action: 'tGradeSettings', teacherCode: T, weights: { midterm: 30, final: 30, workbooks: 20, quizzes: 10, attendance: 10, participation: 0 } });
  assert(r.ok, r.error); assert.strictEqual(r.weights.quizzes, 10);
  g = post({ action: 'tGrades', teacherCode: T, level: 6 }).rows.find(r => r.code === code);
  assert.strictEqual(g.grade, 80);
  // an older portal that does not send quizzes keeps the quiz weight
  const old = post({ action: 'tGradeSettings', teacherCode: T, weights: { midterm: 30, final: 30, workbooks: 20, attendance: 10, participation: 0 } });
  assert(old.ok, old.error); assert.strictEqual(old.weights.quizzes, 10);
});

console.log(`\n${passed} tests passed` + (process.exitCode ? ' — SOME FAILED' : ''));
