/**
 * 内部绩效考核流转系统 · 服务端
 * 零第三方依赖，Node.js >= 16 直接运行
 * 数据存储：data/db.json（原子写入 + 自动备份）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backup');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

/* ============================ 存储层 ============================ */

function ensureDirs() {
  [DATA_DIR, BACKUP_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
}

function uid(p) {
  return (p || 'id') + '_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}
function nowISO() { return new Date().toISOString(); }

function scryptHash(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}
function makePwd(password) {
  const salt = crypto.randomBytes(12).toString('hex');
  return { salt: salt, hash: scryptHash(password, salt) };
}
function verifyPwd(password, salt, hash) {
  try {
    const h = scryptHash(password, salt);
    return h.length === hash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
  } catch (e) { return false; }
}

function seedDB() {
  const admin = makePwd('admin123');
  const t = (n, w, d) => ({ id: uid('tpl'), name: n, weight: w, desc: d, order: 0 });
  const year = new Date().getFullYear();
  const q = Math.floor(new Date().getMonth() / 3) + 1;
  return {
    meta: { version: 1, createdAt: nowISO(), company: '', backupDir: '', retentionDays: 30 },
    users: [{
      id: uid('u'), name: '系统管理员', username: 'admin',
      salt: admin.salt, hash: admin.hash,
      dept: '人力资源部', title: '人事经理', managerId: null,
      role: 'hr', active: true, createdAt: nowISO()
    }],
    sessions: [],
    cycles: [{
      id: uid('cy'), name: year + '年第' + q + '季度',
      selfEnd: '', reviewEnd: '', open: true, active: true, createdAt: nowISO()
    }],
    templates: [
      Object.assign(t('业绩目标达成率', 40, '量化结果，占比最高'), { order: 1 }),
      Object.assign(t('工作质量与交付', 30, '交付质量、及时性、差错率'), { order: 2 }),
      Object.assign(t('协作与沟通', 20, '跨部门配合、信息同步'), { order: 3 }),
      Object.assign(t('学习与成长', 10, '能力提升、经验沉淀'), { order: 4 })
    ],
    records: [],
    logs: []
  };
}

let DB = null;
let writing = false;

function loadDB() {
  ensureDirs();
  if (fs.existsSync(DB_FILE)) {
    try {
      DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      DB.sessions = (DB.sessions || []).filter(s => s.exp > Date.now());
      if (!DB.meta) DB.meta = { version: 1, createdAt: nowISO(), company: '', backupDir: '' };
      if (DB.meta.retentionDays === undefined) DB.meta.retentionDays = 30;
      if (DB.meta.backupDir === undefined) DB.meta.backupDir = '';
      return;
    } catch (e) {
      console.error('[警告] 数据文件损坏，已备份为 db.broken-<时间>.json 并重新初始化');
      try { fs.copyFileSync(DB_FILE, path.join(BACKUP_DIR, 'db.broken-' + Date.now() + '.json')); } catch (e2) {}
    }
  }
  DB = seedDB();
  saveDB(true);
}

/** 原子写入：先写临时文件再改名，避免断电写坏 */
function saveDB(silent) {
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
    if (!silent) dailyBackup();
  } catch (e) {
    console.error('[错误] 数据写入失败：', e.message);
  }
}

/** 每日首次写入时保留一份备份，最多保留 30 份；如配置了外部目录则同步复制一份 */
function dailyBackup() {
  const today = new Date().toISOString().slice(0, 10);
  const f = path.join(BACKUP_DIR, 'db-' + today + '.json');
  if (fs.existsSync(f)) return;
  try { fs.copyFileSync(DB_FILE, f); } catch (e) {}
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter(x => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort();
    while (files.length > 30) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
  } catch (e) {}
  // 外部备份目录（例如网盘同步文件夹）
  const ext = DB.meta && DB.meta.backupDir;
  if (ext) copyToExternal(ext, f);
}

/** 把备份文件复制到外部目录，保留最近 30 份；返回是否成功 */
function copyToExternal(dir, srcFile) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const name = path.basename(srcFile);
    fs.copyFileSync(srcFile, path.join(dir, name));
    const files = fs.readdirSync(dir).filter(x => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort();
    while (files.length > 30) fs.unlinkSync(path.join(dir, files.shift()));
    return true;
  } catch (e) {
    console.error('[警告] 外部备份失败：' + e.message);
    return false;
  }
}

/* ============================ 工具 ============================ */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function sendText(res, code, text, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
function fail(res, code, msg, extra) {
  return sendJSON(res, code, Object.assign({ ok: false, error: msg }, extra || {}));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > (limit || 2 * 1024 * 1024)) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('请求格式错误')); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function clientIP(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    (req.socket.remoteAddress || '').replace('::ffff:', '');
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.name, username: u.username, dept: u.dept, title: u.title,
    managerId: u.managerId, role: u.role, active: u.active !== false
  };
}

