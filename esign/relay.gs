/**
 * @OnlyCurrentDoc
 *
 * SN Docs 전자서명 중계 (구글 앱스 스크립트, 구글 시트에 붙여 쓴다)
 *
 * 하는 일
 *  - 서명자에게 서명 요청 메일과 이메일 인증번호를 보낸다
 *  - 인증번호가 맞으면 계약서 PDF 를 여는 열쇠의 반쪽(중계 반쪽)을 내준다. 나머지 반쪽은 서명 링크 안에만 있다
 *  - 서명(그림, 글)을 받아 이 시트에 적고, 모두 서명하면 보낸 쪽에 알린다
 *  - SN Docs 가 만든 완료본 PDF 를 모든 서명자에게 메일로 보낸다
 *  - 모든 일을 「기록」 시트에 시각(구글 서버 기준)과 함께 남긴다
 *
 * 올리는 법은 같은 폴더의 README.md. 비밀값(관리 열쇠)은 스크립트 속성에만 둔다(이 파일에는 없다).
 * 휴대폰 본인확인은 자리만 있다(phoneReady=false). 업체(포트원 등)를 붙일 때 phone* 함수를 채운다.
 */

var V = 1;
var SH_ENV = '봉투', SH_SIG = '서명', SH_LOG = '기록';
var CODE_MIN = 10;          // 인증번호 유효 시간(분)
var CODE_TRIES = 5;         // 인증번호 한 개당 틀려도 되는 횟수
var CODE_GAP_SEC = 60;      // 인증번호 다시 보내기 간격(초)
var CODE_PER_DAY = 5;       // 서명자 한 명이 하루에 받을 수 있는 인증번호 수
var TOK_HOURS = 3;          // 인증 뒤 서명할 수 있는 시간
var CELL_MAX = 48000;       // 시트 한 칸 한도(50,000자) 안쪽

// ───────────── 들어오는 문 ─────────────
function doGet(e) { return out_({ ok: true, name: 'sndocs-esign', v: V }); }

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, err: 'bad_json' }); }
  var fn = API[req && req.a];
  if (!fn) return out_({ ok: false, err: 'bad_action' });
  if (ADMIN[req.a] && !isAdmin_(req.adm)) return out_({ ok: false, err: 'not_admin' });
  var lock = LockService.getScriptLock();
  try { lock.waitLock(25000); } catch (x) { return out_({ ok: false, err: 'busy' }); }
  try { return out_(fn(req)); }
  catch (x) { return out_({ ok: false, err: String((x && x.message) || x) }); }
  finally { try { lock.releaseLock(); } catch (x) {} }
}

