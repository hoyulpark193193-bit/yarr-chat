import { getStore } from "@netlify/blobs";
import Pusher from "pusher";
import {
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

const STORE_NAME = "hoyulcrazy-chat-data";
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_MESSAGES_PER_ROOM = 200;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_STORAGE_PER_ROOM = 20 * 1024 * 1024;
const MAX_ATTACHMENT_STORAGE_TOTAL = 100 * 1024 * 1024;

const SAFE_ATTACHMENT_TYPES = {
  ".jpg": { type: "image/jpeg", kind: "image" },
  ".jpeg": { type: "image/jpeg", kind: "image" },
  ".png": { type: "image/png", kind: "image" },
  ".gif": { type: "image/gif", kind: "image" },
  ".webp": { type: "image/webp", kind: "image" },
  ".pdf": { type: "application/pdf", kind: "file" },
  ".txt": { type: "text/plain; charset=utf-8", kind: "file" },
  ".csv": { type: "text/csv; charset=utf-8", kind: "file" },
  ".zip": { type: "application/zip", kind: "file" },
  ".docx": { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "file" },
  ".xlsx": { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "file" },
  ".pptx": { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "file" },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function getConfig() {
  const { PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET, PUSHER_CLUSTER } = process.env;
  if (!PUSHER_APP_ID || !PUSHER_KEY || !PUSHER_SECRET || !PUSHER_CLUSTER) {
    throw new Error("Pusher 환경변수가 모두 설정되지 않았습니다. Netlify 환경변수 이름과 값을 확인해 주세요.");
  }
  return { appId: PUSHER_APP_ID, key: PUSHER_KEY, secret: PUSHER_SECRET, cluster: PUSHER_CLUSTER };
}

function getPusher() {
  const cfg = getConfig();
  return new Pusher({
    appId: cfg.appId,
    key: cfg.key,
    secret: cfg.secret,
    cluster: cfg.cluster,
    useTLS: true,
  });
}

function getStoreInstance() {
  return getStore(STORE_NAME);
}

async function readJson(req) {
  const raw = await req.text();
  if (!raw) return {};
  if (raw.length > 12_000) throw new Error("요청 내용이 너무 큽니다.");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("요청 형식이 올바르지 않습니다.");
  }
}

function cleanText(value, maxLength) {
  return String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, maxLength);
}

function signTicket(payloadText, secret) {
  return createHmac("sha256", secret).update(payloadText).digest("base64url");
}