/* ============================ 会话与鉴权 ============================ */

const SESSION_TTL = 7 * 24 * 3600 * 1000;

function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  /* 允许同一账号多设备同时在线，仅清理过期会话 */
  DB.sessions = DB.sessions.filter(s => s.exp > Date.now());
  DB.sessions.push({ token: token, userId: userId, exp: Date.now() + SESSION_TTL, createdAt: nowISO() });
  return token;
}

/** 清理除当前 token 外的所有会话（改密时使用） */
function dropOtherSessions(userId, keepToken) {
  DB.sessions = DB.sessions.filter(s => s.userId !== userId || s.token === keepToken);
}

function currentUser(req) {
  const token = parseCookies(req)['pf_sid'];
  if (!token) return null;
  const s = DB.sessions.filter(x => x.token === token && x.exp > Date.now())[0];
  if (!s) return null;
  const u = DB.users.filter(x => x.id === s.userId)[0];
  if (!u || u.active === false) return null;
  return u;
}

function cookieHeader(token, maxAgeSec) {
  return 'pf_sid=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec;
}

/* 登录失败限流 */
const loginFails = new Map();
function loginBlocked(key) {
  const r = loginFails.get(key);
  if (!r) return false;
  if (Date.now() > r.until) { loginFails.delete(key); return false; }
  return r.count >= 8;
}
function markFail(key) {
  const r = loginFails.get(key) || { count: 0, until: 0 };
  r.count += 1;
  r.until = Date.now() + 5 * 60 * 1000;
  loginFails.set(key, r);
}

/* ============================ 审计日志 ============================ */

function audit(actor, action, target, req) {
  DB.logs.unshift({
    id: uid('log'), t: nowISO(),
    actorId: actor ? actor.id : null,
    actorName: actor ? actor.name : '系统',
    action: action,
    target: target || '',
    ip: req ? clientIP(req) : ''
  });
  if (DB.logs.length > 2000) DB.logs.length = 2000;
}

/* ============================ 业务计算 ============================ */

function activeCycle() {
  return DB.cycles.filter(c => c.active)[0] || DB.cycles[0] || null;
}

function weighted(items, key) {
  let total = 0, w = 0;
  (items || []).forEach(it => {
    const v = it[key];
    const wt = Number(it.weight) || 0;
    if (v !== null && v !== undefined && v !== '' && !isNaN(Number(v))) { total += Number(v) * wt; w += wt; }
  });
  return w ? Math.round((total / w) * 10) / 10 : null;
}

function decorate(rec) {
  return {
    id: rec.id, empId: rec.empId, empName: rec.empName, empDept: rec.empDept,
    cycleId: rec.cycleId, cycleName: rec.cycleName,
    items: rec.items, selfSummary: rec.selfSummary, mgrComment: rec.mgrComment,
    status: rec.status, submitAt: rec.submitAt, reviewAt: rec.reviewAt,
    reviewerId: rec.reviewerId, reviewerName: rec.reviewerName,
    selfScore: weighted(rec.items, 'selfScore'),
    mgrScore: weighted(rec.items, 'mgrScore'),
    appeal: rec.appeal || null,
    history: rec.history || []
  };
}

function subordinatesOf(userId) {
  return DB.users.filter(u => u.managerId === userId && u.active !== false);
}

const STATUS_TEXT = { draft: '未提交', pending: '待评审', finished: '已完成', appeal: '申诉中' };

/* ============================ 数据保留策略 ============================ */

/** 记录的时间基准：优先评审时间，其次提交时间，最后创建时间 */
function recordTime(r) {
  const t = r.reviewAt || r.submitAt || r.createdAt || r.history && r.history[0] && r.history[0].t;
  const d = t ? new Date(t).getTime() : 0;
  return isNaN(d) ? 0 : d;
}

/** 找出已超过保留期的记录（当前启用周期的记录一律不清理，避免考核中途丢数据） */
function expiredRecords() {
  const days = Number(DB.meta.retentionDays || 0);
  if (!days || days <= 0) return [];
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const act = activeCycle();
  return DB.records.filter(r => {
    if (act && r.cycleId === act.id) return false;
    const t = recordTime(r);
    return t > 0 && t < cutoff;
  });
}

/** 执行清理，返回清理条数 */
function purgeExpired(actor, req) {
  const list = expiredRecords();
  if (!list.length) return 0;
  const ids = list.map(r => r.id);
  DB.records = DB.records.filter(r => ids.indexOf(r.id) < 0);
  // 同步清理过期的操作日志
  const days = Number(DB.meta.retentionDays || 0);
  if (days > 0) {
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    DB.logs = DB.logs.filter(l => {
      const t = new Date(l.t).getTime();
      return isNaN(t) ? true : t >= cutoff;
    });
  }
  audit(actor || { id: null, name: '系统' }, '自动清理逾期数据',
    list.length + ' 条（保留 ' + days + ' 天）', req);
  saveDB(true);
  return list.length;
}