var ADMIN = { ping: 1, create: 1, invite: 1, status: 1, cancel: 1, complete: 1 };
var API = {
  // ── SN Docs(편집자)가 부르는 것: 관리 열쇠 필요 ──
  ping: function (q) { return { ok: true, v: V, quota: MailApp.getRemainingDailyQuota(), phoneReady: phoneReady_() }; },

  create: function (q) {
    var e = q.env || {};
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(e.id || '')) throw new Error('bad_id');
    var old = findEnv_(e.id);
    if (old) { if (old.data.docHash === e.docHash) return { ok: true, again: true }; throw new Error('exists'); }
    if (!e.title || !e.docHash || !e.pdf || !e.half) throw new Error('missing');
    var signers = (e.signers || []).map(function (s) {
      if (!/^[A-Za-z0-9_-]{2,20}$/.test(s.id || '')) throw new Error('bad_signer');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.email || '')) throw new Error('bad_email: ' + (s.name || ''));
      var auth = ['email']; if (s.phone && (s.auth || []).indexOf('phone') >= 0) { if (!phoneReady_()) throw new Error('phone_not_ready'); auth.push('phone'); }
      return { id: s.id, name: String(s.name || '').slice(0, 40), email: String(s.email).trim(), phone: String(s.phone || ''), auth: auth, st: 'sent', at: { sent: now_() }, code: null, tok: null };
    });
    if (!signers.length) throw new Error('no_signer');
    var fields = (e.fields || []).map(function (f) {
      return { id: String(f.id), sid: String(f.sid), p: +f.p, r: (f.r || []).map(Number), t: f.t === 'text' || f.t === 'date' ? f.t : 'sign', label: String(f.label || '').slice(0, 40), req: f.req !== false };
    });
    var d = {
      id: e.id, title: String(e.title).slice(0, 120), from: String(e.from || 'SN아카데미').slice(0, 40), by: String(e.by || '').slice(0, 40),
      msg: String(e.msg || '').slice(0, 1000), created: now_(), expires: e.expires || new Date(Date.now() + 14 * 864e5).toISOString(),
      st: 'sent', half: String(e.half), docHash: String(e.docHash), pdf: String(e.pdf), pages: +e.pages || 0,
      notify: (e.notify || []).filter(function (x) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x); }).slice(0, 5),
      signers: signers, fields: fields
    };
    saveEnv_(d, true);
    log_(d.id, '', '요청 만듦', d.title + ' · 서명자 ' + signers.map(function (s) { return s.name + ' <' + s.email + '>'; }).join(', ') + ' · 문서 지문 ' + d.docHash);
    var sent = 0;
    if (q.links) signers.forEach(function (s) { if (q.links[s.id]) { inviteMail_(d, s, q.links[s.id]); sent++; } });
    return { ok: true, invited: sent };
  },

  invite: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    if (d.st !== 'sent') throw new Error('closed');
    inviteMail_(d, s, String(q.link || ''));
    s.at.sent = now_(); saveEnv_(d);
    return { ok: true };
  },

  status: function (q) {
    var E = needEnv_(q.id), d = E.data;
    return { ok: true, env: pub_(d), sigs: readSigs_(d.id), log: readLog_(d.id) };
  },

  cancel: function (q) {
    var E = needEnv_(q.id), d = E.data;
    if (d.st === 'done') throw new Error('already_done');
    d.st = 'canceled'; d.canceled = now_(); saveEnv_(d);
    log_(d.id, '', '요청 취소', String(q.reason || ''));
    return { ok: true };
  },

  complete: function (q) {
    var E = needEnv_(q.id), d = E.data;
    if (d.st === 'canceled') throw new Error('canceled');
    if (d.signers.some(function (s) { return s.st !== 'signed'; })) throw new Error('not_all_signed');
    var bytes = Utilities.base64Decode(String(q.pdf || ''));
    var hash = hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes));
    if (q.hash && q.hash !== hash) throw new Error('hash_mismatch');
    var name = String(q.name || (d.title + ' (완료본).pdf')).replace(/[\\/:*?"<>|]/g, ' ');
    var to = d.signers.map(function (s) { return s.email; }).concat(d.notify || []);
    var seen = {}; to = to.filter(function (x) { x = x.toLowerCase(); if (seen[x]) return false; seen[x] = 1; return true; });
    var html = '<p>「' + esc_(d.title) + '」에 모든 분이 서명해 계약이 끝났습니다. 완료본 PDF 를 붙여 보냅니다.</p>'
      + '<table style="border-collapse:collapse;font-size:13px">' + d.signers.map(function (s) {
        return '<tr><td style="padding:2px 10px 2px 0">' + esc_(s.name) + '</td><td style="padding:2px 10px 2px 0;color:#555">' + esc_(s.email) + '</td><td>서명 ' + kst_(s.at.signed) + '</td></tr>';
      }).join('') + '</table>'
      + '<p style="color:#555;font-size:12px">완료본 지문(SHA-256): ' + hash + '<br>원본 지문(SHA-256): ' + esc_(d.docHash) + '<br>문서 번호: ' + esc_(d.id) + '</p>'
      + foot_(d);
    to.forEach(function (addr) {
      MailApp.sendEmail({ to: addr, subject: '[계약 완료] ' + d.title, htmlBody: html, name: d.from, attachments: [Utilities.newBlob(bytes, 'application/pdf', name)] });
    });
    d.st = 'done'; d.done = now_(); d.finalHash = hash; saveEnv_(d);
    log_(d.id, '', '완료본 보냄', name + ' · 받는 사람 ' + to.join(', ') + ' · 완료본 지문 ' + hash);
    return { ok: true, to: to.length, hash: hash, at: d.done };
  },

  // ── 서명자가 부르는 것: 링크 속 문서 번호(id)와 서명자 번호(sid)만 있으면 된다 ──
  open: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    var st = envState_(d);
    if (!s.at.opened) { s.at.opened = now_(); if (s.st === 'sent') s.st = 'opened'; saveEnv_(d); log_(d.id, s.id, '열람', s.name + ' · ' + ua_(q.ua)); }
    return { ok: true, st: st, title: d.title, from: d.from, by: d.by, msg: d.msg, expires: d.expires, name: s.name, email: mask_(s.email), me: s.st, auth: s.auth, phoneReady: phoneReady_() };
  },

  code: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    if (envState_(d) !== 'sent') throw new Error('closed');
    if (s.st === 'signed' || s.st === 'declined') throw new Error('already_' + s.st);
    var t = Date.now(), c = s.code || {}, sent = (c.sent || []).filter(function (x) { return t - Date.parse(x) < 864e5; });
    if (sent.length && t - Date.parse(sent[sent.length - 1]) < CODE_GAP_SEC * 1000) return { ok: false, err: 'wait', wait: Math.ceil((CODE_GAP_SEC * 1000 - (t - Date.parse(sent[sent.length - 1]))) / 1000) };
    if (sent.length >= CODE_PER_DAY) throw new Error('too_many_codes');
    var code = ('000000' + (parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000)).slice(-6);
    var salt = Utilities.getUuid();
    sent.push(now_());
    s.code = { h: sha_(code + ':' + salt), salt: salt, exp: new Date(t + CODE_MIN * 60000).toISOString(), tries: 0, sent: sent };
    saveEnv_(d);
    MailApp.sendEmail({
      to: s.email, subject: '[인증번호 ' + code + '] ' + d.title, name: d.from,
      htmlBody: '<p>' + esc_(s.name) + '님, 「' + esc_(d.title) + '」 서명 화면에 아래 인증번호를 넣어 주세요.</p>'
        + '<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">' + code + '</p>'
        + '<p style="color:#555">' + CODE_MIN + '분 동안 쓸 수 있습니다. 직접 요청하지 않았다면 이 메일은 지우셔도 됩니다.</p>' + foot_(d)
    });
    log_(d.id, s.id, '인증번호 보냄', s.email);
    return { ok: true, email: mask_(s.email), min: CODE_MIN };
  },

  verify: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    if (envState_(d) !== 'sent') throw new Error('closed');
    if (s.st === 'signed' || s.st === 'declined') throw new Error('already_' + s.st);
    var c = s.code;
    if (!c || !c.h) throw new Error('no_code');
    if (Date.now() > Date.parse(c.exp)) throw new Error('code_expired');
    if (c.tries >= CODE_TRIES) throw new Error('too_many_tries');
    if (sha_(String(q.code || '').replace(/\D/g, '') + ':' + c.salt) !== c.h) {
      c.tries++; saveEnv_(d); log_(d.id, s.id, '인증번호 틀림', c.tries + '번째');
      return { ok: false, err: 'wrong_code', left: CODE_TRIES - c.tries };
    }
    var tok = Utilities.getUuid() + Utilities.getUuid();
    s.code = { sent: c.sent };   // 쓴 번호는 버린다
    s.tok = { h: sha_(tok), exp: new Date(Date.now() + TOK_HOURS * 3600000).toISOString() };
    if (!s.at.verified) s.at.verified = now_();
    if (s.st === 'sent' || s.st === 'opened') s.st = 'verified';
    saveEnv_(d);
    log_(d.id, s.id, '이메일 인증', s.email + ' · ' + ua_(q.ua));
    return {
      ok: true, tok: tok, half: d.half, pdf: d.pdf, pages: d.pages, docHash: d.docHash,
      fields: d.fields, signers: d.signers.map(function (x) { return { id: x.id, name: x.name, st: x.st }; }), sid: s.id
    };
  },

  sign: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    if (envState_(d) !== 'sent') throw new Error('closed');
    tokOk_(s, q.tok);
    if (s.st === 'signed' || s.st === 'declined') throw new Error('already_' + s.st);
    if (q.agree !== true) throw new Error('no_agree');
    if (q.hash !== d.docHash) throw new Error('hash_mismatch');
    var vals = q.values || {}, mine = d.fields.filter(function (f) { return f.sid === s.id; }), rows = [], at = now_();
    mine.forEach(function (f) {
      var v = vals[f.id];
      if (f.t === 'date') v = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy. M. d.');
      if (v == null || v === '') { if (f.req) throw new Error('missing_field: ' + (f.label || f.id)); return; }
      v = String(v);
      if (f.t === 'sign' && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+\/=]+$/.test(v)) throw new Error('bad_sign');
      if (f.t !== 'sign') v = v.slice(0, 200);
      if (v.length > CELL_MAX) throw new Error('sign_too_big');
      rows.push([d.id, s.id, s.name, f.id, v, at]);
    });
    if (rows.length) sheet_(SH_SIG).getRange(sheet_(SH_SIG).getLastRow() + 1, 1, rows.length, 6).setValues(rows);
    s.st = 'signed'; s.at.signed = at; s.ua = ua_(q.ua); s.tok = null;
    var all = d.signers.every(function (x) { return x.st === 'signed'; });
    if (all) d.allSigned = at;
    saveEnv_(d);
    log_(d.id, s.id, '서명', s.name + ' · 칸 ' + rows.length + '개 · 문서 지문 확인 ' + q.hash.slice(0, 16) + '… · ' + s.ua);
    if (all) notify_(d, '[모두 서명] ' + d.title, '<p>「' + esc_(d.title) + '」에 모든 분이 서명했습니다. SN Docs 에서 이 문서의 「전자계약」을 열어 「완료본 만들기」를 눌러 주세요.</p>');
    return { ok: true, all: all };
  },

  decline: function (q) {
    var E = needEnv_(q.id), d = E.data, s = signer_(d, q.sid);
    if (envState_(d) !== 'sent') throw new Error('closed');
    tokOk_(s, q.tok);
    if (s.st === 'signed') throw new Error('already_signed');
    s.st = 'declined'; s.at.declined = now_(); s.reason = String(q.reason || '').slice(0, 500); s.tok = null;
    saveEnv_(d);
    log_(d.id, s.id, '서명 거절', s.name + ' · ' + s.reason);
    notify_(d, '[서명 거절] ' + d.title, '<p>' + esc_(s.name) + '님이 「' + esc_(d.title) + '」 서명을 거절했습니다.</p><p>까닭: ' + esc_(s.reason || '(적지 않음)') + '</p>');
    return { ok: true };
  },

  // ── 휴대폰 본인확인: 자리만(업체를 붙이면 채운다) ──
  phone: function (q) { return { ok: false, err: 'phone_not_ready' }; }
};

