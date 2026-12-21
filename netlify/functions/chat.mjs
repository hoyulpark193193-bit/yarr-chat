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
  };
}

async function listRooms(store) {
  const { blobs } = await store.list({ prefix: "room-" });
  const rooms = [];
  for (const blob of blobs) {
    const room = await store.get(blob.key, { type: "json" });
    if (room) rooms.push(publicRoom(room));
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
  return { payload, room };
}

async function pruneMessages(store, roomId) {
  const { blobs } = await store.list({ prefix: `msg-${roomId}-` });
  if (blobs.length <= MAX_MESSAGES_PER_ROOM) return;
  const sorted = blobs.slice().sort((a, b) => a.key.localeCompare(b.key));
  const old = sorted.slice(0, sorted.length - MAX_MESSAGES_PER_ROOM);
  await Promise.all(old.map((blob) => store.delete(blob.key)));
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
    if (req.method === 'POST' && action === 'admin-login') {
      const body=await readJson(req); const expected=process.env.ADMIN_PASSWORD;
      if(!expected || typeof body.password!=='string' || body.password!==expected) return json({error:'관리자 비밀번호가 올바르지 않습니다.'},403);
      const token=randomBytes(32).toString('hex'); await store.setJSON(`admin-session-${token}`,{expiresAt:Date.now()+SESSION_TTL_MS});
      return new Response(JSON.stringify({ok:true}),{headers:{'content-type':'application/json','set-cookie':`hc_admin=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS/1000)}`}});
    }
    if (req.method === 'GET' && action === 'admin-data') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const users=(await listAll(store,'user-')).filter(x=>x.id).map(u=>({id:u.id,username:u.username,suspended:!!u.suspended,createdAt:u.createdAt}));
      const rooms=await listRooms(store); return json({users,rooms});
    }
    if (req.method === 'POST' && action === 'admin-user') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const body=await readJson(req); const user=await store.get(`user-${String(body.userId||'')}`,{type:'json'}); if(!user) return json({error:'회원을 찾을 수 없습니다.'},404);
      user.suspended=Boolean(body.suspended); await store.setJSON(`user-${user.id}`,user); return json({ok:true});
    }
    if (req.method === 'POST' && action === 'admin-delete-room') {
      if(!await requireAdmin(store,req)) return json({error:'관리자 로그인이 필요합니다.'},403);
      const body=await readJson(req), roomId=String(body.roomId||''); const room=await getRoom(store,roomId); if(!room) return json({error:'채팅방을 찾을 수 없습니다.'},404);
      await store.delete(`room-${roomId}`); const {blobs=[]}=await store.list({prefix:`msg-${roomId}-`}); await Promise.all(blobs.map(b=>store.delete(b.key))); return json({ok:true});
    }


    if (["profile", "profile-save", "friends", "friend-request", "friend-answer", "friend-remove", "typing"].includes(action) && req.method === "POST") {
      const auth = await requireUser(store, req);
      if (!auth) return json({error:"먼저 로그인해 주세요."},401);
      const me = auth.user, body = await readJson(req);
      const view = u => ({id:u.id, username:u.username, bio:u.bio || "", color:u.color || "#293b70"});
      const findUser = async name => {
        const ref = await store.get(`user-name-${String(name || "").trim().toLowerCase()}`,{type:"json"});
        const u = ref ? await store.get(`user-${ref.id}`,{type:"json"}) : null;
        return u && !u.suspended ? u : null;
      };
      if (action === "profile-save") {
        me.bio = cleanText(body.bio,120);
        me.color = /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color : "#293b70";
        await store.setJSON(`user-${me.id}`,me);
        return json({profile:view(me)});
      }
      if (action === "profile") {
        const u = await findUser(body.username);
        return u ? json({profile:view(u)}) : json({error:"회원을 찾을 수 없습니다."},404);
      }
      if (action === "typing") {
        const roomId = String(body.roomId || "");
        const access = await requireRoomTicket(store,roomId,body.ticket);
        if (!access || access.payload.userId !== me.id) return json({error:"방 권한이 없습니다."},403);
        await getPusher().trigger(`private-room-${roomId}`,"typing",{userId:me.id,username:me.username,typing:!!body.typing});
        return json({ok:true});
      }
      if (action === "friends") {
        const rows = await listAll(store,"friend-");
        const items = [];
        for (const r of rows) {
          if (r.from !== me.id && r.to !== me.id) continue;
          const other = await store.get(`user-${r.from === me.id ? r.to : r.from}`,{type:"json"});
          if (other && !other.suspended) items.push({key:r.key, state:r.state, incoming:r.to===me.id, profile:view(other)});
        }
        return json({items});
      }
      const other = await findUser(body.username);
      if (!other || other.id === me.id) return json({error:"다른 회원의 아이디를 입력해 주세요."},400);
      const key = `friend-${[me.id,other.id].sort().join("-")}`;
      const old = await store.get(key,{type:"json"});
      if (action === "friend-request") {
        if (old) return json({error:"이미 요청했거나 친구입니다."},409);
        const record = {key,from:me.id,to:other.id,state:"pending"};
        const result = await store.setJSON(key,record,{onlyIfNew:true});
        if (result && result.modified === false) return json({error:"이미 요청이 있습니다."},409);
        return json({ok:true});
      }
      if (!old) return json({error:"요청을 찾을 수 없습니다."},404);
      if (action === "friend-answer") {
        if (old.to !== me.id || old.state !== "pending") return json({error:"처리할 요청이 없습니다."},403);
        if (body.accept === true) { old.state="accepted"; await store.setJSON(key,old); }
        else await store.delete(key);
        return json({ok:true});
      }
      await store.delete(key);
      return json({ok:true});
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
      const body = await readJson(req);
      const name = cleanText(body.name, 30);
      const password = String(body.password ?? "");
      if (!name) return json({ error: "방 이름을 입력해 주세요." }, 400);
      if (password.length > 50) return json({ error: "비밀번호는 50자 이하여야 합니다." }, 400);
      if (password && password.length < 8) return json({ error: "비밀번호는 8글자 이상으로 설정해 주세요." }, 400);

      const current = await store.list({ prefix: "room-" });
      if (current.blobs.length >= 150) return json({ error: "채팅방이 너무 많습니다. 새 방을 만들 수 없습니다." }, 429);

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
      if (!passwordMatches(password, room)) return json({ error: "비밀번호가 맞지 않습니다." }, 403);
      const cfg = getConfig();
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
      const access = await requireRoomTicket(store, roomId, ticket);
      if (!access) return json({ error: "채팅방 입장 권한이 없습니다. 다시 입장해 주세요." }, 403);
      const authorization = getPusher().authorizeChannel(socketId, channelName);
      return json(authorization);
    }

    if (req.method === "POST" && action === "history") {
      const body = await readJson(req);
      const roomId = String(body.roomId ?? "");
      const access = await requireRoomTicket(store, roomId, body.ticket);
      if (!access) return json({ error: "채팅방 입장 권한이 만료되었습니다. 다시 입장해 주세요." }, 403);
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

    if (req.method === "POST" && action === "send") {
      const body = await readJson(req);
      const roomId = String(body.roomId ?? "");
      const access = await requireRoomTicket(store, roomId, body.ticket);
      if (!access) return json({ error: "채팅방 입장 권한이 만료되었습니다. 다시 입장해 주세요." }, 403);
      if (!access.payload.username) return json({ error: "채팅방에 다시 입장해 주세요." }, 403);
      const text = cleanText(body.text, 1000);
      if (!text) return json({ error: "메시지를 입력해 주세요." }, 400);

      const createdAt = new Date().toISOString();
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
      const key = `msg-${roomId}-${Date.now().toString().padStart(13, "0")}-${message.id}`;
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