/** 定时巡检：启动后每 6 小时检查一次 */
function startRetentionTimer() {
  setTimeout(() => { try { purgeExpired(null, null); } catch (e) {} }, 20 * 1000);
  setInterval(() => { try { purgeExpired(null, null); } catch (e) {} }, 6 * 3600 * 1000);
}

/** 生成台账 CSV 文本（带 BOM，Excel 直接打开不乱码） */
function csvOf(records) {
  const rows = [[
    '姓名', '部门', '职位', '考核周期', '权重合计', '自评加权分', '主管评分',
    '状态', '提交时间', '评审时间', '评审人', '主管评语', '申诉', '申诉回复'
  ]];
  records.forEach(r => {
    const emp = DB.users.filter(x => x.id === r.empId)[0] || {};
    const w = r.items.reduce((a, b) => a + (Number(b.weight) || 0), 0);
    rows.push([
      emp.name || r.empName || '', emp.dept || r.empDept || '', emp.title || '',
      r.cycleName, w, weighted(r.items, 'selfScore'), weighted(r.items, 'mgrScore'),
      STATUS_TEXT[r.status] || r.status,
      r.submitAt ? r.submitAt.replace('T', ' ').slice(0, 16) : '',
      r.reviewAt ? r.reviewAt.replace('T', ' ').slice(0, 16) : '',
      r.reviewerName || '', r.mgrComment || '',
      r.appeal ? r.appeal.reason : '', r.appeal ? r.appeal.reply : ''
    ]);
  });
  return '\ufeff' + rows.map(row =>
    row.map(c => '"' + String(c === null || c === undefined ? '' : c).replace(/"/g, '""') + '"').join(',')
  ).join('\r\n');
}

/** 生成某周期的完整明细 JSON（归档用，含所有字段） */
function detailJsonOf(records, cycleName) {
  return JSON.stringify({
    exportedAt: nowISO(),
    cycle: cycleName,
    count: records.length,
    records: records.map(r => {
      const emp = DB.users.filter(x => x.id === r.empId)[0] || {};
      return {
        name: emp.name || r.empName, dept: emp.dept || r.empDept, title: emp.title || '',
        cycle: r.cycleName, status: STATUS_TEXT[r.status] || r.status,
        selfScore: weighted(r.items, 'selfScore'), mgrScore: weighted(r.items, 'mgrScore'),
        reviewer: r.reviewerName, submitAt: r.submitAt, reviewAt: r.reviewAt,
        items: r.items, selfSummary: r.selfSummary, mgrComment: r.mgrComment,
        appeal: r.appeal, history: r.history
      };
    })
  }, null, 2);
}

function summaryHtmlOf(records, cycleName) {
  const esc2 = s => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  let rows = '';
  records.forEach(r => {
    const emp = DB.users.filter(x => x.id === r.empId)[0] || {};
    rows += '<tr><td>' + esc2(emp.name || r.empName) + '</td><td>' + esc2(emp.dept || r.empDept) + '</td>' +
      '<td>' + (weighted(r.items, 'selfScore') || '—') + '</td><td>' + (weighted(r.items, 'mgrScore') || '—') + '</td>' +
      '<td>' + (STATUS_TEXT[r.status] || r.status) + '</td><td>' + esc2(r.mgrComment || '') + '</td></tr>';
  });
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + esc2(cycleName) + ' 绩效归档</title>' +
    '<style>body{font-family:"Microsoft YaHei",sans-serif;padding:32px;color:#1b2233}' +
    'h1{font-size:20px}table{border-collapse:collapse;width:100%;font-size:13px;margin-top:16px}' +
    'th,td{border:1px solid #dcdfe6;padding:8px;text-align:left}th{background:#f5f7fa}p{color:#666;font-size:13px}</style>' +
    '</head><body><h1>' + esc2(cycleName) + ' 绩效考核归档</h1>' +
    '<p>导出时间：' + nowISO().replace('T', ' ').slice(0, 19) + '　共 ' + records.length + ' 人</p>' +
    '<table><thead><tr><th>姓名</th><th>部门</th><th>自评分</th><th>主管评分</th><th>状态</th><th>主管评语</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></body></html>';
}

/* ============================ 打包（无依赖 ZIP） ============================ */

const CRC_TABLE = (function () {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** 生成 ZIP（store 不压缩，足够存放文本，Windows 资源管理器可直接解压） */
function makeZip(files) {
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const localParts = [], centralParts = [];
  let offset = 0;

  files.forEach(f => {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);       // UTF-8 文件名
    lh.writeUInt16LE(0, 8);            // store
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  });

  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([Buffer.concat(localParts), central, eocd]);
}

/* ============================ 路由 ============================ */

const routes = [];
function route(method, pattern, handler, opts) {
  routes.push({ method: method, re: pattern, keys: [], handler: handler, opts: opts || {} });
}

/* ---- 认证 ---- */
route('POST', /^\/api\/login$/, async (req, res, m, body) => {
  const ip = clientIP(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return fail(res, 400, '请输入账号和密码');
  if (loginBlocked(ip + ':' + username)) return fail(res, 429, '密码错误次数过多，请 5 分钟后再试');

  const u = DB.users.filter(x => (x.username || '').toLowerCase() === username.toLowerCase())[0];
  if (!u || u.active === false) { markFail(ip + ':' + username); return fail(res, 401, '账号不存在或已停用'); }
  if (!verifyPwd(password, u.salt, u.hash)) { markFail(ip + ':' + username); return fail(res, 401, '密码错误'); }

  loginFails.delete(ip + ':' + username);
  const token = createSession(u.id);
  audit(u, '登录系统', '', req);
  saveDB();
  res.setHeader('Set-Cookie', cookieHeader(token, SESSION_TTL / 1000));
  return sendJSON(res, 200, { ok: true, user: publicUser(u) });
});

route('POST', /^\/api\/logout$/, async (req, res) => {
  const token = parseCookies(req)['pf_sid'];
  DB.sessions = DB.sessions.filter(s => s.token !== token);
  saveDB(true);
  res.setHeader('Set-Cookie', 'pf_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return sendJSON(res, 200, { ok: true });
});

route('GET', /^\/api\/me$/, async (req, res, m, b, u) => {
  return sendJSON(res, 200, { ok: true, user: publicUser(u) });
}, { auth: true });

route('POST', /^\/api\/password$/, async (req, res, m, body, u) => {
  if (!verifyPwd(String(body.old || ''), u.salt, u.hash)) return fail(res, 400, '当前密码不正确');
  const np = String(body.newPwd || '');
  if (np.length < 6) return fail(res, 400, '新密码至少 6 位');
  const p = makePwd(np);
  u.salt = p.salt; u.hash = p.hash;
  dropOtherSessions(u.id, parseCookies(req)['pf_sid']);
  audit(u, '修改登录密码', u.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true });

/* ---- 初始化数据 ---- */
route('GET', /^\/api\/bootstrap$/, async (req, res, m, b, u) => {
  const cy = activeCycle();
  const users = DB.users.filter(x => x.active !== false);
  const records = DB.records;

  const mine = cy ? records.filter(r => r.empId === u.id && r.cycleId === cy.id)[0] || null : null;
  const todo = records.filter(r => {
    const emp = DB.users.filter(x => x.id === r.empId)[0];
    return r.status === 'pending' && emp && emp.managerId === u.id;
  });

  let scope = [];
  if (u.role === 'hr') scope = records.slice();
  else if (subordinatesOf(u.id).length) {
    const ids = subordinatesOf(u.id).map(x => x.id).concat([u.id]);
    scope = records.filter(r => ids.indexOf(r.empId) >= 0);
  } else {
    scope = records.filter(r => r.empId === u.id);
  }
  scope.sort((a, b) => String(b.submitAt || '').localeCompare(String(a.submitAt || '')));

  return sendJSON(res, 200, {
    ok: true,
    me: publicUser(u),
    cycle: cy,
    cycles: DB.cycles.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    templates: DB.templates.slice().sort((a, b) => (a.order || 0) - (b.order || 0)),
    users: users.map(publicUser),
    myRecord: mine ? decorate(mine) : null,
    todo: todo.map(decorate),
    records: scope.map(decorate),
    logs: u.role === 'hr' ? DB.logs.slice(0, 80) : [],
    backupDir: u.role === 'hr' ? (DB.meta.backupDir || '') : '',
    retentionDays: DB.meta.retentionDays === undefined ? 30 : DB.meta.retentionDays,
    expiredCount: u.role === 'hr' ? expiredRecords().length : 0,
    isManager: subordinatesOf(u.id).length > 0
  });
}, { auth: true });

/* ---- 人员管理（人事） ---- */
route('POST', /^\/api\/users$/, async (req, res, m, body, u) => {
  const name = String(body.name || '').trim();
  const username = String(body.username || '').trim();
  const pwd = String(body.password || '');
  if (!name) return fail(res, 400, '请填写姓名');
  if (!/^[A-Za-z0-9_.@-]{3,32}$/.test(username)) return fail(res, 400, '账号需为 3-32 位字母、数字、下划线或@');
  if (pwd.length < 6) return fail(res, 400, '密码至少 6 位');
  if (DB.users.some(x => (x.username || '').toLowerCase() === username.toLowerCase())) return fail(res, 400, '该账号已存在');

  const p = makePwd(pwd);
  const nu = {
    id: uid('u'), name: name, username: username, salt: p.salt, hash: p.hash,
    dept: String(body.dept || '未分组'), title: String(body.title || '员工'),
    managerId: body.managerId || null, role: body.role === 'hr' ? 'hr' : 'staff',
    active: true, createdAt: nowISO()
  };
  DB.users.push(nu);
  audit(u, '新增账号', name + '（' + username + '）', req);
  saveDB();
  return sendJSON(res, 200, { ok: true, user: publicUser(nu) });
}, { auth: true, role: 'hr' });

route('PUT', /^\/api\/users\/([\w-]+)$/, async (req, res, m, body, u) => {
  const target = DB.users.filter(x => x.id === m[1])[0];
  if (!target) return fail(res, 404, '账号不存在');
  if (body.name !== undefined && String(body.name).trim()) target.name = String(body.name).trim();
  if (body.username) {
    const un = String(body.username).trim();
    if (DB.users.some(x => x.id !== target.id && (x.username || '').toLowerCase() === un.toLowerCase())) {
      return fail(res, 400, '该账号已被占用');
    }
    target.username = un;
  }
  if (body.dept !== undefined) target.dept = String(body.dept);
  if (body.title !== undefined) target.title = String(body.title);
  if (body.managerId !== undefined) target.managerId = body.managerId || null;
  if (body.role !== undefined) target.role = body.role === 'hr' ? 'hr' : 'staff';
  if (body.active !== undefined) target.active = !!body.active;
  if (body.password) {
    const np = String(body.password);
    if (np.length < 6) return fail(res, 400, '密码至少 6 位');
    const p = makePwd(np);
    target.salt = p.salt; target.hash = p.hash;
    DB.sessions = DB.sessions.filter(s => s.userId !== target.id);
    audit(u, '重置密码', target.name, req);
  }
  audit(u, '修改账号', target.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, user: publicUser(target) });
}, { auth: true, role: 'hr' });

route('DELETE', /^\/api\/users\/([\w-]+)$/, async (req, res, m, b, u) => {
  const target = DB.users.filter(x => x.id === m[1])[0];
  if (!target) return fail(res, 404, '账号不存在');
  if (target.id === u.id) return fail(res, 400, '不能删除当前登录账号');
  target.active = false;              // 软删除，历史绩效保留可查
  DB.sessions = DB.sessions.filter(s => s.userId !== target.id);
  DB.users.forEach(x => { if (x.managerId === target.id) x.managerId = null; });
  audit(u, '停用账号', target.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true, role: 'hr' });

/* ---- 考核周期 ---- */
route('POST', /^\/api\/cycles$/, async (req, res, m, body, u) => {
  const name = String(body.name || '').trim();
  if (!name) return fail(res, 400, '请填写周期名称');
  const cy = {
    id: uid('cy'), name: name,
    selfEnd: String(body.selfEnd || ''), reviewEnd: String(body.reviewEnd || ''),
    open: body.open !== false, active: false, createdAt: nowISO()
  };
  DB.cycles.push(cy);
  audit(u, '新建考核周期', name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, cycle: cy });
}, { auth: true, role: 'hr' });

route('PUT', /^\/api\/cycles\/([\w-]+)$/, async (req, res, m, body, u) => {
  const cy = DB.cycles.filter(x => x.id === m[1])[0];
  if (!cy) return fail(res, 404, '周期不存在');
  if (body.name !== undefined && String(body.name).trim()) cy.name = String(body.name).trim();
  if (body.selfEnd !== undefined) cy.selfEnd = String(body.selfEnd);
  if (body.reviewEnd !== undefined) cy.reviewEnd = String(body.reviewEnd);
  if (body.open !== undefined) cy.open = !!body.open;
  if (body.active) {
    DB.cycles.forEach(c => { c.active = false; });
    cy.active = true;
  }
  audit(u, '修改考核周期', cy.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, cycle: cy });
}, { auth: true, role: 'hr' });

/* ---- 指标模板 ---- */
route('POST', /^\/api\/templates$/, async (req, res, m, body, u) => {
  const list = Array.isArray(body.templates) ? body.templates : [];
  const clean = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const nm = String(it.name || '').trim();
    if (!nm) continue;
    clean.push({ id: uid('tpl'), name: nm, weight: Number(it.weight) || 0, desc: String(it.desc || ''), order: i + 1 });
  }
  if (!clean.length) return fail(res, 400, '至少保留一项指标');
  const sum = clean.reduce((a, b) => a + b.weight, 0);
  if (sum !== 100) return fail(res, 400, '指标权重合计需为 100%，当前 ' + sum + '%');
  DB.templates = clean;
  audit(u, '更新指标模板', clean.length + ' 项', req);
  saveDB();
  return sendJSON(res, 200, { ok: true, templates: clean });
}, { auth: true, role: 'hr' });

/* ---- 绩效：填写 / 提交 ---- */
function buildItems(templates, payload) {
  const src = Array.isArray(payload) ? payload : [];
  return templates.map((t, i) => {
    const p = src[i] || {};
    return {
      name: String(p.name || t.name),
      weight: Number(p.weight != null ? p.weight : t.weight) || 0,
      desc: String(p.desc || t.desc || ''),
      target: String(p.target || ''),
      selfNote: String(p.selfNote || ''),
      selfScore: p.selfScore === '' || p.selfScore == null ? null : Math.max(0, Math.min(100, Number(p.selfScore))),
      mgrScore: null
    };
  });
}

route('POST', /^\/api\/records\/self$/, async (req, res, m, body, u) => {
  const cy = activeCycle();
  if (!cy) return fail(res, 400, '尚未配置考核周期');
  if (!cy.open) return fail(res, 400, '本期考核已关闭，无法填写');

  let rec = DB.records.filter(r => r.empId === u.id && r.cycleId === cy.id)[0];
  if (rec && rec.status !== 'draft') return fail(res, 400, '本期绩效已提交，不能修改');

  const items = buildItems(DB.templates, body.items);
  const sum = items.reduce((a, b) => a + b.weight, 0);
  if (sum !== 100) return fail(res, 400, '指标权重合计需为 100%，当前 ' + sum + '%');

  if (!rec) {
    rec = {
      id: uid('r'), empId: u.id, empName: u.name, empDept: u.dept,
      cycleId: cy.id, cycleName: cy.name, items: items,
      selfSummary: '', mgrComment: '', status: 'draft', createdAt: nowISO(),
      submitAt: null, reviewAt: null, reviewerId: null, reviewerName: '',
      appeal: null, history: []
    };
    DB.records.push(rec);
  } else {
    rec.items = items;
  }
  rec.selfSummary = String(body.selfSummary || '');
  rec.empName = u.name; rec.empDept = u.dept;
  audit(u, '保存绩效草稿', cy.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, record: decorate(rec) });
}, { auth: true });

route('POST', /^\/api\/records\/([\w-]+)\/submit$/, async (req, res, m, body, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  if (rec.empId !== u.id) return fail(res, 403, '只能提交自己的绩效');
  if (rec.status !== 'draft') return fail(res, 400, '当前状态不可提交');
  const cy = activeCycle();
  if (cy && cy.open === false) return fail(res, 400, '本期考核已关闭');
  if (!rec.selfSummary.trim()) return fail(res, 400, '请填写本期总结');
  if (rec.items.some(x => x.selfScore === null)) return fail(res, 400, '每项指标都要填写自评分');

  const boss = DB.users.filter(x => x.id === u.managerId)[0];
  if (!boss) return fail(res, 400, '未设置直属上级，请联系人事');

  rec.status = 'pending';
  rec.submitAt = nowISO();
  rec.reviewerId = boss.id;
  rec.reviewerName = boss.name;
  rec.history.push({ t: nowISO(), text: u.name + ' 提交自评，自动流转至 ' + boss.name });
  audit(u, '提交绩效自评', rec.cycleName, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, record: decorate(rec), reviewer: boss.name });
}, { auth: true });

route('POST', /^\/api\/records\/([\w-]+)\/withdraw$/, async (req, res, m, b, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  if (rec.empId !== u.id) return fail(res, 403, '无权操作');
  if (rec.status !== 'pending' || rec.reviewAt) return fail(res, 400, '上级已评审，无法撤回');
  rec.status = 'draft'; rec.submitAt = null;
  rec.history.push({ t: nowISO(), text: u.name + ' 撤回了提交' });
  audit(u, '撤回绩效', rec.cycleName, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true });

/* ---- 绩效：评审 ---- */
route('POST', /^\/api\/records\/([\w-]+)\/review$/, async (req, res, m, body, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  const emp = DB.users.filter(x => x.id === rec.empId)[0];
  if (!emp || emp.managerId !== u.id) return fail(res, 403, '你无权评审该员工的绩效');
  if (rec.status !== 'pending') return fail(res, 400, '当前状态不可评审');

  const scores = body.scores || [];
  rec.items.forEach((it, i) => {
    const v = scores[i];
    if (v === null || v === undefined || v === '') return;
    it.mgrScore = Math.max(0, Math.min(100, Number(v)));
  });
  if (rec.items.some(x => x.mgrScore === null)) return fail(res, 400, '请为每项指标打分');
  const cm = String(body.comment || '').trim();
  if (!cm) return fail(res, 400, '请填写评语');

  rec.mgrComment = cm;
  rec.status = 'finished';
  rec.reviewAt = nowISO();
  rec.history.push({ t: nowISO(), text: u.name + ' 完成评审，记录归档至人事' });
  audit(u, '完成绩效评审', emp.name + ' · ' + rec.cycleName, req);
  saveDB();
  return sendJSON(res, 200, { ok: true, record: decorate(rec) });
}, { auth: true });

route('POST', /^\/api\/records\/([\w-]+)\/reject$/, async (req, res, m, b, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  const emp = DB.users.filter(x => x.id === rec.empId)[0];
  if (!emp || emp.managerId !== u.id) return fail(res, 403, '无权操作');
  if(rec.status !== 'pending') return fail(res, 400, '当前状态不可退回');
  rec.status = 'draft'; rec.submitAt = null;
  rec.history.push({ t: nowISO(), text: u.name + ' 退回重填' });
  audit(u, '退回绩效重填', emp.name, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true });

/* ---- 绩效：申诉 ---- */
route('POST', /^\/api\/records\/([\w-]+)\/appeal$/, async (req, res, m, body, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  if (rec.empId !== u.id) return fail(res, 403, '只能申诉自己的绩效');
  if (rec.status !== 'finished') return fail(res, 400, '当前状态不可申诉');
  const reason = String(body.reason || '').trim();
  if (!reason) return fail(res, 400, '请填写申诉理由');
  rec.status = 'appeal';
  rec.appeal = { reason: reason, at: nowISO(), reply: '', repliedBy: '', repliedAt: null };
  rec.history.push({ t: nowISO(), text: u.name + ' 提出申诉' });
  audit(u, '提交绩效申诉', rec.cycleName, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true });

route('POST', /^\/api\/records\/([\w-]+)\/appeal-reply$/, async (req, res, m, body, u) => {
  const rec = DB.records.filter(r => r.id === m[1])[0];
  if (!rec) return fail(res, 404, '记录不存在');
  if (rec.status !== 'appeal') return fail(res, 400, '该记录没有待处理申诉');
  const reply = String(body.reply || '').trim();
  if (!reply) return fail(res, 400, '请填写回复');
  rec.appeal.reply = reply;
  rec.appeal.repliedBy = u.name;
  rec.appeal.repliedAt = nowISO();
  rec.status = 'finished';
  rec.history.push({ t: nowISO(), text: u.name + ' 回复申诉并关闭' });
  audit(u, '处理绩效申诉', rec.empName, req);
  saveDB();
  return sendJSON(res, 200, { ok: true });
}, { auth: true, role: 'hr' });

/* ---- 导出 ---- */
route('GET', /^\/api\/export\/csv$/, async (req, res, m, b, u) => {
  const csv = csvOf(DB.records);
  const fname = encodeURIComponent('绩效台账_' + (activeCycle() ? activeCycle().name : '') + '_' + new Date().toISOString().slice(0, 10) + '.csv');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': "attachment; filename*=UTF-8''" + fname,
    'Cache-Control': 'no-store'
  });
  audit(u, '导出绩效台账 CSV', DB.records.length + ' 条', req);
  saveDB(true);
  res.end(csv);
}, { auth: true, role: 'hr' });

/* 按周期归档打包下载 */
route('GET', /^\/api\/export\/archive$/, async (req, res, m, b, u) => {
  const url = new URL(req.url, 'http://localhost');
  const cyId = url.searchParams.get('cycle') || '';
  const cy = DB.cycles.filter(c => c.id === cyId)[0];
  if (!cy) return fail(res, 400, '周期不存在');
  const list = DB.records.filter(r => r.cycleId === cy.id);

  const files = [
    { name: '绩效汇总.csv', data: csvOf(list) },
    { name: '绩效明细.json', data: detailJsonOf(list, cy.name) },
    { name: '汇总浏览.html', data: summaryHtmlOf(list, cy.name) },
    {
      name: '归档说明.txt',
      data: '考核周期：' + cy.name + '\r\n' +
            '自评截止：' + (cy.selfEnd || '未设置') + '\r\n评审截止：' + (cy.reviewEnd || '未设置') + '\r\n' +
            '归档时间：' + nowISO().replace('T', ' ').slice(0, 19) + '\r\n' +
            '归档人数：' + list.length + '\r\n' +
            '已评审：' + list.filter(r => r.status === 'finished').length + '\r\n' +
            '待评审：' + list.filter(r => r.status === 'pending').length + '\r\n' +
            '申诉记录：' + list.filter(r => r.appeal).length + '\r\n\r\n' +
            '文件说明：\r\n  绩效汇总.csv   —— Excel 可直接打开\r\n  ' +
            '绩效明细.json  —— 每项指标原始分数与说明，便于系统迁移/二次分析\r\n  ' +
            '汇总浏览.html  —— 双击用浏览器打开的汇总表\r\n'
    }
  ];

  const zip = makeZip(files);
  const fname = encodeURIComponent('绩效归档_' + cy.name + '_' + new Date().toISOString().slice(0, 10) + '.zip');
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': "attachment; filename*=UTF-8''" + fname,
    'Content-Length': zip.length,
    'Cache-Control': 'no-store'
  });
  audit(u, '导出周期归档包', cy.name + '（' + list.length + ' 人）', req);
  saveDB(true);
  res.end(zip);
}, { auth: true, role: 'hr' });