// ───────────── 시트 ─────────────
function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function sheet_(name) {
  var sh = ss_().getSheetByName(name);
  if (sh) return sh;
  sh = ss_().insertSheet(name);
  var head = name === SH_ENV ? ['문서 번호', '제목', '상태', '만든 시각', '서명자', '자료(JSON, 손대지 마세요)']
    : name === SH_SIG ? ['문서 번호', '서명자 번호', '이름', '칸', '값', '시각(UTC)']
    : ['시각(한국)', '문서 번호', '서명자 번호', '일', '자세히'];
  sh.getRange(1, 1, 1, head.length).setValues([head]); sh.setFrozenRows(1);
  return sh;
}
function findEnv_(id) {
  var sh = sheet_(SH_ENV), n = sh.getLastRow() - 1;
  if (n < 1) return null;
  var ids = sh.getRange(2, 1, n, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return { row: i + 2, data: JSON.parse(sh.getRange(i + 2, 6, 1, 1).getValues()[0][0]) };
  return null;
}
function needEnv_(id) { var E = findEnv_(String(id || '')); if (!E) throw new Error('no_env'); return E; }
function saveEnv_(d, isNew) {
  var sh = sheet_(SH_ENV);
  var j = JSON.stringify(d); if (j.length > CELL_MAX) throw new Error('env_too_big');
  var who = d.signers.map(function (s) { return s.name + ' ' + ({ sent: '대기', opened: '열람', verified: '인증', signed: '서명', declined: '거절' }[s.st] || s.st); }).join(', ');
  var row = [d.id, d.title, ({ sent: '진행', done: '완료', canceled: '취소' }[d.st] || d.st) + (d.allSigned && d.st === 'sent' ? '(모두 서명)' : ''), kst_(d.created), who, j];
  var E = isNew ? null : findEnv_(d.id);
  if (E) sh.getRange(E.row, 1, 1, 6).setValues([row]); else sh.appendRow(row);
}
function readSigs_(id) {
  var sh = sheet_(SH_SIG), n = sh.getLastRow() - 1; if (n < 1) return [];
  return sh.getRange(2, 1, n, 6).getValues().filter(function (r) { return String(r[0]) === id; }).map(function (r) { return { sid: String(r[1]), fid: String(r[3]), v: String(r[4]), at: String(r[5]) }; });
}
function readLog_(id) {
  var sh = sheet_(SH_LOG), n = sh.getLastRow() - 1; if (n < 1) return [];
  return sh.getRange(2, 1, n, 5).getValues().filter(function (r) { return String(r[1]) === id; }).map(function (r) { return { at: String(r[0]), sid: String(r[2]), ev: String(r[3]), d: String(r[4]) }; });
}
function log_(id, sid, ev, detail) { sheet_(SH_LOG).appendRow([kst_(now_()), id, sid || '', ev, String(detail || '').slice(0, 2000)]); }

// ───────────── 메일 ─────────────
function inviteMail_(d, s, link) {
  if (!/^https:\/\/[^\s"<>]+$/.test(link) && !/^http:\/\/127\.0\.0\.1[^\s"<>]*$/.test(link)) throw new Error('bad_link');
  MailApp.sendEmail({
    to: s.email, subject: '[서명 요청] ' + d.title, name: d.from,
    htmlBody: '<p>' + esc_(s.name) + '님, ' + esc_(d.from) + (d.by ? '(' + esc_(d.by) + ')' : '') + '에서 「' + esc_(d.title) + '」 서명을 요청했습니다.</p>'
      + (d.msg ? '<p style="white-space:pre-wrap;border-left:3px solid #ccc;padding-left:10px;color:#333">' + esc_(d.msg) + '</p>' : '')
      + '<p style="margin:20px 0"><a href="' + esc_(link) + '" style="background:#2D5BB9;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:700">계약서 보고 서명하기</a></p>'
      + '<p style="color:#555">단추를 누르면 이 메일 주소로 인증번호를 보내 본인 확인을 한 뒤 서명합니다. 서명 기한: ' + kst_(d.expires).slice(0, 10) + '</p>'
      + '<p style="color:#888;font-size:12px">단추가 안 눌리면 이 주소를 붙여 넣으세요: ' + esc_(link) + '</p>' + foot_(d)
  });
  log_(d.id, s.id, '요청 메일', s.email);
}
function notify_(d, subject, html) { (d.notify || []).forEach(function (a) { MailApp.sendEmail({ to: a, subject: subject, htmlBody: html + foot_(d), name: 'SN Docs 전자서명' }); }); }
function foot_(d) { return '<hr style="border:0;border-top:1px solid #ddd;margin:24px 0 8px"><p style="color:#999;font-size:11px">SN Docs 전자서명 · 문서 번호 ' + esc_(d.id) + '</p>'; }

// ───────────── 도우미 ─────────────
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function isAdmin_(k) { var a = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY'); return !!a && typeof k === 'string' && k.length === a.length && sha_(k) === sha_(a); }
function phoneReady_() { return PropertiesService.getScriptProperties().getProperty('PHONE_PROVIDER') === 'ready'; }
function signer_(d, sid) { for (var i = 0; i < d.signers.length; i++) if (d.signers[i].id === sid) return d.signers[i]; throw new Error('no_signer'); }
function envState_(d) { if (d.st !== 'sent') return d.st; if (Date.now() > Date.parse(d.expires)) return 'expired'; return 'sent'; }
function tokOk_(s, tok) { if (!s.tok || !tok || sha_(String(tok)) !== s.tok.h) throw new Error('need_verify'); if (Date.now() > Date.parse(s.tok.exp)) throw new Error('verify_expired'); }
function pub_(d) {
  var o = JSON.parse(JSON.stringify(d)); delete o.half;
  o.signers.forEach(function (s) { delete s.code; delete s.tok; });
  return o;
}
function now_() { return new Date().toISOString(); }
function kst_(iso) { if (!iso) return ''; return Utilities.formatDate(new Date(iso), 'Asia/Seoul', 'yyyy.MM.dd HH:mm:ss'); }
function sha_(str) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8)); }
function hex_(bytes) { return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join(''); }
function mask_(e) { var p = String(e).split('@'); var n = p[0]; return (n.length <= 2 ? n[0] + '*' : n.slice(0, 2) + new Array(Math.min(n.length - 2, 6) + 1).join('*')) + '@' + p[1]; }
function ua_(u) { return String(u || '').slice(0, 160); }
function esc_(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

// ───────────── 처음 한 번 손으로 돌리는 것 ─────────────
// 편집기에서 setup 을 골라 ▶ 실행 → 권한 허락 → 실행 기록에 나온 「관리 열쇠」를 SN Docs 「전자서명 서버 연결」에 붙여 넣는다
function setup() {
  sheet_(SH_ENV); sheet_(SH_SIG); sheet_(SH_LOG);
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('ADMIN_KEY')) p.setProperty('ADMIN_KEY', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  Logger.log('관리 열쇠: ' + p.getProperty('ADMIN_KEY'));
  Logger.log('남은 메일 한도(오늘): ' + MailApp.getRemainingDailyQuota());
}
// 열쇠가 새었다고 볼 때: 새 열쇠로 바꾸고 SN Docs 에 다시 붙여 넣는다
function newAdminKey() { PropertiesService.getScriptProperties().deleteProperty('ADMIN_KEY'); setup(); }
