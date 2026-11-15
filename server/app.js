import express from "express";
import Database from "better-sqlite3";
import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual, createHash, createHmac } from "node:crypto";
import { promisify } from "node:util";
import { createDemoData } from "../src/data/demo.js";
import { validateData } from "../src/stores/study.js";
import { resolveTrustProxy, securityHeaders } from "./hardening.js";
import { runMaintenance as runMaintenanceJob } from "./maintenance.js";

const scrypt = promisify(scryptCallback);
const id = () => randomUUID();
const hash = (v) => createHash("sha256").update(v).digest("hex");
const now = () => new Date().toISOString();
const epoch = () => `epoch-${id()}`;
const safeParse = (v) => JSON.parse(v);
const cookieValue = (req, name) => (req.headers.cookie || "").split(";").map((v) => v.trim()).find((v) => v.startsWith(`${name}=`))?.slice(name.length + 1);
const etag = (item) => `"${item.entity}-${item.id}-${item.epoch}-${item.revision}"`;
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Create an isolated API instance; pass :memory: for tests. */
export function createApp({ dbPath = process.env.DB_PATH || "studysteady.sqlite", mailer } = {}) {
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec("CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const initialSchema = `
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, salt TEXT NOT NULL, email TEXT, email_verified INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', kind TEXT NOT NULL DEFAULT 'personal', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, last_seen TEXT NOT NULL, revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS device_activity(device_id TEXT NOT NULL,user_id TEXT NOT NULL,last_seen TEXT NOT NULL,PRIMARY KEY(device_id,user_id));
    CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY REFERENCES users(id), epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS records(space_id TEXT NOT NULL REFERENCES spaces(id), entity TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(space_id, entity, id));
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, epoch TEXT NOT NULL, entity TEXT NOT NULL, record_id TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_space_seq ON events(space_id, seq);
    CREATE TABLE IF NOT EXISTS operations(space_id TEXT NOT NULL, operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, body TEXT, etag TEXT, created_at TEXT NOT NULL, PRIMARY KEY(space_id, operation_id));
    CREATE TABLE IF NOT EXISTS logout_operations(grant_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conflicts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL, entity TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open', candidates TEXT NOT NULL, resolved_at TEXT);
    CREATE TABLE IF NOT EXISTS mail_tokens(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL, email TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS demo_experiences(id TEXT PRIMARY KEY, user_a TEXT NOT NULL, user_b TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_codes(code_hash TEXT PRIMARY KEY, experience_id TEXT NOT NULL REFERENCES demo_experiences(id), expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS import_previews(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,epoch TEXT NOT NULL,base_revision INTEGER NOT NULL,body TEXT NOT NULL,items TEXT NOT NULL,expires_at TEXT NOT NULL,committed_at TEXT);
  `;
  const compatibilitySchema = `
    CREATE TABLE IF NOT EXISTS device_activity(device_id TEXT NOT NULL,user_id TEXT NOT NULL,last_seen TEXT NOT NULL,PRIMARY KEY(device_id,user_id));
    CREATE TABLE IF NOT EXISTS logout_operations(grant_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_experiences(id TEXT PRIMARY KEY, user_a TEXT NOT NULL, user_b TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_codes(code_hash TEXT PRIMARY KEY, experience_id TEXT NOT NULL REFERENCES demo_experiences(id), expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS import_previews(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,epoch TEXT NOT NULL,base_revision INTEGER NOT NULL,body TEXT NOT NULL,items TEXT NOT NULL,expires_at TEXT NOT NULL,committed_at TEXT);
  `;
  const migrations = [{ version: 1, sql: initialSchema }, { version: 2, sql: compatibilitySchema }, { version: 3, sql: "CREATE TABLE IF NOT EXISTS server_secrets(name TEXT PRIMARY KEY,value TEXT NOT NULL)" }, {version:4,sql:"ALTER TABLE conflicts ADD COLUMN selected_candidate TEXT"}, {version:5,sql:"ALTER TABLE operations ADD COLUMN result_expired INTEGER NOT NULL DEFAULT 0; CREATE TABLE event_retention(space_id TEXT NOT NULL,epoch TEXT NOT NULL,pruned_through INTEGER NOT NULL,PRIMARY KEY(space_id,epoch))"}, {version:6,sql:"CREATE TABLE IF NOT EXISTS timer_conflicts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open', candidates TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, selected_candidate TEXT)"},{version:7,sql:"ALTER TABLE logout_operations ADD COLUMN request TEXT"}];
  db.transaction(() => {
    for (const migration of migrations) {
      if (db.prepare("SELECT 1 FROM migrations WHERE version=?").get(migration.version)) continue;
      db.exec(migration.sql);
      db.prepare("INSERT INTO migrations VALUES(?,?)").run(migration.version, now());
    }
  }).immediate();
  const cursorSecret = db.transaction(() => {
    let row=db.prepare("SELECT value FROM server_secrets WHERE name='cursor'").get();
    if(!row){db.prepare("INSERT INTO server_secrets VALUES('cursor',?)").run(randomBytes(32).toString("hex"));row=db.prepare("SELECT value FROM server_secrets WHERE name='cursor'").get();}
    return row.value;
  }).immediate();
  function encodeCursor(space,seq) {
    const payload=Buffer.from(JSON.stringify({spaceId:space.id,epoch:space.epoch,seq})).toString("base64url");
    return `${payload}.${createHmac("sha256",cursorSecret).update(payload).digest("base64url")}`;
  }
  function decodeCursor(space,value) {
    if(value==="0")return 0;
    const [payload,signature,...extra]=String(value).split(".");
    if(!payload||!signature||extra.length)throw fail(400,"INVALID_CURSOR","同步游标无效");
    const expected=createHmac("sha256",cursorSecret).update(payload).digest();
    let supplied;try{supplied=Buffer.from(signature,"base64url");}catch{throw fail(400,"INVALID_CURSOR","同步游标无效");}
    if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))throw fail(400,"INVALID_CURSOR","同步游标无效");
    let parsed;try{parsed=JSON.parse(Buffer.from(payload,"base64url").toString("utf8"));}catch{throw fail(400,"INVALID_CURSOR","同步游标无效");}
    if(parsed.spaceId!==space.id||!Number.isSafeInteger(parsed.seq)||parsed.seq<0)throw fail(400,"INVALID_CURSOR","同步游标无效");
    if(parsed.epoch!==space.epoch)throw fail(409,"DATA_EPOCH_MISMATCH","数据已重置，请重新同步");
    return parsed.seq;
  }
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", resolveTrustProxy(process.env));
  app.use(securityHeaders());
  app.use(express.json({ limit: "6mb" }));
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin) {
      try {
        const origin = new URL(req.headers.origin);
        if (origin.host !== req.headers.host) throw new Error("origin mismatch");
      } catch { return next(fail(403, "ORIGIN_REJECTED", "请求来源不受信任")); }
    }
    next();
  });
  const router = express.Router();
  const device = (req) => {
    const token = cookieValue(req, "studysteady_device");
    return token && db.prepare("SELECT * FROM devices WHERE token_hash=?").get(hash(token));
  };
  function ensureDevice(req, res) {
    let d = device(req);
    if (!d) {
      const token = randomBytes(32).toString("base64url");
      d = { id: id(), token_hash: hash(token) };
      db.prepare("INSERT INTO devices VALUES(?,?,?)").run(d.id, d.token_hash, now());
      res.cookie("studysteady_device", token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 90 * 86400000 });
    }
    return d;
  }
  function rotateExistingDevice(req, d) {
    if (!device(req)) return null;
    const token = randomBytes(32).toString("base64url");
    db.prepare("UPDATE devices SET token_hash=? WHERE id=?").run(hash(token), d.id);
    return token;
  }
  function setRotatedCookie(res, token) {
    if (token) res.cookie("studysteady_device", token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 90 * 86400000 });
  }
  function grantUser(d, userId) {
    const stamp = now();
    db.prepare("UPDATE grants SET revoked_at=? WHERE device_id=? AND user_id=? AND revoked_at IS NULL").run(stamp, d.id, userId);
    const grantId = id();
    db.prepare("INSERT INTO grants VALUES(?,?,?,?,?,NULL)").run(grantId, d.id, userId, stamp, stamp);
    db.prepare("INSERT INTO device_activity VALUES(?,?,?) ON CONFLICT(device_id,user_id) DO UPDATE SET last_seen=excluded.last_seen").run(d.id,userId,stamp);
    return grantId;
  }
  const attempts = new Map();
  function rateLimit(req,res,next) {
    const prefix=`${req.path}:${req.ip}`, key=`${prefix}:${String(req.body?.username||req.body?.email||"").toLowerCase()}`;
    const globalKey=`${prefix}:*`,recent=(attempts.get(key)||[]).filter(t=>t>Date.now()-15*60000),total=(attempts.get(globalKey)||[]).filter(t=>t>Date.now()-15*60000);
    if(recent.length>=10||total.length>=100)return next(fail(429,"RATE_LIMITED","操作过于频繁，请稍后重试"));
    recent.push(Date.now());total.push(Date.now());attempts.set(key,recent);attempts.set(globalKey,total);next();
  }
  router.use(["/auth/register","/auth/login","/auth/email/bind-requests","/auth/password/reset-requests","/auth/password/reset","/demo/experiences/join"],rateLimit);
  function authenticate(req, res, next) {
    try {
      const d = device(req), userId = req.get("X-Account-Id");
      if (!d) throw fail(401, "AUTH_REQUIRED", "请先登录");
      if (!userId) throw fail(400, "ACCOUNT_REQUIRED", "请选择账号");
      const grant = db.prepare("SELECT * FROM grants WHERE device_id=? AND user_id=? AND revoked_at IS NULL AND last_seen > ? AND created_at > ?").get(d.id, userId, new Date(Date.now()-30*86400000).toISOString(), new Date(Date.now()-90*86400000).toISOString());
      if (!grant) throw fail(403, "ACCOUNT_NOT_AUTHORIZED", "该账号需要重新登录");
      const user = db.prepare("SELECT id,username,kind,timezone FROM users WHERE id=?").get(userId);
      if (!user) throw fail(403, "ACCOUNT_NOT_AUTHORIZED", "账号不可用");
      if(user.kind==="demo"){
        const experience=db.prepare("SELECT * FROM demo_experiences WHERE user_a=? OR user_b=?").get(userId,userId);
        if(!experience||Date.parse(experience.last_seen)<Date.now()-7*86400000)throw fail(410,"DEMO_EXPIRED","演示体验已过期");
        if(Date.parse(experience.last_seen)<Date.now()-300000)db.prepare("UPDATE demo_experiences SET last_seen=? WHERE id=?").run(now(),experience.id);
      }
      req.context = { device: d, user, grant, space: db.prepare("SELECT * FROM spaces WHERE id=?").get(userId) };
      next();
    } catch (e) { next(e); }
  }
  const account = (user) => {
    let username=user.username;
    if(user.kind==="demo") { const demo=db.prepare("SELECT user_a,user_b FROM demo_experiences WHERE user_a=? OR user_b=?").get(user.id,user.id);if(demo)username=demo.user_a===user.id?"演示一":"演示二"; }
    return { id:user.id,username,kind:user.kind||"personal" };
  };
  async function passwordHash(password, salt) { return (await scrypt(password, salt, 64)).toString("hex"); }
  router.post("/auth/register", async (req, res, next) => {
    try {
      const username = String(req.body.username || "").trim();
      const password = req.body.password;
      if (!/^[a-zA-Z0-9_]{3,32}$/.test(username) || typeof password !== "string" || password.length < 12 || password.length > 128) throw fail(422, "VALIDATION_FAILED", "用户名需为 3–32 位字母、数字或下划线；密码需为 12–128 位");
      const salt = randomBytes(16).toString("hex"), digest = await passwordHash(password, salt), userId = id();
      let timeZone = req.body.timeZone || "Asia/Shanghai";
      try { new Intl.DateTimeFormat("zh-CN", { timeZone }); } catch { throw fail(422, "VALIDATION_FAILED", "时区无效"); }
      const d = ensureDevice(req, res);
      const result = db.transaction(() => {
        if (db.prepare("SELECT 1 FROM users WHERE username=? COLLATE NOCASE").get(username)) throw fail(409, "USERNAME_EXISTS", "用户名已存在");
        db.prepare("INSERT INTO users(id,username,password,salt,timezone,created_at) VALUES(?,?,?,?,?,?)").run(userId, username, digest, salt, timeZone, now());
        db.prepare("INSERT INTO spaces(id,epoch) VALUES(?,?)").run(userId, epoch());
        const settings = { name: username, dailyGoal: 120, focusMinutes: 25, theme: "system", revision: 1 };
        db.prepare("INSERT INTO records VALUES(?,?,?,?,?,0)").run(userId, "settings", "settings", 1, JSON.stringify(settings));
        return { grantId: grantUser(d, userId), token: rotateExistingDevice(req, d) };
      }).immediate();
      setRotatedCookie(res, result.token);
      res.status(201).json({ data: { account: { id: userId, username, kind: "personal" }, grantId: result.grantId } });
    } catch(e) { next(e); }
  });
  router.post("/auth/login", async (req, res, next) => {
    try {
      const user = db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE AND kind='personal'").get(String(req.body.username || "").trim());
      const digest = await passwordHash(String(req.body.password || ""), user?.salt || "00000000000000000000000000000000");
      if (!user || !timingSafeEqual(Buffer.from(digest,"hex"), Buffer.from(user.password,"hex"))) throw fail(401, "INVALID_CREDENTIALS", "用户名或密码不正确");
      const d = ensureDevice(req,res);
      const result = db.transaction(() => ({ grantId: grantUser(d,user.id), token: rotateExistingDevice(req,d) })).immediate();
      setRotatedCookie(res, result.token);
      res.json({data:{account:account(user),grantId:result.grantId}});
    } catch(e) { next(e); }
  });
  router.get("/auth/session", (req,res) => {
    const d=device(req);
    if (!d) return res.json({data:[]});
    const grants=db.prepare("SELECT g.id grantId,u.id,u.username,u.kind FROM grants g JOIN users u ON u.id=g.user_id WHERE g.device_id=? AND g.revoked_at IS NULL AND g.last_seen>? AND g.created_at>?").all(d.id,new Date(Date.now()-30*86400000).toISOString(),new Date(Date.now()-90*86400000).toISOString());
    res.json({data:grants.filter(g=>g.kind!=="demo"||!!db.prepare("SELECT 1 FROM demo_experiences WHERE (user_a=? OR user_b=?) AND last_seen>?").get(g.id,g.id,new Date(Date.now()-7*86400000).toISOString())).map((g)=>({account:account(g),grantId:g.grantId}))});
  });
  router.get("/auth/me", authenticate, (req,res)=>res.json({data:account(req.context.user)}));
  router.post("/auth/logout", (req,res,next)=>{
    try {
      const d=device(req), grantId=req.body.grantId;
      if(!d)throw fail(401,"AUTH_REQUIRED","设备会话已失效");
      const g=db.prepare("SELECT * FROM grants WHERE id=? AND device_id=?").get(grantId,d.id);
      if(!g)throw fail(404,"NOT_FOUND","授权不存在");
      const fingerprint=hash(JSON.stringify(req.body));
      const data=db.transaction(()=>{
        const prior=db.prepare("SELECT * FROM logout_operations WHERE grant_id=?").get(g.id);
        if(prior){if(prior.fingerprint!==fingerprint)throw fail(409,"IDEMPOTENCY_KEY_REUSED","退出操作内容已改变");return safeParse(prior.body);}
        const current=db.prepare("SELECT * FROM grants WHERE id=?").get(g.id);
        const space=db.prepare("SELECT * FROM spaces WHERE id=?").get(g.user_id);
        if(current.revoked_at){
          // 授权早已撤销但仍没有可用的退出结果：保持待确认，并带上目标轮次供重试接口定位。
          const active=space?activeTimerIn(space):null;
          return {grantId:g.id,revoked:true,timerOutcome:"pending",...(active?{timerId:active.id}:{})};
        }
        db.prepare("UPDATE grants SET revoked_at=? WHERE id=?").run(now(),g.id);
        db.prepare("DELETE FROM device_activity WHERE device_id=? AND user_id=?").run(d.id,g.user_id);
        let outcome={timerOutcome:"none"};
        if(space)try { outcome=db.transaction(()=>processDeparture(space,d.id,req.body))(); } catch { outcome={timerOutcome:"pending"}; }
        const result={grantId:g.id,revoked:true,timerOutcome:outcome.timerOutcome,...(outcome.timerId?{timerId:outcome.timerId}:{})};
        // request 保留原始请求（计时目标与关闭时刻），供 /auth/logout-operations/:grantId/retry 幂等重试。
        db.prepare("INSERT INTO logout_operations(grant_id,fingerprint,body,request) VALUES(?,?,?,?)").run(g.id,fingerprint,JSON.stringify(result),JSON.stringify(req.body||{}));
        return result;
      }).immediate();
      res.json({data});
    }catch(e){next(e);}
  });
  router.get("/auth/devices",authenticate,(req,res)=>res.json({data:db.prepare("SELECT id,device_id AS deviceId,created_at AS createdAt,last_seen AS lastSeen FROM grants WHERE user_id=? AND revoked_at IS NULL").all(req.context.user.id)}));
  router.delete("/auth/devices/:id",authenticate,(req,res)=>{db.prepare("UPDATE grants SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL").run(now(),req.params.id,req.context.user.id);res.status(204).end();});
  router.post("/auth/activity",authenticate,(req,res)=>{const stamp=now();db.prepare("UPDATE grants SET last_seen=? WHERE id=?").run(stamp,req.context.grant.id);db.prepare("INSERT INTO device_activity VALUES(?,?,?) ON CONFLICT(device_id,user_id) DO UPDATE SET last_seen=excluded.last_seen").run(req.context.device.id,req.context.user.id,stamp);res.status(204).end();});
  // 退出只靠设备 Cookie 认证：本机空间已被清理后，仍然可以查询/重试未决的退出结果。
  function logoutGrantFor(req) {
    const d=device(req);
    if(!d)throw fail(401,"AUTH_REQUIRED","设备会话已失效");
    const grant=db.prepare("SELECT * FROM grants WHERE id=? AND device_id=?").get(req.params.grantId,d.id);
    if(!grant)throw fail(404,"NOT_FOUND","授权不存在");
    return {device:d,grant};
  }
  // 重试只处理原退出请求指向的那一轮：轮次已变化、已终态或已有新一轮时只返回当前结论。
  function retryLogoutTimer(space,deviceId,request) {
    const targetId=typeof request?.timerId==="string"&&request.timerId!=="none"?request.timerId:null;
    if(!targetId)return {timerOutcome:"none"};
    const active=activeTimerIn(space);
    if(!active)return {timerOutcome:"none",timerId:targetId};
    if(active.id!==targetId)return {timerOutcome:"none",timerId:targetId,activeTimerId:active.id,changed:true};
    return processDeparture(space,deviceId,{...request,timerId:targetId},{allowStale:true});
  }
  router.get("/auth/logout-operations/:grantId",(req,res,next)=>{
    try {
      const {grant}=logoutGrantFor(req);
      const row=db.prepare("SELECT * FROM logout_operations WHERE grant_id=?").get(grant.id);
      if(row){res.json({data:safeParse(row.body)});return;}
      const space=db.prepare("SELECT * FROM spaces WHERE id=?").get(grant.user_id),active=space?activeTimerIn(space):null;
      res.json({data:{grantId:grant.id,revoked:Boolean(grant.revoked_at),timerOutcome:"pending",pending:true,...(active?{timerId:active.id}:{})}});
    } catch(e) { next(e); }
  });
  router.post("/auth/logout-operations/:grantId/retry",(req,res,next)=>{
    try {
      const result=db.transaction(()=>{
        const {device:d,grant}=logoutGrantFor(req);
        const row=db.prepare("SELECT * FROM logout_operations WHERE grant_id=?").get(grant.id);
        if(!row)throw fail(404,"NOT_FOUND","退出操作不存在");
        if(!grant.revoked_at){
          db.prepare("UPDATE grants SET revoked_at=? WHERE id=?").run(now(),grant.id);
          db.prepare("DELETE FROM device_activity WHERE device_id=? AND user_id=?").run(d.id,grant.user_id);
        }
        const stored=safeParse(row.body);
        if(stored.timerOutcome!=="pending")return stored;
        const request=row.request?safeParse(row.request):null;
        const space=db.prepare("SELECT * FROM spaces WHERE id=?").get(grant.user_id);
        // 旧版本记录没有原始请求时无法判定，保持 pending 交给后续重试。
        if(!space||!request)return stored;
        const outcome=retryLogoutTimer(space,d.id,request);
        const result={grantId:grant.id,revoked:true,timerOutcome:outcome.timerOutcome,...(outcome.timerId?{timerId:outcome.timerId}:{}),...(outcome.activeTimerId?{activeTimerId:outcome.activeTimerId}:{}),...(outcome.changed?{changed:true}:{}),...(outcome.timer?{timer:outcome.timer}:{}),...(outcome.session?{session:outcome.session}:{})};
        db.prepare("UPDATE logout_operations SET body=? WHERE grant_id=?").run(JSON.stringify(result),grant.id);
        return result;
      }).immediate();
      res.json({data:result});
    } catch(e) { next(e); }
  });
  async function issueMail(userId,purpose,email) {
    if(!mailer?.sendMail)throw fail(503,"MAIL_UNAVAILABLE","邮件服务暂不可用");
    const token=randomBytes(32).toString("base64url"), expires=new Date(Date.now()+30*60000).toISOString();
    db.prepare("DELETE FROM mail_tokens WHERE user_id=? AND purpose=?").run(userId,purpose);
    db.prepare("INSERT INTO mail_tokens(token_hash,user_id,purpose,email,expires_at) VALUES(?,?,?,?,?)").run(hash(token),userId,purpose,email,expires);
    const base=process.env.APP_PUBLIC_URL||"http://127.0.0.1:5173";
    await mailer.sendMail({to:email,subject:purpose==="bind"?"StudySteady 邮箱验证":"StudySteady 密码重设",text:`请在 30 分钟内打开 ${base}/settings#${purpose}=${token}`});
  }
  router.post("/auth/email/bind-requests",authenticate,async(req,res,next)=>{try{
    const email=String(req.body.email||"").trim().toLowerCase();
    if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw fail(422,"VALIDATION_FAILED","邮箱格式无效");
    const user=db.prepare("SELECT * FROM users WHERE id=? AND kind='personal'").get(req.context.user.id);
    if(!user||typeof req.body.password!=="string")throw fail(403,"REAUTH_REQUIRED","绑定邮箱需要验证当前密码");
    const digest=await passwordHash(req.body.password,user.salt);
    if(!timingSafeEqual(Buffer.from(digest,"hex"),Buffer.from(user.password,"hex")))throw fail(403,"REAUTH_REQUIRED","密码不正确");
    await issueMail(req.context.user.id,"bind",email);res.status(202).json({data:{sent:true}});
  }catch(e){next(e);}});
  router.post("/auth/email/confirm",authenticate,(req,res,next)=>{try{
    const token=String(req.body.token||"");const row=db.prepare("SELECT * FROM mail_tokens WHERE token_hash=? AND purpose='bind' AND user_id=? AND used_at IS NULL AND expires_at>?").get(hash(token),req.context.user.id,now());
    if(!row)throw fail(400,"INVALID_TOKEN","验证链接无效或已过期");
    db.transaction(()=>{db.prepare("UPDATE users SET email=?,email_verified=1 WHERE id=?").run(row.email,row.user_id);db.prepare("UPDATE mail_tokens SET used_at=? WHERE token_hash=?").run(now(),row.token_hash);}).immediate();res.json({data:{verified:true}});
  }catch(e){next(e);}});
  router.post("/auth/password/reset-requests",async(req,res,next)=>{try{
    const user=db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE AND email_verified=1").get(String(req.body.username||"").trim());
    if(user)try { await issueMail(user.id,"reset",user.email); } catch { /* Do not disclose whether a username exists. */ }
    res.status(202).json({data:{accepted:true}});
  }catch(e){next(e);}});
  router.post("/auth/password/reset",async(req,res,next)=>{try{
    const token=String(req.body.token||""),password=req.body.password;
    if(typeof password!=="string"||password.length<12||password.length>128)throw fail(422,"VALIDATION_FAILED","密码需为 12–128 位");
    const row=db.prepare("SELECT * FROM mail_tokens WHERE token_hash=? AND purpose='reset' AND used_at IS NULL AND expires_at>?").get(hash(token),now());
    if(!row)throw fail(400,"INVALID_TOKEN","重设链接无效或已过期");
    const salt=randomBytes(16).toString("hex"),digest=await passwordHash(password,salt);
    db.transaction(()=>{const fresh=db.prepare("SELECT used_at,expires_at FROM mail_tokens WHERE token_hash=?").get(row.token_hash);if(!fresh||fresh.used_at||fresh.expires_at<=now())throw fail(400,"INVALID_TOKEN","重设链接无效或已过期");db.prepare("UPDATE users SET password=?,salt=? WHERE id=?").run(digest,salt,row.user_id);db.prepare("UPDATE grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(now(),row.user_id);db.prepare("UPDATE mail_tokens SET used_at=? WHERE token_hash=?").run(now(),row.token_hash);}).immediate();res.json({data:{reset:true}});
  }catch(e){next(e);}});

  function getRecord(space,entity,recordId) {
    const r=db.prepare("SELECT * FROM records WHERE space_id=? AND entity=? AND id=?").get(space.id,entity,recordId);
    if(!r)return null;
    return { ...r, epoch:space.epoch, data:safeParse(r.body) };
  }
  function event(space,entity,recordId,action,revision,data) {
    db.prepare("INSERT INTO events(space_id,epoch,entity,record_id,action,revision,body,created_at) VALUES(?,?,?,?,?,?,?,?)").run(space.id,space.epoch,entity,recordId,action,revision,data === null ? null : JSON.stringify(data),now());
    db.prepare("UPDATE spaces SET revision=revision+1 WHERE id=?").run(space.id);
  }
  function put(space,entity,recordId,value,deleted=false) {
    const old=getRecord(space,entity,recordId), revision=(old?.revision || 0)+1;
    const data={...value,id:recordId,revision};
    db.prepare("INSERT INTO records(space_id,entity,id,revision,body,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(space_id,entity,id) DO UPDATE SET revision=excluded.revision,body=excluded.body,deleted=excluded.deleted").run(space.id,entity,recordId,revision,JSON.stringify(data),deleted?1:0);
    event(space,entity,recordId,deleted?"delete":"upsert",revision,deleted?null:data);
    return {entity,id:recordId,epoch:space.epoch,revision,data,deleted};
  }
  const live = (space,entity) => db.prepare("SELECT body FROM records WHERE space_id=? AND entity=? AND deleted=0 ORDER BY rowid DESC").all(space.id,entity).map(r=>safeParse(r.body));
  const activeTimerIn = (space) => live(space,"timers").find((timer)=>["running","paused"].includes(timer.status))||null;
  // 运行中计时的权威剩余时长只能由 deadlineAt 推算：记录里的 remainingSeconds 只是写入时的快照。
  // 暂停中的计时没有推进中的截止时间，仍以保存的 remainingSeconds 为准。
  function remainingSecondsAt(timer, at = Date.now()) {
    const fallback = Number.isInteger(timer.remainingSeconds) ? timer.remainingSeconds : timer.durationSeconds;
    if (timer.status !== "running") return fallback;
    const deadline = Date.parse(timer.deadlineAt);
    if (!Number.isFinite(deadline)) return fallback;
    return Math.min(timer.durationSeconds, Math.max(0, Math.ceil((deadline - at) / 1000)));
  }
  // 连接状态是"证据"而不是断言：只有 60 秒窗口内的 device_activity 才算在线；
  // 没有任何活动信号但有进行中的计时轮次时是 pending（待确认），既不暂停也不结束计时（D-23）。
  function connectionFor(space,{timer=null,requireActiveTimer=false,windowSeconds=60}={}) {
    const stamp=Date.now(), activeFloor=new Date(stamp-windowSeconds*1000).toISOString();
    const rows=db.prepare("SELECT a.device_id AS deviceId,a.last_seen AS lastSeen FROM device_activity a JOIN grants g ON g.device_id=a.device_id AND g.user_id=a.user_id WHERE a.user_id=? AND g.revoked_at IS NULL AND g.last_seen>? AND g.created_at>?").all(space.id,new Date(stamp-30*86400000).toISOString(),new Date(stamp-90*86400000).toISOString());
    const devices=new Set();
    let lastSeenAt=null;
    for(const row of rows){
      if(!row.lastSeen)continue;
      if(!lastSeenAt||row.lastSeen>lastSeenAt)lastSeenAt=row.lastSeen;
      if(row.lastSeen>activeFloor)devices.add(row.deviceId);
    }
    const activeDevices=devices.size;
    const hasActiveTimer=!!(timer&&["running","paused"].includes(timer.status));
    let state;
    // 读取计时详情时只描述这一轮的连接；心跳/关闭上报等部门从设备视角描述连接。
    if(requireActiveTimer)state=hasActiveTimer?(activeDevices?"live":"pending"):"none";
    else state=activeDevices?"live":hasActiveTimer?"pending":"none";
    return {state,activeDevices,lastSeenAt,windowSeconds};
  }
  function touchDevice(req,stamp=now()) {
    db.prepare("UPDATE grants SET last_seen=? WHERE id=?").run(stamp,req.context.grant.id);
    db.prepare("INSERT INTO device_activity VALUES(?,?,?) ON CONFLICT(device_id,user_id) DO UPDATE SET last_seen=excluded.last_seen").run(req.context.device.id,req.context.user.id,stamp);
  }
  function listPage(req,res,next,entity) {
    try {
      const space=req.context.space, raw=req.query.limit;
      if(raw!==undefined && (typeof raw!=="string" || !/^[1-9]\d*$/.test(raw) || Number(raw)>200)) throw fail(400,"INVALID_LIMIT","每页数量须为 1 至 200");
      const limit=raw===undefined?100:Number(raw);
      let last=Number.MAX_SAFE_INTEGER;
      if(req.query.cursor!==undefined) {
        const value=req.query.cursor;
        if(typeof value!=="string"||value.length>2048)throw fail(400,"INVALID_CURSOR","列表游标无效");
        const [payload,signature,...extra]=value.split(".");
        if(!payload||!signature||extra.length)throw fail(400,"INVALID_CURSOR","列表游标无效");
        const expected=createHmac("sha256",cursorSecret).update(`list:${payload}`).digest(), supplied=Buffer.from(signature,"base64url");
        if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))throw fail(400,"INVALID_CURSOR","列表游标无效");
        let parsed;try{parsed=JSON.parse(Buffer.from(payload,"base64url").toString("utf8"));}catch{throw fail(400,"INVALID_CURSOR","列表游标无效");}
        if(parsed.spaceId!==space.id||parsed.entity!==entity||!Number.isSafeInteger(parsed.rowid)||parsed.rowid<1)throw fail(400,"INVALID_CURSOR","列表游标无效");
        if(parsed.epoch!==space.epoch)throw fail(409,"DATA_EPOCH_MISMATCH","数据已重置，请重新读取列表");
        last=parsed.rowid;
      }
      const rows=db.prepare("SELECT rowid,body FROM records WHERE space_id=? AND entity=? AND deleted=0 AND rowid<? ORDER BY rowid DESC LIMIT ?").all(space.id,entity,last,limit+1);
      const page=rows.slice(0,limit),hasMore=rows.length>limit;
      let nextCursor=null;
      if(hasMore){const payload=Buffer.from(JSON.stringify({spaceId:space.id,epoch:space.epoch,entity,rowid:page.at(-1).rowid})).toString("base64url");nextCursor=`${payload}.${createHmac("sha256",cursorSecret).update(`list:${payload}`).digest("base64url")}`;}
      res.json({data:page.map(row=>safeParse(row.body)),meta:{dataEpoch:space.epoch,nextCursor,hasMore}});
    } catch(error) { next(error); }
  }
  function write(fn) {
    return (req,res,next)=>{
      try {
        const {space}=req.context, key=req.get("Idempotency-Key");
        if(!key || key.length>200)throw fail(400,"IDEMPOTENCY_REQUIRED","缺少有效操作编号");
        const fingerprint=hash(JSON.stringify([req.method,req.originalUrl,req.get("X-Data-Epoch"),req.get("If-Match"),req.body]));
        const result=db.transaction(()=>{
          const prior=db.prepare("SELECT * FROM operations WHERE space_id=? AND operation_id=?").get(space.id,key);
          if(prior){if(prior.fingerprint!==fingerprint)throw fail(409,"IDEMPOTENCY_KEY_REUSED","操作编号已用于其他请求");if(prior.result_expired){const error=fail(410,"OPERATION_RESULT_EXPIRED","操作已执行，但原响应已过期；请重新同步核对");error.applied=true;throw error;}return {status:prior.status,body:prior.body&&safeParse(prior.body),etag:prior.etag};}
          const current=db.prepare("SELECT * FROM spaces WHERE id=?").get(space.id);
          if(req.get("X-Data-Epoch")!==current.epoch)throw fail(409,"DATA_EPOCH_MISMATCH","数据已重置，请重新同步");
          req.context.space=current;
          const out=fn(req,current);
          db.prepare("INSERT INTO operations(space_id,operation_id,fingerprint,status,body,etag,created_at) VALUES(?,?,?,?,?,?,?)").run(space.id,key,fingerprint,out.status||200,out.body===undefined?null:JSON.stringify(out.body),out.etag||null,now());
          return out;
        }).immediate();
        if(result.etag)res.set("ETag",result.etag);
        if(result.status===204)return res.status(204).end();
        res.status(result.status||200).json(result.body);
      }catch(e){next(e);}
    };
  }
  function requireMatch(req,record) {
    if(!req.get("If-Match"))throw fail(428,"VERSION_REQUIRED","请提供数据版本");
    if(!record||record.deleted)throw fail(404,"NOT_FOUND","数据不存在");
    if(req.get("If-Match")!==etag(record))throw fail(412,"RESOURCE_VERSION_MISMATCH","数据已在其他设备修改");
  }
  function validate(entity,data,space,{skipReferences=false}={}) {
    const date = (x) => x === null || x === undefined || x === "" || (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && Number.isFinite(Date.parse(`${x}T00:00:00Z`)) && new Date(`${x}T00:00:00Z`).toISOString().slice(0,10)===x);
    const timestamp = (x) => typeof x === "string" && x.length <= 100 && Number.isFinite(Date.parse(x));
    const short = (x, limit, required=false) => typeof x === "string" && x.length <= limit && (!required || !!x.trim());
    const optionalId = (x) => x === null || x === undefined || x === "" || short(x,200,true);
    const allowed = {
      projects: ["id","revision","name","description","color","icon","category","dueDate","createdAt","clientModifiedAt"],
      tasks: ["id","revision","title","description","projectId","dueDate","priority","status","estimatedMinutes","createdAt","completedAt","clientModifiedAt"],
      settings: ["id","revision","name","dailyGoal","focusMinutes","theme"],
      sessions: ["id","revision","date","minutes","taskId"],
    }[entity];
    if(allowed && (!data || typeof data!=="object" || Array.isArray(data) || Object.keys(data).some(key=>!allowed.includes(key))))throw fail(422,"VALIDATION_FAILED","包含不支持的字段");
    if(data.id!==undefined&&!short(data.id,200,true))throw fail(422,"VALIDATION_FAILED","编号无效");
    if(data.clientModifiedAt!==undefined&&!timestamp(data.clientModifiedAt))throw fail(422,"VALIDATION_FAILED","修改时间无效");
    if(entity==="projects"){
      if(!short(data.name,1000,true)||!short(data.description,100000)||!short(data.icon,1000)||!short(data.category,1000)||typeof data.color!=="string"||!/^#[0-9a-fA-F]{6}$/.test(data.color)||!date(data.dueDate)||!timestamp(data.createdAt))throw fail(422,"VALIDATION_FAILED","项目名称、颜色或日期无效");
    }
    if(entity==="tasks"){
      if(!short(data.title,1000,true)||!short(data.description,100000)||!optionalId(data.projectId)||!["todo","in-progress","done"].includes(data.status)||!["high","medium","low"].includes(data.priority)||!date(data.dueDate)||!Number.isFinite(data.estimatedMinutes)||data.estimatedMinutes<0||data.estimatedMinutes>1440||!timestamp(data.createdAt))throw fail(422,"VALIDATION_FAILED","任务字段无效");
      if(data.projectId&&!skipReferences){const p=getRecord(space,"projects",data.projectId);if(!p||p.deleted)throw fail(422,"INVALID_PROJECT","所选项目不存在");}
      if(data.status==="done"&&!timestamp(data.completedAt))throw fail(422,"VALIDATION_FAILED","已完成任务需要完成时间");
      if(data.status!=="done")data.completedAt=null;
    }
    if(entity==="settings"&&(!short(data.name,1000,true)||!["light","dark","system"].includes(data.theme)||!Number.isFinite(data.dailyGoal)||data.dailyGoal<15||data.dailyGoal>720||!Number.isFinite(data.focusMinutes)||data.focusMinutes<1||data.focusMinutes>120))throw fail(422,"VALIDATION_FAILED","偏好设置无效");
    if(entity==="sessions"&&(!date(data.date)||!data.date||!Number.isFinite(data.minutes)||data.minutes<=0||data.minutes>1440||!optionalId(data.taskId)))throw fail(422,"VALIDATION_FAILED","专注记录无效");
  }
  router.get("/sync/snapshot",authenticate,(req,res)=>{
    const space=req.context.space;
    const snapshot=db.transaction(()=>({projects:live(space,"projects"),tasks:live(space,"tasks"),sessions:live(space,"sessions"),settings:getRecord(space,"settings","settings")?.data,timer:live(space,"timers").find(x=>["running","paused"].includes(x.status))||null,cursor:String(db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE space_id=?").get(space.id).seq)}))();
    const {cursor,...data}=snapshot;const floor=db.prepare("SELECT pruned_through FROM event_retention WHERE space_id=? AND epoch=?").get(space.id,space.epoch)?.pruned_through||0;res.json({data,meta:{dataEpoch:space.epoch,dataRevision:space.revision,cursor:encodeCursor(space,Math.max(Number(cursor),floor))}});
  });
  router.get("/sync/changes",authenticate,(req,res,next)=>{try{
    const {space}=req.context, cursor=decodeCursor(space,String(req.query.cursor||"0"));
    const floor=db.prepare("SELECT pruned_through FROM event_retention WHERE space_id=? AND epoch=?").get(space.id,space.epoch)?.pruned_through||0;
    if(cursor<floor)throw fail(410,"SYNC_CURSOR_EXPIRED","同步记录已过期，请重新获取快照");
    const limit=Math.min(200,Math.max(1,Number(req.query.limit)||100));
    const rows=db.prepare("SELECT * FROM events WHERE space_id=? AND epoch=? AND seq>? ORDER BY seq LIMIT ?").all(space.id,space.epoch,cursor,limit+1), page=rows.slice(0,limit);
    res.json({data:page.map(r=>({entity:r.entity,id:r.record_id,action:r.action,revision:r.revision,data:r.body?safeParse(r.body):null,dataEpoch:r.epoch})),meta:{dataEpoch:space.epoch,nextCursor:encodeCursor(space,page.at(-1)?.seq??cursor),hasMore:rows.length>limit}});
  }catch(e){next(e);}});
  for(const entity of ["projects","tasks"]){
    router.get(`/${entity}`,authenticate,(req,res,next)=>listPage(req,res,next,entity));
    router.get(`/${entity}/:id`,authenticate,(req,res,next)=>{const r=getRecord(req.context.space,entity,req.params.id);if(!r||r.deleted)return next(fail(404,"NOT_FOUND","数据不存在"));res.set("ETag",etag(r)).json({data:r.data,meta:{dataEpoch:r.epoch}});});
    // 删除状态检查：客户端离线删除遇到 404/412 时，用明确证据区分“对象已被删除”“还在但版本变化”
    // “记录不存在”，而不是靠 404 猜。删除记录本身不物理删除，因此同代次内 deleted 标记即权威证据。
    router.get(`/${entity}/:id/deletion`,authenticate,(req,res,next)=>{
      const supplied=req.get("X-Data-Epoch");
      if(supplied!==undefined&&supplied!==req.context.space.epoch)return next(fail(410,"DATA_EPOCH_MISMATCH","数据已重置，请重新同步"));
      const r=getRecord(req.context.space,entity,req.params.id);
      if(!r)return next(fail(404,"NOT_FOUND","数据不存在"));
      res.json({data:{id:r.id,deleted:!!r.deleted,revision:r.revision},meta:{dataEpoch:req.context.space.epoch}});
    });
    router.post(`/${entity}`,authenticate,write((req,space)=>{
      const input=req.body.data||req.body, rid=input.id||id();
      if(typeof rid!=="string"||!rid||rid.length>200)throw fail(422,"VALIDATION_FAILED","编号无效");
      if(getRecord(space,entity,rid))throw fail(409,"ID_EXISTS","编号已存在");
      const defaults=entity==="tasks"?{description:"",projectId:null,dueDate:null,priority:"medium",status:"todo",estimatedMinutes:30,completedAt:null}:{description:"",icon:"book-open",category:"个人学习",dueDate:null};
      const value={...defaults,...input,createdAt:input.createdAt??now()};delete value.revision;
      validate(entity,value,space);const rec=put(space,entity,rid,value);return {status:201,body:{data:rec.data,meta:{dataEpoch:space.epoch}},etag:etag(rec)};
    }));
    router.patch(`/${entity}/:id`,authenticate,write((req,space)=>{
      const rec=getRecord(space,entity,req.params.id);requireMatch(req,rec);
      const changes=req.body.changes;if(!changes||typeof changes!=="object"||Array.isArray(changes))throw fail(422,"VALIDATION_FAILED","修改内容无效");
      const allowed=entity==="tasks"?["title","description","projectId","dueDate","priority","status","estimatedMinutes","completedAt"]:["name","description","color","icon","category","dueDate"];
      if(Object.keys(changes).some(k=>!allowed.includes(k)))throw fail(422,"VALIDATION_FAILED","存在不可修改的字段");
      const value={...rec.data,...changes,clientModifiedAt:req.body.clientModifiedAt||now()};validate(entity,value,space);
      const updated=put(space,entity,rec.id,value);return {body:{data:updated.data,meta:{dataEpoch:space.epoch}},etag:etag(updated)};
    }));
    router.delete(`/${entity}/:id`,authenticate,write((req,space)=>{
      const rec=getRecord(space,entity,req.params.id);requireMatch(req,rec);
      const other=entity==="projects"?"tasks":"sessions", field=entity==="projects"?"projectId":"taskId";
      for(const item of live(space,other).filter(x=>x[field]===rec.id))put(space,other,item.id,{...item,[field]:null});
      put(space,entity,rec.id,rec.data,true);return {status:204};
    }));
  }
  router.get("/settings",authenticate,(req,res)=>{const r=getRecord(req.context.space,"settings","settings");res.set("ETag",etag(r)).json({data:r.data,meta:{dataEpoch:r.epoch}});});
  router.patch("/settings",authenticate,write((req,space)=>{const r=getRecord(space,"settings","settings");requireMatch(req,r);const changes=req.body.changes;if(!changes||typeof changes!=="object"||Array.isArray(changes)||Object.keys(changes).some(k=>!["name","dailyGoal","focusMinutes","theme"].includes(k)))throw fail(422,"VALIDATION_FAILED","设置字段无效");const v={...r.data,...changes};validate("settings",v,space);const rec=put(space,"settings","settings",v);return {body:{data:rec.data,meta:{dataEpoch:space.epoch}},etag:etag(rec)};}));
  router.get("/focus-sessions",authenticate,(req,res,next)=>listPage(req,res,next,"sessions"));
  router.get("/focus-timers/current",authenticate,(req,res)=>{
    const {space}=req.context, timer=activeTimerIn(space);
    // pending 只是连接状态：读取当前计时不会暂停、结束计时，也不会写专注记录（FR-TIMER-18）。
    const connection=connectionFor(space,{timer,requireActiveTimer:true});
    if(timer)res.set("ETag",etag({entity:"timers",id:timer.id,epoch:space.epoch,revision:timer.revision}));
    res.json({data:timer,meta:{dataEpoch:space.epoch,dataRevision:space.revision,connection}});
  });
  function localDateInZone(timeZone,timestamp) {
    try {
      const parts=new Intl.DateTimeFormat("en-CA",{timeZone:timeZone||"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(timestamp));
      const part=(type)=>parts.find((item)=>item.type===type).value;
      return `${part("year")}-${part("month")}-${part("day")}`;
    } catch { throw fail(422,"VALIDATION_FAILED","时区无效"); }
  }
  function roundConflictCandidates(space,conflict) {
    return safeParse(conflict.candidates).map((candidate)=>{
      const record=getRecord(space,"timers",candidate.round?.id);
      const current=record&&!record.deleted?record:null;
      return {id:candidate.id,deviceId:candidate.deviceId||null,clientModifiedAt:candidate.clientModifiedAt||null,receivedAt:candidate.receivedAt||null,revision:current?current.revision:(Number.isInteger(candidate.revision)?candidate.revision:0),round:current?current.data:candidate.round};
    });
  }
  function roundConflictView(space,conflict) {
    const resolvedAt=conflict.resolved_at||null;
    return {id:conflict.id,state:conflict.state,revision:conflict.revision,candidates:roundConflictCandidates(space,conflict),createdAt:conflict.created_at,resolvedAt,selectedCandidate:conflict.selected_candidate||null,expiresAt:resolvedAt?new Date(Date.parse(resolvedAt)+30*86400000).toISOString():null};
  }
  function writeRoundSession(space,round,elapsedSeconds,endedAt) {
    const sessionId=round.sessionId||round.id, existing=getRecord(space,"sessions",sessionId);
    // 同一轮只记一条专注记录：已有记录（含已删除的编号）时不重复写入或覆盖。
    if(existing)return existing.deleted?null:existing.data;
    const task=round.taskId?getRecord(space,"tasks",round.taskId):null;
    return put(space,"sessions",sessionId,{date:localDateInZone(round.timeZone,endedAt),minutes:elapsedSeconds/60,taskId:task&&!task.deleted?task.id:null}).data;
  }
  function settleLosingRound(space,candidate,settledAt) {
    const round={...candidate.round}, existing=getRecord(space,"timers",round.id);
    const terminal=["completed","ended","cancelled"].includes(round.status);
    let status=round.status, remaining=Number.isInteger(round.remainingSeconds)?round.remainingSeconds:round.durationSeconds, endedAt=null;
    if(!terminal){
      endedAt=settledAt;
      if(round.status==="running"){const deadline=Date.parse(round.deadlineAt);if(Number.isFinite(deadline))remaining=Math.min(round.durationSeconds,Math.max(0,Math.ceil((deadline-Date.parse(settledAt))/1000)));}
      status=round.durationSeconds-remaining>0?"ended":"cancelled";
    } else {
      if(round.status==="completed")remaining=0;
      endedAt=typeof round.endedAt==="string"&&Number.isFinite(Date.parse(round.endedAt))?round.endedAt:settledAt;
    }
    const elapsedSeconds=Math.max(0,round.durationSeconds-remaining);
    const session=elapsedSeconds>0?writeRoundSession(space,round,elapsedSeconds,endedAt||settledAt):null;
    const base=existing&&!existing.deleted?existing.data:round;
    const value={...base,status,remainingSeconds:remaining,deadlineAt:null,endedAt:endedAt||settledAt};
    if(["status","remainingSeconds","deadlineAt","endedAt"].some((key)=>(base[key]??null)!==(value[key]??null)))return {round:put(space,"timers",round.id,value).data,session};
    return {round:base,session};
  }
  function newTimerValue(space,user,v) {
    if(!v||typeof v!=="object"||Array.isArray(v)||Object.keys(v).some(k=>!["id","sessionId","taskId","status","durationSeconds","remainingSeconds","deadlineAt","timeZone","createdAt"].includes(k)))throw fail(422,"VALIDATION_FAILED","计时字段无效");
    const validId=x=>typeof x==="string"&&x.length>0&&x.length<=200;
    if((v.id!==undefined&&!validId(v.id))||(v.sessionId!==undefined&&!validId(v.sessionId))||(v.taskId!==undefined&&v.taskId!==null&&v.taskId!==""&&!validId(v.taskId)))throw fail(422,"VALIDATION_FAILED","计时编号无效");
    if(v.createdAt!==undefined&&(typeof v.createdAt!=="string"||v.createdAt.length>100||!Number.isFinite(Date.parse(v.createdAt))))throw fail(422,"VALIDATION_FAILED","创建时间无效");
    if(v.deadlineAt!==undefined&&v.deadlineAt!==null&&(typeof v.deadlineAt!=="string"||v.deadlineAt.length>100||!Number.isFinite(Date.parse(v.deadlineAt))))throw fail(422,"VALIDATION_FAILED","截止时间无效");
    if(v.timeZone!==undefined){if(typeof v.timeZone!=="string"||v.timeZone.length>100)throw fail(422,"VALIDATION_FAILED","时区无效");try{new Intl.DateTimeFormat("en",{timeZone:v.timeZone});}catch{throw fail(422,"VALIDATION_FAILED","时区无效");}}
    const rid=v.id||id();
    if(getRecord(space,"timers",rid))throw fail(409,"ID_EXISTS","计时编号已存在");
    if(!Number.isInteger(v.durationSeconds)||v.durationSeconds<60||v.durationSeconds>7200)throw fail(422,"VALIDATION_FAILED","专注时长无效");
    if(v.taskId){const t=getRecord(space,"tasks",v.taskId);if(!t||t.deleted)throw fail(422,"INVALID_TASK","所选任务不存在");}
    const remaining=v.remainingSeconds??v.durationSeconds;
    if(!Number.isInteger(remaining)||remaining<0||remaining>v.durationSeconds)throw fail(422,"VALIDATION_FAILED","剩余时长无效");
    const value={sessionId:v.sessionId||rid,taskId:v.taskId||null,status:v.status||"running",durationSeconds:v.durationSeconds,remainingSeconds:remaining,deadlineAt:v.deadlineAt||new Date(Date.now()+remaining*1000).toISOString(),timeZone:v.timeZone||user.timezone,createdAt:v.createdAt||now()};
    if(getRecord(space,"sessions",value.sessionId)||db.prepare("SELECT body FROM records WHERE space_id=? AND entity='timers'").all(space.id).some(row=>safeParse(row.body).sessionId===value.sessionId))throw fail(409,"SESSION_ID_EXISTS","该专注记录编号已被使用");
    if(!["running","paused"].includes(value.status)|| (value.status==="running"&&!Number.isFinite(Date.parse(value.deadlineAt))))throw fail(422,"VALIDATION_FAILED","计时状态无效");
    if(value.status==="paused")value.deadlineAt=null;
    return {rid,value};
  }
  router.post("/focus-timers/round-conflicts",authenticate,write((req,space)=>{
    const input=req.body?.data||req.body;
    if(!input||typeof input!=="object"||Array.isArray(input))throw fail(422,"VALIDATION_FAILED","计时候选无效");
    if(Object.keys(input).some(k=>!["id","sessionId","taskId","status","durationSeconds","remainingSeconds","deadlineAt","timeZone","createdAt","clientModifiedAt","deviceId"].includes(k)))throw fail(422,"VALIDATION_FAILED","计时字段无效");
    if(input.clientModifiedAt!==undefined&&(typeof input.clientModifiedAt!=="string"||input.clientModifiedAt.length>100||!Number.isFinite(Date.parse(input.clientModifiedAt))))throw fail(422,"VALIDATION_FAILED","修改时间无效");
    if(input.deviceId!==undefined&&(typeof input.deviceId!=="string"||input.deviceId.length>200))throw fail(422,"VALIDATION_FAILED","设备标识无效");
    const timers=live(space,"timers");
    const existing=timers.find(t=>(input.id&&t.id===input.id)||(input.sessionId&&t.sessionId===input.sessionId));
    if(existing)return {body:{data:{state:"existing",timer:existing,revision:existing.revision,conflictId:null},meta:{dataEpoch:space.epoch}}};
    const {clientModifiedAt,deviceId,...roundInput}=input;
    const {rid,value}=newTimerValue(space,req.context.user,roundInput);
    const round={...value,id:rid};
    const row=db.prepare("SELECT * FROM timer_conflicts WHERE space_id=? AND epoch=? AND state='open'").get(space.id,space.epoch);
    if(row){
      const candidates=safeParse(row.candidates);
      const duplicate=candidates.find(c=>c.round?.sessionId===round.sessionId||c.round?.id===rid);
      if(duplicate)return {body:{data:{state:"existing",timer:null,conflictId:row.id,revision:row.revision,candidates:roundConflictCandidates(space,row)},meta:{dataEpoch:space.epoch}}};
      candidates.push({id:id(),deviceId:deviceId||null,clientModifiedAt:clientModifiedAt||now(),receivedAt:now(),revision:0,round});
      const revision=row.revision+1;
      db.prepare("UPDATE timer_conflicts SET candidates=?,revision=? WHERE id=?").run(JSON.stringify(candidates),revision,row.id);
      event(space,"timer-conflicts",row.id,"upsert",revision,{id:row.id,state:"open",revision,selectedCandidate:null,resolvedAt:null});
      return {status:201,body:{data:roundConflictView(space,{...row,candidates:JSON.stringify(candidates),revision}),meta:{dataEpoch:space.epoch}}};
    }
    const active=timers.find(t=>["running","paused"].includes(t.status));
    if(!active){const rec=put(space,"timers",rid,value);return {status:201,body:{data:{state:"created",timer:rec.data,revision:rec.revision},meta:{dataEpoch:space.epoch}}}};
    const conflictId=id(),stamp=now();
    const candidates=[{id:"server",deviceId:null,clientModifiedAt:active.clientModifiedAt||active.createdAt||null,receivedAt:stamp,revision:active.revision,round:active},{id:id(),deviceId:deviceId||null,clientModifiedAt:clientModifiedAt||stamp,receivedAt:stamp,revision:0,round}];
    db.prepare("INSERT INTO timer_conflicts(id,space_id,epoch,revision,state,candidates,created_at) VALUES(?,?,?,?,?,?,?)").run(conflictId,space.id,space.epoch,1,"open",JSON.stringify(candidates),stamp);
    event(space,"timer-conflicts",conflictId,"upsert",1,{id:conflictId,state:"open",revision:1,selectedCandidate:null,resolvedAt:null});
    return {status:201,body:{data:roundConflictView(space,db.prepare("SELECT * FROM timer_conflicts WHERE id=?").get(conflictId)),meta:{dataEpoch:space.epoch}}};
  }));
  router.get("/focus-timers/round-conflicts",authenticate,(req,res)=>{
    const {space}=req.context,floor=new Date(Date.now()-30*86400000).toISOString();
    const rows=db.prepare("SELECT * FROM timer_conflicts WHERE space_id=? AND epoch=? AND (state='open' OR (state='resolved' AND resolved_at>?)) ORDER BY rowid DESC").all(space.id,space.epoch,floor);
    res.json({data:rows.map((row)=>roundConflictView(space,row)),meta:{dataEpoch:space.epoch}});
  });
  router.get("/focus-timers/round-conflicts/:id",authenticate,(req,res,next)=>{
    try {
      const {space}=req.context,row=db.prepare("SELECT * FROM timer_conflicts WHERE id=? AND space_id=? AND epoch=?").get(req.params.id,space.id,space.epoch);
      if(!row)throw fail(404,"NOT_FOUND","计时冲突不存在");
      if(row.state==="expired"||(row.state==="resolved"&&Date.parse(row.resolved_at)+30*86400000<=Date.now()))throw fail(410,"CANDIDATE_EXPIRED","计时冲突候选已过期");
      res.json({data:roundConflictView(space,row),meta:{dataEpoch:space.epoch}});
    } catch(e) { next(e); }
  });
  router.post("/focus-timers/round-conflicts/:id/resolve",authenticate,write((req,space)=>{
    const conflict=db.prepare("SELECT * FROM timer_conflicts WHERE id=? AND space_id=? AND epoch=?").get(req.params.id,space.id,space.epoch);
    if(!conflict)throw fail(404,"NOT_FOUND","计时冲突不存在");
    if(conflict.state==="expired"||(conflict.state==="resolved"&&Date.parse(conflict.resolved_at)+30*86400000<=Date.now()))throw fail(410,"CANDIDATE_EXPIRED","计时冲突候选已过期");
    if(conflict.state!=="open")throw fail(409,"CONFLICT_ALREADY_RESOLVED","计时冲突已处理");
    if(!Number.isInteger(req.body?.baseConflictRevision)||conflict.revision!==req.body.baseConflictRevision)throw fail(409,"CONFLICT_STATE_CHANGED","计时冲突已变化，请重新选择");
    const view=roundConflictView(space,conflict),baseRounds=req.body?.baseRounds;
    if(!baseRounds||typeof baseRounds!=="object"||Array.isArray(baseRounds))throw fail(422,"VALIDATION_FAILED","计时段版本无效");
    if(Object.keys(baseRounds).some((key)=>!view.candidates.some((candidate)=>candidate.id===key)))throw fail(422,"VALIDATION_FAILED","计时段版本无效");
    for(const candidate of view.candidates)if(!Number.isInteger(baseRounds[candidate.id])||baseRounds[candidate.id]!==candidate.revision)throw fail(409,"CONFLICT_STATE_CHANGED","计时段已变化，请重新选择");
    const winner=view.candidates.find((candidate)=>candidate.id===req.body.selectedCandidateId);
    if(!winner)throw fail(422,"VALIDATION_FAILED","所选计时轮次不存在");
    if(!["running","paused"].includes(winner.round.status))throw fail(422,"WINNER_TIMER_FINISHED","所选计时轮次已经结束，请选择仍在进行的一轮");
    const settledAt=now(),losers=[],sessions=[];
    for(const candidate of view.candidates){
      if(candidate.id===winner.id)continue;
      const settled=settleLosingRound(space,candidate,settledAt);
      losers.push(settled.round);
      if(settled.session&&!sessions.some((session)=>session.id===settled.session.id))sessions.push(settled.session);
    }
    if(live(space,"timers").some((timer)=>["running","paused"].includes(timer.status)&&timer.id!==winner.round.id))throw fail(409,"ACTIVE_TIMER_EXISTS","已有其他计时轮次进行中，请重新选择");
    const existingWinner=getRecord(space,"timers",winner.round.id);
    const winnerValue={...winner.round,deadlineAt:winner.round.status==="running"?winner.round.deadlineAt:null};
    delete winnerValue.endedAt;
    // 胜者本来就是服务器活动轮时保持原样，避免无意义的版本推进影响其他设备的 If-Match。
    const savedWinner=existingWinner&&!existingWinner.deleted&&JSON.stringify(existingWinner.data)===JSON.stringify(winnerValue)?existingWinner.data:put(space,"timers",winner.round.id,winnerValue).data;
    const revision=conflict.revision+1,refreshed=roundConflictCandidates(space,conflict);
    db.prepare("UPDATE timer_conflicts SET state='resolved',selected_candidate=?,resolved_at=?,revision=?,candidates=? WHERE id=?").run(winner.id,settledAt,revision,JSON.stringify(refreshed),conflict.id);
    event(space,"timer-conflicts",conflict.id,"upsert",revision,{id:conflict.id,state:"resolved",revision,selectedCandidate:winner.id,resolvedAt:settledAt});
    return {body:{data:{winner:savedWinner,loser:losers[0]||null,losers,session:sessions[0]||null,sessions,conflict:{id:conflict.id,state:"resolved",revision,selectedCandidate:winner.id,resolvedAt:settledAt,expiresAt:new Date(Date.parse(settledAt)+30*86400000).toISOString()}},meta:{dataEpoch:space.epoch}}};
  }));
  router.get("/focus-timers/:id",authenticate,(req,res,next)=>{const r=getRecord(req.context.space,"timers",req.params.id);if(!r||r.deleted)return next(fail(404,"NOT_FOUND","计时不存在"));res.set("ETag",etag(r)).json({data:r.data,meta:{dataEpoch:r.epoch,connection:connectionFor(req.context.space,{timer:r.data,requireActiveTimer:true})}});});
  router.post("/focus-timers",authenticate,write((req,space)=>{
    const active=live(space,"timers").find(t=>["running","paused"].includes(t.status));
    if(active){const error=fail(409,"ACTIVE_TIMER_EXISTS","已有一轮专注正在进行");error.active={...active,dataEpoch:space.epoch};error.hint={method:"POST",endpoint:"/focus-timers/round-conflicts"};throw error;}
    const {rid,value}=newTimerValue(space,req.context.user,req.body.data||req.body);
    const rec=put(space,"timers",rid,value);return {status:201,body:{data:rec.data,meta:{dataEpoch:space.epoch}},etag:etag(rec)};
  }));
  function finishTimer(space,rec,occurredAt,remaining=0) {
    const time=occurredAt||rec.data.deadlineAt||now();
    if(!Number.isFinite(Date.parse(time)))throw fail(422,"VALIDATION_FAILED","完成时间无效");
    const actual=Math.max(0,rec.data.durationSeconds-remaining);
    let session=null;
    if(actual>0){
      const sid=rec.data.sessionId||rec.id, previous=getRecord(space,"sessions",sid);
      if(previous&&!previous.deleted)session=previous.data;
      else {
        let date;
        try { const parts=new Intl.DateTimeFormat("en-CA",{timeZone:rec.data.timeZone||"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(time));const part=(type)=>parts.find(p=>p.type===type).value;date=`${part("year")}-${part("month")}-${part("day")}`; }
        catch {throw fail(422,"VALIDATION_FAILED","时区无效");}
        const task=rec.data.taskId?getRecord(space,"tasks",rec.data.taskId):null;
        session=put(space,"sessions",sid,{date,minutes:actual/60,taskId:task&&!task.deleted?task.id:null}).data;
      }
    }
    const updated=put(space,"timers",rec.id,{...rec.data,status:remaining>0?"ended":"completed",remainingSeconds:remaining,deadlineAt:null,endedAt:time});
    return {updated,session};
  }
  function reconcileTimerCandidate(space,current,candidate) {
    if(candidate.deleted||!candidate.data||typeof candidate.data!=="object")throw fail(422,"INVALID_TIMER_CANDIDATE","计时候选无效");
    const src=candidate.data, original=current.data;
    if(src.sessionId!==original.sessionId||src.durationSeconds!==original.durationSeconds||src.timeZone!==original.timeZone)throw fail(422,"INVALID_TIMER_CANDIDATE","计时编号、时长或时区不能改变");
    if(!["running","paused","completed","ended","cancelled"].includes(src.status)||!Number.isInteger(src.remainingSeconds)||src.remainingSeconds<0||src.remainingSeconds>original.durationSeconds)throw fail(422,"INVALID_TIMER_CANDIDATE","计时状态或剩余时长无效");
    if(src.status==="completed"&&src.remainingSeconds!==0)throw fail(422,"INVALID_TIMER_CANDIDATE","完成的计时不能有剩余时长");
    if(src.status==="ended"&&src.remainingSeconds===0)throw fail(422,"INVALID_TIMER_CANDIDATE","提前结束需要剩余时长");
    if(src.status==="running"&&!Number.isFinite(Date.parse(src.deadlineAt)))throw fail(422,"INVALID_TIMER_CANDIDATE","计时截止时间无效");
    if(["running","paused"].includes(src.status)&&live(space,"timers").some(t=>t.id!==current.id&&["running","paused"].includes(t.status)))throw fail(409,"ACTIVE_TIMER_EXISTS","已有新的专注进行中，无法恢复旧计时");
    const task=src.taskId?getRecord(space,"tasks",src.taskId):null;
    if(src.taskId&&(!task||task.deleted))throw fail(422,"INVALID_TASK","计时关联的任务不存在");
    const value={...original,status:src.status,remainingSeconds:src.remainingSeconds,deadlineAt:src.status==="running"?src.deadlineAt:null,taskId:src.taskId||null};
    const sid=original.sessionId||current.id, existing=getRecord(space,"sessions",sid);
    if(["completed","ended"].includes(src.status)) {
      const end=src.endedAt||src.completedAt;
      if(!Number.isFinite(Date.parse(end)))throw fail(422,"INVALID_TIMER_CANDIDATE","结束时间无效");
      value.endedAt=end;
      const seconds=original.durationSeconds-src.remainingSeconds;
      if(seconds>0){
        let date;try{const parts=new Intl.DateTimeFormat("en-CA",{timeZone:original.timeZone||"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(end));const part=(type)=>parts.find(p=>p.type===type).value;date=`${part("year")}-${part("month")}-${part("day")}`;}catch{throw fail(422,"INVALID_TIMER_CANDIDATE","时区无效");}
        put(space,"sessions",sid,{date,minutes:seconds/60,taskId:task?.id||null});
      }else if(existing&&!existing.deleted)put(space,"sessions",sid,existing.data,true);
    } else {
      delete value.endedAt;
      if(existing&&!existing.deleted)put(space,"sessions",sid,existing.data,true);
    }
    return put(space,"timers",current.id,value);
  }
  function processDeparture(space,deviceId,input,{allowStale=false}={}) {
    const active=activeTimerIn(space);
    if(!active)return {timerOutcome:"none"};
    const timerId=input.timerId;
    if(typeof timerId!=="string"||!timerId)return {timerOutcome:"pending"};
    // 首次退出必须带有效的本地版本；重试沿用的是当时保存的请求，版本可能已经过期，
    // 因此只要求轮次与数据代次一致（allowStale 由 /auth/logout-operations/:grantId/retry 专门使用）。
    if(!allowStale&&(!Number.isInteger(input.baseRevision)||input.baseRevision<1))return {timerOutcome:"pending"};
    const eventTime=input.clientOccurredAt||now();
    // 退出重试使用当时保存的关闭时刻，因此允许较旧的 clientOccurredAt；仍要求时间本身有效。
    if(timerId!==active.id||!Number.isFinite(Date.parse(eventTime)))return {timerOutcome:"pending",timerId};
    if(!allowStale&&(Date.now()-Date.parse(eventTime)>60000||Date.parse(eventTime)>Date.now()+60000))return {timerOutcome:"pending",timerId};
    // 同轮次的版本可能已被其它设备推进；重试不再要求 baseRevision 相等，只按当前活动轮次结算。
    if(!allowStale&&input.baseRevision!==active.revision)return {timerOutcome:"pending",timerId};
    if(input.dataEpoch&&input.dataEpoch!==space.epoch)return {timerOutcome:"pending",timerId};
    const other=db.prepare("SELECT 1 FROM grants g JOIN device_activity a ON a.device_id=g.device_id AND a.user_id=g.user_id WHERE g.user_id=? AND g.device_id<>? AND g.revoked_at IS NULL AND a.last_seen>? AND g.last_seen>? AND g.created_at>? LIMIT 1").get(space.id,deviceId,new Date(Date.now()-60000).toISOString(),new Date(Date.now()-30*86400000).toISOString(),new Date(Date.now()-90*86400000).toISOString());
    if(other)return {timerOutcome:"continued",timerId};
    const rec=getRecord(space,"timers",timerId);
    const remaining=remainingSecondsAt(rec.data,Date.parse(eventTime));
    const {updated,session}=finishTimer(space,rec,eventTime,remaining);
    return {timerOutcome:"ended",timerId,timer:updated.data,session};
  }
  // 心跳是自然幂等的在线信号：刷新授权与设备活动，不改变计时状态，也不需要 Idempotency-Key。
  router.post("/focus-timers/:id/heartbeats",authenticate,(req,res,next)=>{
    try {
      const {space}=req.context, supplied=req.get("X-Data-Epoch");
      if(supplied!==undefined&&supplied!==space.epoch)throw fail(410,"DATA_EPOCH_MISMATCH","数据已重置，请重新同步");
      const rec=getRecord(space,"timers",req.params.id);
      if(!rec||rec.deleted)throw fail(404,"NOT_FOUND","计时不存在");
      db.transaction(()=>touchDevice(req)).immediate();
      res.json({data:{timerId:rec.id,timer:rec.data,connection:connectionFor(space,{timer:rec.data})}});
    } catch(e) { next(e); }
  });
  router.post("/focus-timers/:id/device-departures",authenticate,write((req,space)=>{
    const reason=req.body?.reason;
    if(reason!==undefined&&!["app-close","logout","unknown"].includes(reason))throw fail(422,"VALIDATION_FAILED","关闭原因无效");
    // 只清除本设备的活动信号，不撤销授权、不影响其它设备（FR-TIMER-15/16）。
    db.prepare("DELETE FROM device_activity WHERE device_id=? AND user_id=?").run(req.context.device.id,req.context.user.id);
    const result=processDeparture(space,req.context.device.id,{...req.body,timerId:req.params.id});
    return {body:{data:{...result,connection:connectionFor(space,{timer:activeTimerIn(space)})},meta:{dataEpoch:space.epoch}}};
  }));
  const reconciliationStatuses=["running","paused","completed","ended","cancelled"];
  // 重连核对：按 sessionId 定位服务器轮次；所有分支都不覆盖服务器终态，重复核对不重复记账。
  router.post("/focus-timers/:id/reconciliations",authenticate,write((req,space)=>{
    const body=req.body||{}, sessionId=body.sessionId, observed=body.observed;
    if(typeof sessionId!=="string"||!sessionId||sessionId.length>200)throw fail(422,"VALIDATION_FAILED","计时编号无效");
    if(!observed||typeof observed!=="object"||Array.isArray(observed))throw fail(422,"VALIDATION_FAILED","本机计时状态无效");
    if(!reconciliationStatuses.includes(observed.status))throw fail(422,"VALIDATION_FAILED","本机计时状态无效");
    if(typeof observed.remainingSeconds!=="number"||!Number.isFinite(observed.remainingSeconds))throw fail(422,"VALIDATION_FAILED","剩余时长无效");
    if(typeof observed.occurredAt!=="string"||!Number.isFinite(Date.parse(observed.occurredAt)))throw fail(422,"VALIDATION_FAILED","核对时间无效");
    if(observed.endedAt!==undefined&&observed.endedAt!==null&&(typeof observed.endedAt!=="string"||!Number.isFinite(Date.parse(observed.endedAt))))throw fail(422,"VALIDATION_FAILED","结束时间无效");
    if(body.deviceId!==undefined&&(typeof body.deviceId!=="string"||body.deviceId.length>200))throw fail(422,"VALIDATION_FAILED","设备标识无效");
    const timers=live(space,"timers"), match=timers.find((timer)=>timer.sessionId===sessionId||timer.id===sessionId);
    if(!match)throw fail(404,"TIMER_NOT_FOUND","计时不存在");
    touchDevice(req);
    const rec=getRecord(space,"timers",match.id), server=rec.data, sessionKey=server.sessionId||server.id;
    const existing=getRecord(space,"sessions",sessionKey);
    let session=existing&&!existing.deleted?existing.data:null;
    const connection=()=>connectionFor(space,{timer:getRecord(space,"timers",server.id)?.data||server});
    if(["completed","ended","cancelled"].includes(server.status))return {body:{data:{outcome:"server_finished",timer:server,session,connection:connection()}}};
    const clientTerminal=["completed","ended","cancelled"].includes(observed.status);
    if(!clientTerminal){
      // 对照服务器当前时刻的权威剩余时长，而不是创建时的 remainingSeconds 快照；
      // 否则任意超过 5 秒的离线都会在每次回到前台时重复判定为 needs_decision。
      const observedRemaining=Math.min(server.durationSeconds,Math.max(0,Math.round(observed.remainingSeconds)));
      const outcome=Math.abs(observedRemaining-remainingSecondsAt(server))<=5?"in_sync":"needs_decision";
      return {body:{data:{outcome,timer:server,session,connection:connection()}}};
    }
    const occurredAt=new Date(observed.occurredAt).toISOString();
    const endedAt=observed.endedAt?new Date(observed.endedAt).toISOString():occurredAt;
    let status=observed.status, remaining=observed.status==="completed"?0:Math.min(server.durationSeconds,Math.max(0,Math.round(observed.remainingSeconds)));
    if(status!=="cancelled"){
      if(status==="ended"&&remaining===0)status="completed";
      const elapsed=server.durationSeconds-remaining;
      if(elapsed<=0){status="cancelled";remaining=server.remainingSeconds;}
      else if(!session){
        const task=server.taskId?getRecord(space,"tasks",server.taskId):null;
        session=put(space,"sessions",sessionKey,{date:localDateInZone(server.timeZone,endedAt),minutes:elapsed/60,taskId:task&&!task.deleted?task.id:null}).data;
      }
    } else {
      remaining=server.remainingSeconds;
    }
    const value={...server,status,remainingSeconds:remaining,deadlineAt:null};
    if(status==="cancelled")delete value.endedAt; else value.endedAt=endedAt;
    const updated=put(space,"timers",server.id,value);
    return {body:{data:{outcome:"applied",timer:updated.data,session,connection:connection()}}};
  }));
  router.patch("/focus-timers/:id",authenticate,write((req,space)=>{
    const r=getRecord(space,"timers",req.params.id);requireMatch(req,r);
    if(!req.body||typeof req.body!=="object"||Array.isArray(req.body)||Object.keys(req.body).some(k=>!["action","remainingSeconds","deadlineAt","clientOccurredAt"].includes(k)))throw fail(422,"VALIDATION_FAILED","计时字段无效");
    for(const key of ["deadlineAt","clientOccurredAt"])if(req.body[key]!==undefined&&req.body[key]!==null&&(typeof req.body[key]!=="string"||req.body[key].length>100||!Number.isFinite(Date.parse(req.body[key]))))throw fail(422,"VALIDATION_FAILED","计时时间无效");
    if(!["running","paused"].includes(r.data.status))throw fail(409,"TIMER_FINISHED","计时已结束");
    const action=req.body.action, remaining=req.body.remainingSeconds??r.data.remainingSeconds;
    if(!Number.isInteger(remaining)||remaining<0||remaining>r.data.durationSeconds)throw fail(422,"VALIDATION_FAILED","剩余时长无效");
    if(action==="complete"||action==="finish"){
      const {updated,session}=finishTimer(space,r,req.body.clientOccurredAt,action==="complete"?0:remaining);
      return {body:{data:updated.data,session,meta:{dataEpoch:space.epoch}},etag:etag(updated)};
    }
    let value={...r.data};
    if(action==="pause"&&r.data.status==="running")value={...value,status:"paused",remainingSeconds:remaining,deadlineAt:null};
    else if(action==="resume"&&r.data.status==="paused"){
      if(!Number.isFinite(Date.parse(req.body.deadlineAt)))throw fail(422,"VALIDATION_FAILED","截止时间无效");
      value={...value,status:"running",deadlineAt:req.body.deadlineAt};
    } else if(action==="cancel")value={...value,status:"cancelled",deadlineAt:null};
    else throw fail(409,"INVALID_TIMER_TRANSITION","计时状态无法执行该操作");
    const updated=put(space,"timers",r.id,value);return {body:{data:updated.data,meta:{dataEpoch:space.epoch}},etag:etag(updated)};
  }));
  router.get("/sync/conflicts",authenticate,(req,res)=>{
    const rows=db.prepare("SELECT * FROM conflicts WHERE space_id=? AND epoch=? AND (state='open' OR (state='resolved' AND resolved_at>?)) ORDER BY rowid DESC").all(req.context.space.id,req.context.space.epoch,new Date(Date.now()-30*86400000).toISOString());
    res.json({data:rows.map(c=>({id:c.id,entity:c.entity,entityId:c.record_id,revision:c.revision,state:c.state,candidates:safeParse(c.candidates),resolvedAt:c.resolved_at}))});
  });
  router.get("/sync/conflicts/:id",authenticate,(req,res,next)=>{
    const c=db.prepare("SELECT * FROM conflicts WHERE id=? AND space_id=? AND epoch=?").get(req.params.id,req.context.space.id,req.context.space.epoch);
    if(!c)return next(fail(404,"NOT_FOUND","冲突不存在"));
    if(c.state==="expired"||(c.state==="resolved"&&Date.parse(c.resolved_at)+30*86400000<=Date.now()))return next(fail(410,"CANDIDATE_EXPIRED","候选已过期"));
    const r=getRecord(req.context.space,c.entity,c.record_id);
    const candidates=safeParse(c.candidates).map(candidate=>c.state==="open"&&candidate.id==="server"&&r?{...candidate,data:r.data,revision:r.revision,deleted:!!r.deleted,clientModifiedAt:r.data.clientModifiedAt||null}:candidate).filter(candidate=>c.state!=="resolved"||candidate.id!==c.selected_candidate).sort((a,b)=>(Date.parse(b.clientModifiedAt)||0)-(Date.parse(a.clientModifiedAt)||0)||String(a.id).localeCompare(String(b.id)));
    res.json({data:{id:c.id,entity:c.entity,entityId:c.record_id,revision:c.revision,state:c.state,candidates,resolvedAt:c.resolved_at,expiresAt:c.resolved_at?new Date(Date.parse(c.resolved_at)+30*86400000).toISOString():null,current:r?{data:r.data,revision:r.revision,deleted:!!r.deleted}:null}});
  });
  router.post("/sync/conflicts",authenticate,write((req,space)=>{
    const {entity,entityId,candidate,clientModifiedAt,deviceId}=req.body;
    // 删除候选只在任务和项目上成立：本机意图是“删掉这个对象”，没有可合并的字段内容。
    if(req.body.deleted!==undefined&&typeof req.body.deleted!=="boolean")throw fail(422,"VALIDATION_FAILED","删除标记无效");
    const deleted=req.body.deleted===true;
    if(deleted&&!["projects","tasks"].includes(entity))throw fail(422,"VALIDATION_FAILED","只有任务和项目支持删除候选");
    const candidateOk=deleted?candidate===undefined||candidate===null||(typeof candidate==="object"&&!Array.isArray(candidate)):!!candidate&&typeof candidate==="object"&&!Array.isArray(candidate);
    if(!["projects","tasks","settings","timers"].includes(entity)||typeof entityId!=="string"||!entityId||entityId.length>200||!candidateOk||JSON.stringify(candidate??{}).length>200000||(clientModifiedAt!==undefined&&(typeof clientModifiedAt!=="string"||clientModifiedAt.length>100||!Number.isFinite(Date.parse(clientModifiedAt))))||(deviceId!==undefined&&(typeof deviceId!=="string"||deviceId.length>200)))throw fail(422,"VALIDATION_FAILED","冲突候选无效");
    // 删除候选携带着客户端最后一次看到的内容，仅用于展示名称，不做完整字段校验；普通候选保持原校验。
    if(!deleted&&entity!=="timers")validate(entity,{...candidate},space,{skipReferences:true});
    const current=getRecord(space,entity,entityId);if(!current)throw fail(404,"NOT_FOUND","目标不存在");
    const candidateId=id(),existing=db.prepare("SELECT * FROM conflicts WHERE space_id=? AND epoch=? AND entity=? AND record_id=? AND state='open'").get(space.id,space.epoch,entity,entityId);
    const candidates=existing?safeParse(existing.candidates):[{id:"server",data:current.data,revision:current.revision,deleted:!!current.deleted,clientModifiedAt:current.data.clientModifiedAt||null}];
    candidates.push({id:candidateId,data:deleted?(candidate||{}):candidate,deleted:deleted,clientModifiedAt:clientModifiedAt||now(),deviceId:deviceId||null});
    const cid=existing?.id||id(), revision=(existing?.revision||0)+1;
    if(existing)db.prepare("UPDATE conflicts SET candidates=?,revision=? WHERE id=?").run(JSON.stringify(candidates),revision,cid);
    else db.prepare("INSERT INTO conflicts(id,space_id,epoch,entity,record_id,revision,candidates) VALUES(?,?,?,?,?,?,?)").run(cid,space.id,space.epoch,entity,entityId,revision,JSON.stringify(candidates));
    const data={id:cid,entity,entityId,revision,state:"open",candidates};event(space,"conflicts",cid,"upsert",revision,data);
    return {status:201,body:{data,meta:{dataEpoch:space.epoch}}};
  }));
  router.post("/sync/conflicts/:id/resolve",authenticate,write((req,space)=>{
    const c=db.prepare("SELECT * FROM conflicts WHERE id=? AND space_id=? AND epoch=? AND state='open'").get(req.params.id,space.id,space.epoch);
    if(!c)throw fail(404,"NOT_FOUND","冲突不存在");
    const current=getRecord(space,c.entity,c.record_id);
    if(!current||current.revision!==req.body.baseResourceRevision||c.revision!==req.body.baseConflictRevision)throw fail(409,"CONFLICT_STATE_CHANGED","数据已变化，请重新选择");
    const candidates=safeParse(c.candidates), selected=candidates.find(x=>x.id===req.body.selectedCandidateId);
    if(!selected)throw fail(422,"VALIDATION_FAILED","候选不存在");
    let rec=current;
    const refreshed=candidates.map(candidate=>candidate.id==="server"?{...candidate,data:current.data,revision:current.revision,deleted:!!current.deleted,clientModifiedAt:current.data.clientModifiedAt||null}:candidate);
    if(selected.id!=="server") {
      if(c.entity==="timers") rec=reconcileTimerCandidate(space,current,selected);
      else if(selected.deleted){
        // 删除候选：与普通删除完全一致——解除关联、保留关联对象，只把目标记录标记为已删除。
        const other=c.entity==="projects"?"tasks":c.entity==="tasks"?"sessions":null,field=c.entity==="projects"?"projectId":"taskId";
        if(other)for(const item of live(space,other).filter(x=>x[field]===current.id))put(space,other,item.id,{...item,[field]:null});
        rec=put(space,c.entity,c.record_id,current.data,true);
      }
      else { const value={...selected.data}; validate(c.entity,value,space); rec=put(space,c.entity,c.record_id,value); }
    }
    db.prepare("UPDATE conflicts SET state='resolved',revision=revision+1,resolved_at=?,selected_candidate=?,candidates=? WHERE id=?").run(now(),selected.id,JSON.stringify(refreshed),c.id);
    event(space,"conflicts",c.id,"upsert",c.revision+1,{id:c.id,state:"resolved",revision:c.revision+1});
    return {body:{data:rec.data,meta:{dataEpoch:space.epoch}},etag:etag(rec)};
  }));
  router.post("/sync/conflicts/:id/recoveries",authenticate,write((req,space)=>{
    const c=db.prepare("SELECT * FROM conflicts WHERE id=? AND space_id=? AND epoch=? AND state IN ('resolved','expired')").get(req.params.id,space.id,space.epoch);
    if(!c)throw fail(404,"NOT_FOUND","冲突不存在");
    if(c.state==="expired"||Date.parse(c.resolved_at)+30*86400000<=Date.now())throw fail(410,"CANDIDATE_EXPIRED","候选已过期");
    const candidate=safeParse(c.candidates).find(x=>x.id===req.body.candidateId);
    if(!candidate)throw fail(404,"NOT_FOUND","候选不存在");
    if(candidate.id===c.selected_candidate)throw fail(422,"VALIDATION_FAILED","只能恢复未选中的候选版本");
    const current=getRecord(space,c.entity,c.record_id);
    if(!current||current.revision!==req.body.baseResourceRevision||c.revision!==req.body.baseConflictRevision)throw fail(409,"CONFLICT_STATE_CHANGED","数据已变化，请重新确认");
    let rec;
    if(c.entity==="timers")rec=reconcileTimerCandidate(space,current,candidate);
    else if(candidate.deleted){
      // 恢复“删除”候选等同于再次删除：不能把空数据写成一条空白对象。
      const other=c.entity==="projects"?"tasks":c.entity==="tasks"?"sessions":null,field=c.entity==="projects"?"projectId":"taskId";
      if(other)for(const item of live(space,other).filter(x=>x[field]===current.id))put(space,other,item.id,{...item,[field]:null});
      rec=put(space,c.entity,c.record_id,current?.data??candidate.data,true);
    }
    else { const value={...candidate.data}; validate(c.entity,value,space); rec=put(space,c.entity,c.record_id,value); }
    return {body:{data:rec.data,meta:{dataEpoch:space.epoch}},etag:etag(rec)};
  }));
  function seedDemo(userId,index) {
    const data=createDemoData();
    if(index===1){data.settings.name="演示二";data.projects=data.projects.map((p,i)=>({...p,name:["语言学习","科学探索","读书计划","创意实践"][i]}));data.tasks=data.tasks.map((t,i)=>({...t,title:`演示二 · ${i+1} ${t.title}`}));}
    else data.settings.name="演示一";
    const sp=db.prepare("SELECT * FROM spaces WHERE id=?").get(userId);
    for(const entity of ["projects","tasks","sessions"])for(const item of data[entity])put(sp,entity,item.id,item);
    put(sp,"settings","settings",data.settings);
  }
  router.post("/demo/experiences",(req,res,next)=>{try{
    const d=ensureDevice(req,res),exp=id(),users=[id(),id()];
    const grants=db.transaction(()=>{
      for(let i=0;i<2;i++){
        db.prepare("INSERT INTO users(id,username,password,salt,kind,created_at) VALUES(?,?,?,?,?,?)").run(users[i],`demo-${users[i]}`,"","","demo",now());
        db.prepare("INSERT INTO spaces(id,epoch) VALUES(?,?)").run(users[i],epoch());seedDemo(users[i],i);
      }
      db.prepare("INSERT INTO demo_experiences VALUES(?,?,?,?)").run(exp,users[0],users[1],now());
      return { grants: users.map(uid=>grantUser(d,uid)), token: rotateExistingDevice(req,d) };
    }).immediate();
    setRotatedCookie(res, grants.token);
    res.status(201).json({data:{experienceId:exp,accounts:users.map((uid,i)=>({id:uid,username:`演示${i===0?"一":"二"}`,kind:"demo",grantId:grants.grants[i]}))}});
  }catch(e){next(e);}});
  router.post("/demo/experiences/:id/join-codes",authenticate,(req,res,next)=>{try{
    const exp=db.prepare("SELECT * FROM demo_experiences WHERE id=? AND (user_a=? OR user_b=?)").get(req.params.id,req.context.user.id,req.context.user.id);
    if(!exp||req.context.user.kind!=="demo")throw fail(404,"NOT_FOUND","演示不存在");
    const code=randomBytes(18).toString("base64url"),expiresAt=new Date(Date.now()+600000).toISOString();
    db.prepare("INSERT INTO demo_codes(code_hash,experience_id,expires_at) VALUES(?,?,?)").run(hash(code),exp.id,expiresAt);res.status(201).json({data:{code,expiresAt}});
  }catch(e){next(e);}});
  router.post("/demo/experiences/join",(req,res,next)=>{try{
    const d=ensureDevice(req,res),codeHash=hash(String(req.body.code||""));
    const out=db.transaction(()=>{
      const code=db.prepare("SELECT * FROM demo_codes WHERE code_hash=? AND used_at IS NULL AND expires_at>?").get(codeHash,now());
      if(!code)throw fail(400,"INVALID_CODE","体验码无效或已过期");
      const exp=db.prepare("SELECT * FROM demo_experiences WHERE id=? AND last_seen>?").get(code.experience_id,new Date(Date.now()-7*86400000).toISOString());
      if(!exp)throw fail(410,"DEMO_EXPIRED","演示已过期");
      db.prepare("UPDATE demo_codes SET used_at=? WHERE code_hash=?").run(now(),codeHash);
      return {experienceId:exp.id,accounts:[exp.user_a,exp.user_b].map((uid,i)=>({id:uid,username:`演示${i===0?"一":"二"}`,kind:"demo",grantId:grantUser(d,uid)})),token:rotateExistingDevice(req,d)};
    }).immediate();setRotatedCookie(res,out.token);delete out.token;res.json({data:out});
  }catch(e){next(e);}});
  router.post("/demo/restore",authenticate,write((req,space)=>{
    if(req.context.user.kind!=="demo")throw fail(403,"DEMO_ONLY","只有演示账号可以恢复演示");
    if(req.body.expectedDataRevision!==space.revision)throw fail(409,"DATA_VERSION_MISMATCH","数据已变化，请重新确认");
    const exp=db.prepare("SELECT * FROM demo_experiences WHERE user_a=? OR user_b=?").get(space.id,space.id);
    if(!exp)throw fail(404,"NOT_FOUND","演示不存在");
    db.prepare("DELETE FROM records WHERE space_id=?").run(space.id);db.prepare("UPDATE spaces SET epoch=?,revision=revision+1 WHERE id=?").run(epoch(),space.id);seedDemo(space.id,exp.user_b===space.id?1:0);
    const fresh=db.prepare("SELECT * FROM spaces WHERE id=?").get(space.id);event(fresh,"space",space.id,"reset",fresh.revision,null);
    return {body:{data:{dataEpoch:fresh.epoch},meta:{dataEpoch:fresh.epoch}}};
  }));
  router.post("/data/import-previews",authenticate,write((req,space)=>{
    let backup;
    try {
      backup=validateData(req.body.backup||req.body.data||req.body);
      for(const entity of ["projects","tasks","sessions"])for(const value of backup[entity])validate(entity,value,space,{skipReferences:true});
      validate("settings",backup.settings,space,{skipReferences:true});
    }
    catch(e) { throw fail(422,"INVALID_BACKUP",e.message); }
    const items=[];
    for(const entity of ["projects","tasks","sessions"])for(const item of backup[entity]){
      const existing=getRecord(space,entity,item.id);
      let classification="new",existingId=null;
      if(existing&&!existing.deleted){
        existingId=existing.id;
        const same=Object.keys(item).every(k=>JSON.stringify(item[k]||null)===JSON.stringify(existing.data[k]||null));
        classification=same?"identical":"conflict";
      } else if(entity==="projects"||entity==="tasks") {
        const field=entity==="tasks"?"title":"name";
        const similar=live(space,entity).find(x=>x[field]?.trim().toLocaleLowerCase()===item[field]?.trim().toLocaleLowerCase());
        if(similar){classification="possible_duplicate";existingId=similar.id;}
      }
      items.push({key:`${entity}:${item.id}`,entity,id:item.id,classification,existingId});
    }
    const previewId=id(),expiresAt=new Date(Date.now()+30*60000).toISOString();
    db.prepare("INSERT INTO import_previews VALUES(?,?,?,?,?,?,?,NULL)").run(previewId,space.id,space.epoch,space.revision,JSON.stringify(backup),JSON.stringify(items),expiresAt);
    return {status:201,body:{data:{id:previewId,items,counts:{projects:backup.projects.length,tasks:backup.tasks.length,sessions:backup.sessions.length},settings:backup.settings,expiresAt},meta:{dataEpoch:space.epoch,dataRevision:space.revision}}};
  }));
  router.post("/data/import-previews/:id/commit",authenticate,write((req,space)=>{
    const preview=db.prepare("SELECT * FROM import_previews WHERE id=? AND space_id=?").get(req.params.id,space.id);
    if(!preview||preview.expires_at<=now()||preview.committed_at)throw fail(410,"PREVIEW_EXPIRED","导入预览已过期，请重新预览");
    if(preview.epoch!==space.epoch||preview.base_revision!==space.revision)throw fail(409,"PREVIEW_STALE","账号数据已变化，请重新预览");
    const backup=safeParse(preview.body),items=safeParse(preview.items),choices=req.body.choices||{},mapping={projects:{},tasks:{},sessions:{}},counts={created:0,updated:0,skipped:0};
    for(const entity of ["projects","tasks","sessions"])for(const item of backup[entity]){
      const info=items.find(x=>x.entity===entity&&x.id===item.id), choice=choices[info.key]||(info.classification==="new"?"new":info.classification==="identical"?"existing":null);
      if(!["new","existing","skip","replace"].includes(choice))throw fail(422,"IMPORT_DECISION_REQUIRED","请处理所有重复或冲突项");
      if(choice==="skip"){counts.skipped++;continue;}
      if(choice==="existing") {if(!info.existingId)throw fail(422,"INVALID_IMPORT_DECISION","目标不存在");mapping[entity][item.id]=info.existingId;counts.skipped++;continue;}
      const rid=choice==="replace"?info.existingId:(getRecord(space,entity,item.id)?id():item.id);
      if(!rid)throw fail(422,"INVALID_IMPORT_DECISION","请选择有效目标");
      const value={...item};
      if(entity==="tasks"&&value.projectId){if(!mapping.projects[value.projectId])throw fail(422,"INVALID_IMPORT_REFERENCE","任务的项目未导入");value.projectId=mapping.projects[value.projectId];}
      if(entity==="sessions"&&value.taskId){if(!mapping.tasks[value.taskId])throw fail(422,"INVALID_IMPORT_REFERENCE","记录的任务未导入");value.taskId=mapping.tasks[value.taskId];}
      validate(entity,value,space);put(space,entity,rid,value);mapping[entity][item.id]=rid;counts[choice==="replace"?"updated":"created"]++;
    }
    if(req.body.importSettings===true){validate("settings",backup.settings,space);put(space,"settings","settings",backup.settings);}
    db.prepare("UPDATE import_previews SET committed_at=? WHERE id=?").run(now(),preview.id);
    return {body:{data:{counts,mapping},meta:{dataEpoch:space.epoch}}};
  }));
  router.post("/data/clear",authenticate,write((req,space)=>{
    if(req.context.user.kind!=="personal")throw fail(403,"PERSONAL_ONLY","演示账号不能清空个人数据");
    if(req.body.expectedDataRevision!==space.revision)throw fail(409,"DATA_VERSION_MISMATCH","数据已变化，请重新确认");
    db.prepare("DELETE FROM records WHERE space_id=? AND entity!='settings'").run(space.id);
    const newEpoch=epoch();db.prepare("UPDATE spaces SET epoch=?,revision=revision+1 WHERE id=?").run(newEpoch,space.id);
    // 旧代次的冲突行按 epoch 过滤后已不可达，同一事务内清掉，避免重置后无限累积空间泄漏。
    db.prepare("DELETE FROM conflicts WHERE space_id=? AND epoch<>?").run(space.id,newEpoch);
    db.prepare("DELETE FROM timer_conflicts WHERE space_id=? AND epoch<>?").run(space.id,newEpoch);
    const newSpace={...space,epoch:newEpoch};event(newSpace,"space",space.id,"reset",space.revision+1,null);
    return {body:{data:{dataEpoch:newEpoch},meta:{dataEpoch:newEpoch}}};
  }));
  // 保留期清理统一由 server/maintenance.js 执行：事件与去重结果、过期令牌与预览、
  // 30 天已解决冲突、7 天未活跃演示实例、撤销授权与孤儿设备。返回计数，测试可零参数调用。
  function cleanupRetention() {
    return runMaintenanceJob(db);
  }
  cleanupRetention();
  const maintenance=setInterval(()=>{try{cleanupRetention();}catch(error){console.error("数据维护失败：",error.message);}},3600000);
  maintenance.unref?.();
  app.use("/api/v1",router);
  app.use((err,req,res,next)=>{if(res.headersSent)return next(err);const status=err.status||((err.type==="entity.parse.failed")?400:500);res.status(status).type("application/problem+json").json({type:"about:blank",title:status===500?"服务器错误":err.message,status,code:err.code||"INTERNAL_ERROR",detail:status===500?"请求暂时无法处理":err.message,...(err.applied?{applied:true}:{}),...(err.active?{active:err.active}:{}),...(err.hint?{hint:err.hint}:{})});});
  return {app,db,runMaintenance:cleanupRetention,close:()=>{clearInterval(maintenance);db.close();}};
}