route('GET', /^\/api\/export\/json$/, async (req, res, m, b, u) => {
  const copy = JSON.parse(JSON.stringify(DB));
  copy.sessions = [];
  copy.users.forEach(x => { delete x.salt; delete x.hash; });
  const fname = encodeURIComponent('绩效系统备份_' + new Date().toISOString().slice(0, 10) + '.json');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': "attachment; filename*=UTF-8''" + fname,
    'Cache-Control': 'no-store'
  });
  audit(u, '导出数据备份', '', req);
  saveDB(true);
  res.end(JSON.stringify(copy, null, 2));
}, { auth: true, role: 'hr' });

/* ---- 备份策略：外部目录 + 立即备份 ---- */
route('POST', /^\/api\/settings\/backup$/, async (req, res, m, body, u) => {
  const dir = String(body.dir || '').trim();
  if (dir) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.pf_write_test');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
    } catch (e) {
      return fail(res, 400, '该目录不能写入，请检查路径或权限：' + e.message);
    }
  }
  DB.meta.backupDir = dir;
  audit(u, '设置外部备份目录', dir || '（已关闭）', req);
  saveDB(true);

  let copied = null;
  if (dir) {
    const today = new Date().toISOString().slice(0, 10);
    const src = path.join(BACKUP_DIR, 'db-' + today + '.json');
    try { if (!fs.existsSync(src)) fs.copyFileSync(DB_FILE, src); } catch (e) {}
    copied = copyToExternal(dir, src);
  }
  return sendJSON(res, 200, { ok: true, dir: dir, copied: copied });
}, { auth: true, role: 'hr' });