function makeTicket({ roomId, username, userId }, secret) {
  const payload = {
    roomId,
    username,
    userId,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { ticket: `${encoded}.${signTicket(encoded, secret)}`, userId: payload.userId };
}

function verifyTicket(ticket, secret) {
  if (typeof ticket !== "string" || ticket.length > 3000) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  const expected = Buffer.from(signTicket(encoded, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload.roomId || !payload.userId || !payload.expiresAt || payload.expiresAt < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString("hex");
}

function passwordMatches(password, room) {
  if (!room.private) return true;
  if (!room.passwordSalt || !room.passwordHash) return false;
  const candidate = Buffer.from(hashPassword(password, room.passwordSalt), "hex");
  const saved = Buffer.from(room.passwordHash, "hex");
  return candidate.length === saved.length && timingSafeEqual(candidate, saved);
}

async function getRoom(store, roomId) {
  if (!/^[a-f0-9-]{36}$/i.test(String(roomId ?? ""))) return null;
  return await store.get(`room-${roomId}`, { type: "json" });
}

function publicRoom(room) {
  return {
    id: room.id,
    name: room.name,
    private: room.private,
    createdAt: room.createdAt,
    direct: Boolean(room.direct),
  };
}

async function listRooms(store, { includeDirect = false } = {}) {
  const { blobs } = await store.list({ prefix: "room-" });
  const rooms = [];
  for (const blob of blobs) {
    if (!/^room-[a-f0-9-]{36}$/i.test(blob.key)) continue;
    const room = await store.get(blob.key, { type: "json" });
    if (room && (includeDirect || !room.direct)) rooms.push(publicRoom(room));
  }
  rooms.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return rooms;
}

async function requireRoomTicket(store, roomId, ticket) {
  const cfg = getConfig();
  const payload = verifyTicket(ticket, cfg.secret);
  if (!payload || payload.roomId !== roomId) return null;
  const room = await getRoom(store, roomId);
  if (!room) return null;
  if (room.direct && !Array.isArray(room.members)) return null;
  if (room.direct && !room.members.includes(payload.userId)) return null;
  return { payload, room };
}

async function pruneMessages(store, roomId) {
  const { blobs } = await store.list({ prefix: `msg-${roomId}-` });
  if (blobs.length <= MAX_MESSAGES_PER_ROOM) return;
  const sorted = blobs.slice().sort((a, b) => a.key.localeCompare(b.key));
  const old = sorted.slice(0, sorted.length - MAX_MESSAGES_PER_ROOM);
  await Promise.all(old.map(async (blob) => {
    const message = await store.get(blob.key, { type: "json" });
    if (message?.attachment?.id) await deleteAttachment(store, message.attachment.id);
    await store.delete(blob.key);
  }));
}


async function nextMessageCreatedAt(store, roomId) {
  const { blobs } = await store.list({ prefix: `msg-${roomId}-` });
  let latestMs = 0;
  if (blobs.length) {
    const latest = blobs.slice().sort((a, b) => b.key.localeCompare(a.key))[0];
    const record = await store.get(latest.key, { type: "json" });
    const parsed = Date.parse(record?.createdAt || "");
    if (Number.isFinite(parsed)) latestMs = parsed;
  }
  return new Date(Math.max(Date.now(), latestMs + 1)).toISOString();
}

async function deleteAttachment(store, attachmentId) {
  if (!/^[a-f0-9-]{36}$/i.test(String(attachmentId || ""))) return;
  await Promise.all([
    store.delete(`attachment-data-${attachmentId}`),
    store.delete(`attachment-meta-${attachmentId}`),
  ]);
}

function safeAttachmentName(value) {
  return cleanText(value, 120).replace(/[\\/<>:"|?*]/g, "_") || "첨부파일";
}

function identifyAttachment(name, bytes) {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  const info = SAFE_ATTACHMENT_TYPES[ext];
  if (!info) return null;

  const starts = (...values) => values.some((value) => bytes.subarray(0, value.length).equals(Buffer.from(value)));
  if (info.type === "image/jpeg" && !starts([0xff, 0xd8, 0xff])) return null;
  if (info.type === "image/png" && !starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return null;
  if (info.type === "image/gif" && !starts("GIF87a", "GIF89a")) return null;
  if (info.type === "image/webp" && !(bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP")) return null;
  if (info.type === "application/pdf" && !starts("%PDF-")) return null;
  if (["application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.presentationml.presentation"].includes(info.type) && !starts([0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06], [0x50, 0x4b, 0x07, 0x08])) return null;
  if (info.type.startsWith("text/")) {
    if (bytes.includes(0)) return null;
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  }
  return info;
}


const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function cookieValue(req, name) {
  const raw = req.headers.get('cookie') || '';
  const part = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function sessionCookie(token) { return `hc_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS/1000)}`; }
function clearSessionCookie() { return 'hc_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'; }
async function getSession(store, req) {
  const token = cookieValue(req, 'hc_session'); if (!token) return null;
  const session = await store.get(`session-${token}`, {type:'json'});
  if (!session || session.expiresAt < Date.now()) return null;
  const user = await store.get(`user-${session.userId}`, {type:'json'});
  if (!user || user.suspended) return null;
  return {session, user};
}
function validUsername(v) { return /^[a-zA-Z0-9_-]{3,20}$/.test(String(v||'')); }
async function requireUser(store, req) { const auth = await getSession(store, req); return auth; }
async function requireAdmin(store, req) {
  const token = cookieValue(req, 'hc_admin'); if (!token) return null;
  const record = await store.get(`admin-session-${token}`, {type:'json'});
  if (!record || record.expiresAt < Date.now()) return null;
  return record;
}
async function listAll(store, prefix) { const {blobs=[]}=await store.list({prefix}); const out=[]; for(const b of blobs){const v=await store.get(b.key,{type:'json'});if(v)out.push(v);} return out; }
async function findUserByName(store, name) {
  const normalized = String(name || "").trim().toLowerCase();
  if (!/^[a-zA-Z0-9_-]{3,20}$/.test(normalized)) return null;
  const ref = await store.get(`user-name-${normalized}`, { type: "json" });
  const user = ref ? await store.get(`user-${ref.id}`, { type: "json" }) : null;
  return user && !user.suspended ? user : null;
}
function publicProfile(user) {
  return {
    id: user.id, username: user.username, bio: user.bio || "",
    color: /^#[0-9a-f]{6}$/i.test(user.color || "") ? user.color : "#293b70",
    hasAvatar: Boolean(user.avatarType), avatarUpdatedAt: user.avatarUpdatedAt || null,
    createdAt: user.createdAt || null,
  };
}
async function createNotification(store, userId, fields) {
  const id = randomUUID();
  const notification = { id, userId, type: String(fields.type || "notice"),
    message: cleanText(fields.message, 180), actor: cleanText(fields.actor || "", 20),
    data: fields.data && typeof fields.data === "object" ? fields.data : {},
    createdAt: new Date().toISOString(), readAt: null };
  await store.setJSON(`notification-${userId}-${id}`, notification, { onlyIfNew: true });
  return notification;
}
function detectAvatarType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.subarray(0,4).toString() === "RIFF" && bytes.subarray(8,12).toString() === "WEBP") return "image/webp";
  return "";
}

export default async (req) => {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";
  const store = getStoreInstance();

  try {
    if (req.method === 'POST' && action === 'signup') {
      const body = await readJson(req); const username=String(body.username||'').trim(); const password=String(body.password||'');
      if (!validUsername(username)) return json({error:'아이디는 영문, 숫자, _ 또는 -를 사용해 3~20자로 만들어 주세요.'},400);
      if (password.length < 10 || password.length > 128) return json({error:'비밀번호는 10~128자로 설정해 주세요.'},400);
      const key=`user-name-${username.toLowerCase()}`; if(await store.get(key,{type:'json'})) return json({error:'이미 사용 중인 아이디입니다.'},409);
      const id=randomUUID(), salt=randomBytes(16).toString('hex');
      const user={id,username,salt,passwordHash:hashPassword(password,salt),createdAt:new Date().toISOString(),suspended:false};
      await store.setJSON(`user-${id}`,user,{onlyIfNew:true}); await store.setJSON(key,{id},{onlyIfNew:true});
      const token=randomBytes(32).toString('hex'); await store.setJSON(`session-${token}`,{userId:id,expiresAt:Date.now()+SESSION_TTL_MS});
      return new Response(JSON.stringify({user:{id,username}}),{status:201,headers:{'content-type':'application/json','cache-control':'no-store','set-cookie':sessionCookie(token)}});
    }
    if (req.method === 'POST' && action === 'login') {
      const body=await readJson(req), username=String(body.username||'').trim(); const password=String(body.password||'');
      const ref=await store.get(`user-name-${username.toLowerCase()}`,{type:'json'}); const user=ref?await store.get(`user-${ref.id}`,{type:'json'}):null;
      if(!user || user.suspended || !passwordMatches(password,{private:true,passwordSalt:user.salt,passwordHash:user.passwordHash})) return json({error:'아이디 또는 비밀번호가 틀렸거나 계정이 정지되었습니다.'},403);
      const token=randomBytes(32).toString('hex'); await store.setJSON(`session-${token}`,{userId:user.id,expiresAt:Date.now()+SESSION_TTL_MS});
      return new Response(JSON.stringify({user:{id:user.id,username:user.username}}),{headers:{'content-type':'application/json','cache-control':'no-store','set-cookie':sessionCookie(token)}});
    }
    if (req.method === 'POST' && action === 'logout') {
      const token=cookieValue(req,'hc_session'); if(token) await store.delete(`session-${token}`);
      return new Response(JSON.stringify({ok:true}),{headers:{'content-type':'application/json','set-cookie':clearSessionCookie()}});
    }
    if (req.method === 'GET' && action === 'me') { const auth=await getSession(store,req); return json({user:auth?{id:auth.user.id,username:auth.user.username}:null}); }
    if (req.method === "GET" && action === "notifications") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "먼저 로그인해 주세요." }, 401);
      const rows = await listAll(store, `notification-${auth.user.id}-`);
      rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json({ notifications: rows.slice(0, 60) });
    }
    if (req.method === 'POST' && action === 'admin-login') {
      const body=await readJson(req); const expected=process.env.ADMIN_PASSWORD;
      if(!expected || typeof body.password!=='string' || body.password!==expected) return json({error:'관리자 비밀번호가 올바르지 않습니다.'},403);
      const token=randomBytes(32).toString('hex'); await store.setJSON(`admin-session-${token}`,{expiresAt:Date.now()+SESSION_TTL_MS});
      return new Response(JSON.stringify({ok:true}),{headers:{'content-type':'application/json','set-cookie':`hc_admin=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS/1000)}`}});
    }
    if (req.method === 'GET' && action === 'admin-data') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const users=(await listAll(store,'user-')).filter(x=>x.id && x.username).map(u=>({id:u.id,username:u.username,suspended:!!u.suspended,createdAt:u.createdAt}));
      const rooms=await listRooms(store, { includeDirect: true }); return json({users,rooms});
    }
    if (req.method === 'POST' && action === 'admin-user') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const body=await readJson(req); const user=await store.get(`user-${String(body.userId||'')}`,{type:'json'}); if(!user) return json({error:'회원을 찾을 수 없습니다.'},404);
      user.suspended=Boolean(body.suspended); await store.setJSON(`user-${user.id}`,user); return json({ok:true});
    }
    if (req.method === 'POST' && action === 'admin-delete-room') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const body=await readJson(req), roomId=String(body.roomId||''); const room=await getRoom(store,roomId); if(!room) return json({error:'채팅방을 찾을 수 없습니다.'},404);
      await store.delete(`room-${roomId}`);
      if (room.direct && Array.isArray(room.members) && room.members.length === 2) {
        await store.delete(`dm-pair-${room.members.slice().sort().join("-")}`);
      }
      const {blobs=[]}=await store.list({prefix:`msg-${roomId}-`});
      await Promise.all(blobs.map(async b=>{
        const message=await store.get(b.key,{type:'json'});
        if(message?.attachment?.id) await deleteAttachment(store,message.attachment.id);
        await store.delete(b.key);
      }));
      for (const prefix of [`room-member-${roomId}-`, `room-read-${roomId}-`, `presence-${roomId}-`]) {
        const { blobs: related = [] } = await store.list({ prefix });
        await Promise.all(related.map(item => store.delete(item.key)));
      }
      return json({ok:true});
    }


    if (req.method === "POST" && action === "profile-avatar-upload") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "먼저 로그인해 주세요." }, 401);
      let form;
      try { form = await req.formData(); }
      catch { return json({ error: "프로필 사진 업로드 형식이 올바르지 않습니다." }, 400); }
      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function" || file.size <= 0) return json({ error: "사진 파일을 선택해 주세요." }, 400);
      if (file.size > MAX_AVATAR_BYTES) return json({ error: "프로필 사진은 2MB 이하만 가능합니다." }, 413);
      const bytes = Buffer.from(await file.arrayBuffer());
      const contentType = detectAvatarType(bytes);
      if (!contentType) return json({ error: "JPG, PNG, WEBP 이미지 파일만 사용할 수 있습니다." }, 415);
      const user = auth.user;
      const exactArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await store.set(`avatar-data-${user.id}`, exactArrayBuffer);
      user.avatarType = contentType;
      user.avatarUpdatedAt = new Date().toISOString();
      await store.setJSON(`user-${user.id}`, user);
      return json({ profile: publicProfile(user) });
    }

    if (req.method === "POST" && action === "profile-avatar") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "로그인이 필요합니다." }, 401);
      const body = await readJson(req);
      const target = await findUserByName(store, body.username || auth.user.username);
      if (!target || !target.avatarType) return json({ error: "프로필 사진이 없습니다." }, 404);
      const data = await store.get(`avatar-data-${target.id}`, { type: "arrayBuffer" });
      if (!data) return json({ error: "프로필 사진을 찾을 수 없습니다." }, 404);
      return new Response(data, { headers: {
        "content-type": target.avatarType, "content-length": String(data.byteLength),
        "cache-control": "private, no-store", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin"
      }});
    }

    if (["profile", "profile-save", "friends", "friend-request", "friend-answer", "friend-remove", "friend-chat", "typing", "read-state", "notification-read", "notification-read-all", "game-invite", "game-invite-answer"].includes(action) && req.method === "POST") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "먼저 로그인해 주세요." }, 401);
      const me = auth.user;
      const body = await readJson(req);
      if (action === "profile-save") {
        me.bio = cleanText(body.bio, 120);
        me.color = /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color : "#293b70";
        await store.setJSON(`user-${me.id}`, me);
        return json({ profile: publicProfile(me) });
      }
      if (action === "profile") {
        const user = await findUserByName(store, body.username);
        if (!user) return json({ error: "회원을 찾을 수 없습니다." }, 404);
        const friendship = user.id === me.id ? null : await store.get(`friend-${[me.id, user.id].sort().join("-")}`, { type: "json" });
        return json({
          profile: publicProfile(user),
          friendship: friendship ? { state: friendship.state, incoming: friendship.to === me.id } : null,
          isFriend: friendship?.state === "accepted",
        });
      }
      if (action === "typing") {
        const roomId = String(body.roomId || "");
        const access = await requireRoomTicket(store, roomId, body.ticket);
        if (!access || access.payload.userId !== me.id) return json({ error: "방 권한이 없습니다." }, 403);
        await getPusher().trigger(`private-room-${roomId}`, "typing", { userId: me.id, username: me.username, typing: !!body.typing });
        return json({ ok: true });
      }
      if (action === "read-state") {
        const roomId = String(body.roomId || "");
        const access = await requireRoomTicket(store, roomId, body.ticket);
        if (!access || access.payload.userId !== me.id) return json({ error: "방 권한이 없습니다." }, 403);
        if (body.mark !== false) {
          const requestedMessageId = cleanText(body.lastReadMessageId, 64);
          let lastReadAt = null;
          let lastReadMessageId = null;
          let lastReadKey = null;
          if (requestedMessageId) {
            const { blobs } = await store.list({ prefix: `msg-${roomId}-` });
            for (const blob of blobs) {
              const candidate = await store.get(blob.key, { type: "json" });
              if (candidate?.id === requestedMessageId) {
                lastReadAt = candidate.createdAt;
                lastReadMessageId = candidate.id;
                lastReadKey = blob.key;
                break;
              }
            }
            if (!lastReadAt) return json({ error: "읽은 메시지 위치를 확인할 수 없습니다." }, 400);
          } else {
            lastReadAt = new Date().toISOString();
          }
          const readKey = `room-read-${roomId}-${me.id}`;
          const previousRead = await store.get(readKey, { type: "json" });
          if (previousRead?.lastReadAt && (
            previousRead.lastReadAt > lastReadAt ||
            (previousRead.lastReadAt === lastReadAt && previousRead.lastReadKey && lastReadKey && previousRead.lastReadKey > lastReadKey)
          )) {
            lastReadAt = previousRead.lastReadAt;
            lastReadMessageId = previousRead.lastReadMessageId || null;
            lastReadKey = previousRead.lastReadKey || null;
          }
          const record = { userId: me.id, username: me.username, lastReadAt, lastReadMessageId, lastReadKey, updatedAt: new Date().toISOString() };
          await store.setJSON(readKey, record);
          try { await getPusher().trigger(`private-room-${roomId}`, "read-state", record); } catch {}
        }
        const members = await listAll(store, `room-member-${roomId}-`);
        const reads = await listAll(store, `room-read-${roomId}-`);
        const readMap = new Map(reads.map(item => [item.userId, item]));
        const readers = members.map(member => {
          const read = readMap.get(member.userId);
          return { userId: member.userId, username: member.username, lastReadAt: read?.lastReadAt || null, lastReadMessageId: read?.lastReadMessageId || null, lastReadKey: read?.lastReadKey || null };
        });
        return json({ readers, myRead: readMap.get(me.id) || null });
      }
      if (action === "friends") {
        const rows = await listAll(store, "friend-");
        const items = [];
        for (const row of rows) {
          if (row.from !== me.id && row.to !== me.id) continue;
          const other = await store.get(`user-${row.from === me.id ? row.to : row.from}`, { type: "json" });
          if (other && !other.suspended) items.push({ key: row.key, state: row.state, incoming: row.to === me.id, profile: publicProfile(other) });
        }
        items.sort((a, b) => (a.state === "accepted" ? 1 : 0) - (b.state === "accepted" ? 1 : 0));
        return json({ items });
      }
      if (action === "friend-chat") {
        const other = await findUserByName(store, body.username);
        if (!other || other.id === me.id) return json({ error: "대화할 친구를 찾을 수 없습니다." }, 404);
        const pair = [me.id, other.id].sort();
        const friendship = await store.get(`friend-${pair.join("-")}`, { type: "json" });
        if (!friendship || friendship.state !== "accepted") return json({ error: "친구가 된 사용자와만 1:1 대화를 시작할 수 있습니다." }, 403);
        const pairKey = `dm-pair-${pair.join("-")}`;
        let pairRecord = await store.get(pairKey, { type: "json" });
        let room = pairRecord?.roomId ? await getRoom(store, pairRecord.roomId) : null;
        if (!room && pairRecord?.roomId) {
          await store.delete(pairKey);
          pairRecord = null;
        }
        if (!room) {
          const roomId = randomUUID();
          const created = {
            id: roomId,
            name: `${me.username} · ${other.username}`,
            private: true,
            direct: true,
            members: pair,
            passwordSalt: "",
            passwordHash: "",
            createdAt: new Date().toISOString(),
          };
          await store.setJSON(`room-${roomId}`, created, { onlyIfNew: true });
          await store.setJSON(pairKey, { roomId }, { onlyIfNew: true });
          pairRecord = await store.get(pairKey, { type: "json" });
          room = await getRoom(store, pairRecord?.roomId || roomId);
          if (pairRecord?.roomId && pairRecord.roomId !== roomId) await store.delete(`room-${roomId}`);
          if (!room) room = created;
        }
        return json({ room: publicRoom(room) });
      }
      if (action === "friend-request") {
        const other = await findUserByName(store, body.username);
        if (!other || other.id === me.id) return json({ error: "다른 회원의 아이디를 입력해 주세요." }, 400);
        const key = `friend-${[me.id, other.id].sort().join("-")}`;
        const old = await store.get(key, { type: "json" });
        if (old) return json({ error: "이미 요청했거나 친구입니다. 받은 요청을 확인해 주세요." }, 409);
        const record = { key, from: me.id, to: other.id, state: "pending", createdAt: new Date().toISOString() };
        const result = await store.setJSON(key, record, { onlyIfNew: true });
        if (result && result.modified === false) return json({ error: "이미 요청이 있습니다." }, 409);
        await createNotification(store, other.id, { type: "friend-request", actor: me.username, message: `${me.username}님이 친구 요청을 보냈습니다.`, data: { username: me.username } });
        return json({ ok: true });
      }
      if (action === "friend-answer" || action === "friend-remove") {
        const other = await findUserByName(store, body.username);
        if (!other) return json({ error: "회원을 찾을 수 없습니다." }, 404);
        const key = `friend-${[me.id, other.id].sort().join("-")}`;
        const old = await store.get(key, { type: "json" });
        if (!old) return json({ error: "요청 또는 친구 관계를 찾을 수 없습니다." }, 404);
        if (action === "friend-answer") {
          if (old.to !== me.id || old.state !== "pending") return json({ error: "처리할 요청이 없습니다." }, 403);
          if (body.accept === true) {
            old.state = "accepted"; old.acceptedAt = new Date().toISOString(); await store.setJSON(key, old);
            await createNotification(store, other.id, { type: "friend-accepted", actor: me.username, message: `${me.username}님이 친구 요청을 수락했습니다.` });
          } else {
            await store.delete(key);
            await createNotification(store, other.id, { type: "friend-declined", actor: me.username, message: `${me.username}님이 친구 요청을 거절했습니다.` });
          }
          return json({ ok: true });
        }
        if (old.state === "pending" && old.from !== me.id) return json({ error: "보낸 사람이 요청을 취소해야 합니다." }, 403);
        await store.delete(key);
        return json({ ok: true });
      }
      if (action === "notification-read") {
        const id = String(body.id || "");
        if (!/^[a-f0-9-]{36}$/i.test(id)) return json({ error: "알림을 찾을 수 없습니다." }, 404);
        const key = `notification-${me.id}-${id}`;
        const item = await store.get(key, { type: "json" });
        if (!item) return json({ error: "알림을 찾을 수 없습니다." }, 404);
        item.readAt = item.readAt || new Date().toISOString();
        await store.setJSON(key, item);
        return json({ ok: true });
      }
      if (action === "notification-read-all") {
        const items = await listAll(store, `notification-${me.id}-`);
        const now = new Date().toISOString();
        await Promise.all(items.filter(item => !item.readAt).map(item => { item.readAt = now; return store.setJSON(`notification-${me.id}-${item.id}`, item); }));
        return json({ ok: true });
      }
      if (action === "game-invite") {
        const other = await findUserByName(store, body.username);
        if (!other || other.id === me.id) return json({ error: "초대할 친구를 찾을 수 없습니다." }, 404);
        const friendship = await store.get(`friend-${[me.id, other.id].sort().join("-")}`, { type: "json" });
        if (!friendship || friendship.state !== "accepted") return json({ error: "친구가 된 사용자에게만 게임 초대를 보낼 수 있습니다." }, 403);
        const inviteId = randomUUID();
        const invite = { id: inviteId, from: me.id, fromUsername: me.username, to: other.id, toUsername: other.username, status: "pending", createdAt: new Date().toISOString(), expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
        await store.setJSON(`game-invite-${inviteId}`, invite, { onlyIfNew: true });
        await createNotification(store, other.id, { type: "game-invite", actor: me.username, message: `${me.username}님이 게임에 초대했습니다.`, data: { inviteId } });
        return json({ ok: true, inviteId });
      }
      if (action === "game-invite-answer") {
        const inviteId = String(body.inviteId || "");
        if (!/^[a-f0-9-]{36}$/i.test(inviteId)) return json({ error: "초대를 찾을 수 없습니다." }, 404);
        const invite = await store.get(`game-invite-${inviteId}`, { type: "json" });
        if (!invite || invite.to !== me.id || invite.status !== "pending" || invite.expiresAt < Date.now()) return json({ error: "유효한 초대가 없습니다." }, 404);
        invite.status = body.accept === true ? "accepted" : "declined";
        invite.respondedAt = new Date().toISOString();
        await store.setJSON(`game-invite-${inviteId}`, invite);
        const inviteNotices = await listAll(store, `notification-${me.id}-`);
        await Promise.all(inviteNotices.filter(item => item.type === "game-invite" && item.data?.inviteId === inviteId).map(item => {
          item.readAt = item.readAt || invite.respondedAt;
          item.data = { ...item.data, status: invite.status };
          return store.setJSON(`notification-${me.id}-${item.id}`, item);
        }));
        const message = body.accept === true ? `${me.username}님이 게임 초대를 수락했습니다.` : `${me.username}님이 게임 초대를 거절했습니다.`;
        await createNotification(store, invite.from, { type: "game-invite-result", actor: me.username, message, data: { inviteId, status: invite.status } });
        return json({ ok: true, status: invite.status });
      }
    }

    if (req.method === "POST" && action === "presence") {
      const auth = await requireUser(store,req);
      if (!auth) return json({error:"로그인이 필요합니다."},401);
      const body = await readJson(req), roomId = String(body.roomId || "");
      const access = await requireRoomTicket(store,roomId,body.ticket);
      if (!access || access.payload.userId !== auth.user.id) return json({error:"방 권한이 없습니다."},403);
      const key = `presence-${roomId}-${auth.user.id}`;
      if (body.leave) await store.delete(key);
      else await store.setJSON(key,{until:Date.now()+30000});
      const entries = await listAll(store,`presence-${roomId}-`);
      return json({count:entries.filter(x=>x.until>Date.now()).length});
    }

    if (req.method === "GET" && action === "config") {
      const cfg = getConfig();
      return json({ key: cfg.key, cluster: cfg.cluster });
    }

    if (req.method === "GET" && action === "rooms") {
      return json({ rooms: await listRooms(store) });
    }

    if (req.method === "POST" && action === "create") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "먼저 로그인해 주세요." }, 401);
      const body = await readJson(req);
      const name = cleanText(body.name, 30);
      const password = String(body.password ?? "");
      if (!name) return json({ error: "방 이름을 입력해 주세요." }, 400);
      if (password.length > 50) return json({ error: "비밀번호는 50자 이하여야 합니다." }, 400);
      if (password && password.length < 8) return json({ error: "비밀번호는 8글자 이상으로 설정해 주세요." }, 400);

      const current = await store.list({ prefix: "room-" });
      const roomCount = current.blobs.filter(blob => /^room-[a-f0-9-]{36}$/i.test(blob.key)).length;
      if (roomCount >= 150) return json({ error: "채팅방이 너무 많습니다. 새 방을 만들 수 없습니다." }, 429);

      const id = randomUUID();
      const salt = password ? randomBytes(16).toString("hex") : "";
      const room = {
        id,
        name,
        private: Boolean(password),
        passwordSalt: salt,
        passwordHash: password ? hashPassword(password, salt) : "",
        createdAt: new Date().toISOString(),
      };
      await store.setJSON(`room-${id}`, room, { onlyIfNew: true });
      return json({ room: publicRoom(room) }, 201);
    }

    if (req.method === "POST" && action === "join") {
      const body = await readJson(req);
      const roomId = String(body.roomId ?? "");
      const password = String(body.password ?? "");
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "먼저 로그인해 주세요." }, 401);
      const room = await getRoom(store, roomId);
      if (!room) return json({ error: "채팅방을 찾을 수 없습니다." }, 404);
      if (room.direct) {
        if (!Array.isArray(room.members) || !room.members.includes(auth.user.id)) return json({ error: "이 1:1 채팅방에 입장할 권한이 없습니다." }, 403);
      } else if (!passwordMatches(password, room)) return json({ error: "비밀번호가 맞지 않습니다." }, 403);
      const cfg = getConfig();
      await store.setJSON(`room-member-${roomId}-${auth.user.id}`, { userId: auth.user.id, username: auth.user.username, joinedAt: new Date().toISOString() });
      const issued = makeTicket({ roomId, username: auth.user.username, userId: auth.user.id }, cfg.secret);
      return json({ ...issued, room: publicRoom(room) });
    }

    if (req.method === "POST" && action === "auth") {
      const form = new URLSearchParams(await req.text());
      const socketId = form.get("socket_id");
      const channelName = form.get("channel_name");
      const ticket = form.get("ticket");
      if (!socketId || !channelName || !channelName.startsWith("private-room-")) {
        return json({ error: "인증 요청이 올바르지 않습니다." }, 403);
      }
      const roomId = channelName.slice("private-room-".length);
      const auth = await requireUser(store, req);
      const access = await requireRoomTicket(store, roomId, ticket);
      if (!auth || !access || access.payload.userId !== auth.user.id) return json({ error: "채팅방 입장 권한이 없습니다. 다시 입장해 주세요." }, 403);
      const authorization = getPusher().authorizeChannel(socketId, channelName);
      return json(authorization);
    }

    if (req.method === "POST" && action === "history") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "로그인이 필요합니다." }, 401);
      const body = await readJson(req);
      const roomId = String(body.roomId ?? "");
      const access = await requireRoomTicket(store, roomId, body.ticket);
      if (!access || access.payload.userId !== auth.user.id) return json({ error: "채팅방 입장 권한이 만료되었습니다. 다시 입장해 주세요." }, 403);
      const { blobs } = await store.list({ prefix: `msg-${roomId}-` });
      const latest = blobs.slice().sort((a, b) => a.key.localeCompare(b.key)).slice(-MAX_MESSAGES_PER_ROOM);
      const messages = [];
      for (const blob of latest) {
        const message = await store.get(blob.key, { type: "json" });
        if (message) messages.push(message);
      }
      messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return json({ messages });
    }

    if (req.method === "POST" && action === "upload") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "로그인이 필요합니다." }, 401);

      let form;
      try {
        form = await req.formData();
      } catch {
        return json({ error: "파일 업로드 형식이 올바르지 않습니다." }, 400);
      }

      const roomId = String(form.get("roomId") || "");
      const ticket = String(form.get("ticket") || "");
      const access = await requireRoomTicket(store, roomId, ticket);
      if (!access || access.payload.userId !== auth.user.id) {
        return json({ error: "이 채팅방에 파일을 올릴 권한이 없습니다." }, 403);
      }

      const file = form.get("file");
      if (!file || typeof file.arrayBuffer !== "function") {
        return json({ error: "첨부할 파일을 선택해 주세요." }, 400);
      }
      if (file.size <= 0) return json({ error: "빈 파일은 첨부할 수 없습니다." }, 400);
      if (file.size > MAX_ATTACHMENT_BYTES) {
        return json({ error: "파일은 4MB 이하만 첨부할 수 있습니다." }, 413);
      }

      const name = safeAttachmentName(file.name || "첨부파일");
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        return json({ error: "파일은 4MB 이하만 첨부할 수 있습니다." }, 413);
      }
      const info = identifyAttachment(name, bytes);
      if (!info) {
        return json({ error: "지원하지 않는 파일이거나 파일 형식이 올바르지 않습니다. 이미지, PDF, TXT, CSV, ZIP, Office 파일만 첨부할 수 있습니다." }, 415);
      }

      const { blobs: roomMessages } = await store.list({ prefix: `msg-${roomId}-` });
      let storedAttachmentBytes = 0;
      for (const blob of roomMessages) {
        const oldMessage = await store.get(blob.key, { type: "json" });
        storedAttachmentBytes += Number(oldMessage?.attachment?.size || 0);
      }
      if (storedAttachmentBytes + bytes.length > MAX_ATTACHMENT_STORAGE_PER_ROOM) {
        return json({ error: "이 채팅방의 첨부 파일 저장 공간(총 20MB)이 가득 찼습니다." }, 413);
      }
      const allAttachments = await listAll(store, "attachment-meta-");
      const totalAttachmentBytes = allAttachments.reduce((sum, item) => sum + Number(item.size || 0), 0);
      if (totalAttachmentBytes + bytes.length > MAX_ATTACHMENT_STORAGE_TOTAL) {
        return json({ error: "사이트 전체 첨부 파일 저장 공간(총 100MB)이 가득 찼습니다." }, 413);
      }

      const attachmentId = randomUUID();
      const attachment = {
        id: attachmentId,
        name,
        contentType: info.type,
        kind: info.kind,
        size: bytes.length,
      };
      const createdAt = await nextMessageCreatedAt(store, roomId);
      const user = await store.get(`user-${auth.user.id}`, { type: "json" });
      const message = {
        id: randomUUID(),
        roomId,
        username: auth.user.username,
        nickname: auth.user.username,
        userId: auth.user.id,
        text: cleanText(form.get("text"), 1000),
        attachment,
        color: /^#[0-9a-f]{6}$/i.test(user?.color || "") ? user.color : undefined,
        createdAt,
      };

      const dataKey = `attachment-data-${attachmentId}`;
      const metaKey = `attachment-meta-${attachmentId}`;
      const messageKey = `msg-${roomId}-${Date.parse(createdAt).toString().padStart(13, "0")}-${message.id}`;
      const exactArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      await store.set(dataKey, exactArrayBuffer);
      try {
        await store.setJSON(metaKey, {
          id: attachmentId,
          roomId,
          uploadedBy: auth.user.id,
          name,
          contentType: info.type,
          kind: info.kind,
          size: bytes.length,
        }, { onlyIfNew: true });
        await store.setJSON(messageKey, message, { onlyIfNew: true });
      } catch (error) {
        await deleteAttachment(store, attachmentId);
        throw error;
      }

      await pruneMessages(store, roomId);
      try {
        await getPusher().trigger(`private-room-${roomId}`, "new-message", message);
      } catch (pushError) {
        console.error("Pusher event delivery failed:", pushError?.message || pushError);
      }
      return json({ message }, 201);
    }

    if (req.method === "POST" && action === "attachment-get") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "로그인이 필요합니다." }, 401);
      const body = await readJson(req);
      const roomId = String(body.roomId || "");
      const access = await requireRoomTicket(store, roomId, body.ticket);
      if (!access || access.payload.userId !== auth.user.id) {
        return json({ error: "이 파일을 받을 권한이 없습니다." }, 403);
      }

      const attachmentId = String(body.attachmentId || "");
      if (!/^[a-f0-9-]{36}$/i.test(attachmentId)) {
        return json({ error: "첨부 파일을 찾을 수 없습니다." }, 404);
      }
      const metadata = await store.get(`attachment-meta-${attachmentId}`, { type: "json" });
      if (!metadata || metadata.roomId !== roomId) {
        return json({ error: "첨부 파일을 찾을 수 없습니다." }, 404);
      }
      const data = await store.get(`attachment-data-${attachmentId}`, { type: "arrayBuffer" });
      if (!data) return json({ error: "첨부 파일이 삭제되었거나 만료되었습니다." }, 404);

      const encodedName = encodeURIComponent(metadata.name || "attachment").replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      const disposition = metadata.kind === "image" ? "inline" : "attachment";
      return new Response(data, {
        headers: {
          "content-type": metadata.contentType || "application/octet-stream",
          "content-disposition": `${disposition}; filename="attachment"; filename*=UTF-8''${encodedName}`,
          "content-length": String(data.byteLength),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        },
      });
    }

    if (req.method === "POST" && action === "send") {
      const auth = await requireUser(store, req);
      if (!auth) return json({ error: "로그인이 필요합니다." }, 401);
      const body = await readJson(req);
      const roomId = String(body.roomId ?? "");
      const access = await requireRoomTicket(store, roomId, body.ticket);
      if (!access || access.payload.userId !== auth.user.id) return json({ error: "채팅방 입장 권한이 만료되었습니다. 다시 입장해 주세요." }, 403);
      if (!access.payload.username) return json({ error: "채팅방에 다시 입장해 주세요." }, 403);
      const text = cleanText(body.text, 1000);
      if (!text) return json({ error: "메시지를 입력해 주세요." }, 400);

      const createdAt = await nextMessageCreatedAt(store, roomId);
      const message = {
        id: randomUUID(),
        roomId,
        username: access.payload.username,
        nickname: access.payload.username,
        userId: access.payload.userId,
        text,
        color: /^#[0-9a-f]{6}$/i.test((await store.get(`user-${access.payload.userId}`,{type:"json"}))?.color || "") ? (await store.get(`user-${access.payload.userId}`,{type:"json"})).color : undefined,
        createdAt,
      };
      const key = `msg-${roomId}-${Date.parse(createdAt).toString().padStart(13, "0")}-${message.id}`;
      await store.setJSON(key, message, { onlyIfNew: true });
      await pruneMessages(store, roomId);
      try {
        await getPusher().trigger(`private-room-${roomId}`, "new-message", message);
      } catch (pushError) {
        console.error("Pusher event delivery failed:", pushError?.message || pushError);
      }
      return json({ message });
    }

    return json({ error: "요청 경로를 찾을 수 없습니다." }, 404);
  } catch (error) {
    console.error("Chat function error:", error?.message || error);
    const message = error instanceof Error ? error.message : "서버 오류가 발생했습니다.";
    return json({ error: message }, 500);
  }
};
