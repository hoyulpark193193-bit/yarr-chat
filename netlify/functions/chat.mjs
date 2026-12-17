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

function makeTicket({ roomId, nickname }, secret) {
  const payload = {
    roomId,
    nickname,
    userId: randomUUID(),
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

export default async (req) => {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";
  const store = getStoreInstance();

  try {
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
      const nickname = cleanText(body.nickname, 20) || "익명";
      const room = await getRoom(store, roomId);
      if (!room) return json({ error: "채팅방을 찾을 수 없습니다." }, 404);
      if (!passwordMatches(password, room)) return json({ error: "비밀번호가 맞지 않습니다." }, 403);
      const cfg = getConfig();
      const issued = makeTicket({ roomId, nickname }, cfg.secret);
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
      const text = cleanText(body.text, 1000);
      if (!text) return json({ error: "메시지를 입력해 주세요." }, 400);

      const createdAt = new Date().toISOString();
      const message = {
        id: randomUUID(),
        roomId,
        nickname: access.payload.nickname || "익명",
        userId: access.payload.userId,
        text,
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