route('POST', /^\/api\/backup\/now$/, async (req, res, m, b, u) => {
  const today = new Date().toISOString().slice(0, 10);
  const f = path.join(BACKUP_DIR, 'db-' + today + '.json');
  try { fs.copyFileSync(DB_FILE, f); } catch (e) { return fail(res, 500, '备份失败：' + e.message); }
  const ext = DB.meta.backupDir || '';
  const extOk = ext ? copyToExternal(ext, f) : null;
  audit(u, '手动备份数据', ext ? ('本地 + ' + ext) : '本地', req);
  return sendJSON(res, 200, { ok: true, local: f, external: ext, externalOk: extOk });
}, { auth: true, role: 'hr' });

/* ---- 数据保留期 ---- */
route('POST', /^\/api\/settings\/retention$/, async (req, res, m, body, u) => {
  const days = Number(body.days);
  if (isNaN(days) || days < 0 || days > 3650) return fail(res, 400, '保留天数需在 0–3650 之间（0 表示永久保留）');
  DB.meta.retentionDays = Math.floor(days);
  audit(u, '设置数据保留期', DB.meta.retentionDays ? (DB.meta.retentionDays + ' 天') : '永久保留', req);
  saveDB(true);
  return sendJSON(res, 200, {
    ok: true,
    retentionDays: DB.meta.retentionDays,
    expiredCount: expiredRecords().length
  });
}, { auth: true, role: 'hr' });

route('POST', /^\/api\/maintenance\/purge$/, async (req, res, m, b, u) => {
  const n = purgeExpired(u, req);
  return sendJSON(res, 200, { ok: true, purged: n, expiredCount: expiredRecords().length });
}, { auth: true, role: 'hr' });

/* ============================ 静态文件 ============================ */

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return sendText(res, 403, '禁止访问');
  fs.readFile(file, (err, buf) => {
    if (err) return sendText(res, 404, '页面不存在');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(buf);
  });
}

/* ============================ 服务器 ============================ */

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const mm = pathname.match(r.re);
    if (mm) return { r: r, m: mm };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = parsed.pathname;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

  const hit = matchRoute(req.method, pathname);
  if (!hit) return fail(res, 404, '接口不存在');

  try {
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') body = await readBody(req);

    const u = currentUser(req);
    if (hit.r.opts.auth && !u) return fail(res, 401, '登录已过期，请重新登录');
    if (hit.r.opts.role === 'hr' && (!u || u.role !== 'hr')) return fail(res, 403, '需要人事权限');

    await hit.r.handler(req, res, hit.m, body, u);
  } catch (e) {
    console.error('[错误]', req.method, pathname, e.message);
    if (!res.headersSent) fail(res, 500, e.message || '服务器内部错误');
  }
});

function lanIPs() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(k => {
    (nets[k] || []).forEach(n => {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    });
  });
  return out;
}

loadDB();
try { purgeExpired(null, null); } catch (e) {}
startRetentionTimer();

server.listen(PORT, HOST, () => {
  const ips = lanIPs();
  console.log('');
  console.log('  ==============================================');
  console.log('   内部绩效考核流转系统  已启动');
  console.log('  ==============================================');
  console.log('   本机访问：  http://localhost:' + PORT);
  ips.forEach(ip => console.log('   局域网访问：http://' + ip + ':' + PORT));
  console.log('   数据文件：  ' + DB_FILE);
  console.log('   首次登录账号：admin   密码：admin123');
  console.log('   （登录后请立即在「我的」中修改密码）');
  console.log('  ==============================================');
  console.log('');
});

process.on('SIGINT', () => { saveDB(true); console.log('\n已安全退出'); process.exit(0); });
process.on('SIGTERM', () => { saveDB(true); process.exit(0); });