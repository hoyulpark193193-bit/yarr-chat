(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const API = "/.netlify/functions/chat";

  let pusher = null;
  let activeRoom = null;
  let activeTicket = null;
  let activeChannel = null;
  let currentMessages = new Map();
  let myUserId = null;
  let currentUser = null;

  function setStatus(message, isError = false) {
    const el = $("connection");
    if (!el) return;
    el.textContent = `● ${message}`;
    el.classList.toggle("status-error", isError);
  }

  async function api(action, payload) {
    const options = payload === undefined
      ? { method: "GET", credentials: "same-origin" }
      : {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        };

    const response = await fetch(`${API}?action=${encodeURIComponent(action)}`, options);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("서버 응답을 읽지 못했습니다.");
    }
    if (!response.ok) throw new Error(data.error || `요청 실패 (${response.status})`);
    return data;
  }

  function showAccountStatus(message, isError = false) {
    const el = $("accountStatus");
    if (!el) return;
    el.textContent = message;
    el.style.color = isError ? "#ff9aa9" : "";
  }

  function setAccount(user) {
    currentUser = user || null;
    if (currentUser) {
      showAccountStatus(`로그인됨: ${currentUser.username}`);
      if ($("accountId")) $("accountId").value = currentUser.username;
      if ($("accountPw")) $("accountPw").value = "";
    } else {
      showAccountStatus("로그인이 필요합니다.");
    }
  }

  async function refreshMe() {
    try {
      const result = await api("me");
      setAccount(result.user);
    } catch (error) {
      showAccountStatus(`계정 상태 확인 실패: ${error.message}`, true);
    }
  }

  async function signup() {
    const username = $("accountId")?.value.trim() || "";
    const password = $("accountPw")?.value || "";
    if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username)) {
      showAccountStatus("아이디는 영문·숫자·_·-로 3~20자 입력해 주세요.", true);
      return;
    }
    if (password.length < 10) {
      showAccountStatus("비밀번호는 10자 이상 입력해 주세요.", true);
      return;
    }
    try {
      const result = await api("signup", { username, password });
      setAccount(result.user);
      alert("회원가입이 완료됐어요!");
    } catch (error) {
      showAccountStatus(error.message, true);
    }
  }

  async function login() {
    const username = $("accountId")?.value.trim() || "";
    const password = $("accountPw")?.value || "";
    if (!username || !password) {
      showAccountStatus("아이디와 비밀번호를 입력해 주세요.", true);
      return;
    }
    try {
      const result = await api("login", { username, password });
      setAccount(result.user);
      alert("로그인됐어요!");
    } catch (error) {
      showAccountStatus(error.message, true);
    }
  }

  async function logout() {
    try {
      await api("logout", {});
      setAccount(null);
      alert("로그아웃됐어요.");
    } catch (error) {
      showAccountStatus(error.message, true);
    }
  }

  async function adminLogin() {
    const password = prompt("관리자 비밀번호를 입력하세요.");
    if (password === null) return;
    if (!password) {
      alert("관리자 비밀번호를 입력해 주세요.");
      return;
    }
    try {
      await api("admin-login", { password });
      await refreshAdmin();
      alert("관리자 로그인 성공!");
    } catch (error) {
      alert(error.message);
    }
  }

  function makeAdminButton(label, className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.className = className || "secondary";
    button.addEventListener("click", onClick);
    return button;
  }

  async function refreshAdmin() {
    const panel = $("adminPanel");
    const content = $("adminContent");
    if (!panel || !content) return;
    try {
      const data = await api("admin-data");
      panel.classList.remove("hidden");
      content.replaceChildren();

      const usersTitle = document.createElement("strong");
      usersTitle.textContent = `회원 (${data.users.length})`;
      content.append(usersTitle);

      if (!data.users.length) {
        const empty = document.createElement("p");
        empty.textContent = "등록된 회원이 없습니다.";
        content.append(empty);
      }

      for (const user of data.users) {
        const row = document.createElement("div");
        row.className = "adminrow";
        const label = document.createElement("span");
        label.textContent = `${user.username}${user.suspended ? " (정지됨)" : ""}`;
        const button = makeAdminButton(user.suspended ? "정지 해제" : "정지", "secondary", async () => {
          try {
            await api("admin-user", { userId: user.id, suspended: !user.suspended });
            await refreshAdmin();
          } catch (error) {
            alert(error.message);
          }
        });
        row.append(label, button);
        content.append(row);
      }

      const roomsTitle = document.createElement("p");
      roomsTitle.textContent = `채팅방 (${data.rooms.length})`;
      roomsTitle.style.fontWeight = "700";
      roomsTitle.style.marginTop = "16px";
      content.append(roomsTitle);

      for (const room of data.rooms) {
        const row = document.createElement("div");
        row.className = "adminrow";
        const label = document.createElement("span");
        label.textContent = room.name;
        const button = makeAdminButton("삭제", "secondary", async () => {
          if (!confirm(`'${room.name}' 채팅방을 삭제할까요?`)) return;
          try {
            await api("admin-delete-room", { roomId: room.id });
            await loadRooms();
            await refreshAdmin();
          } catch (error) {
            alert(error.message);
          }
        });
        row.append(label, button);
        content.append(row);
      }
    } catch (error) {
      panel.classList.remove("hidden");
      content.textContent = error.message;
    }
  }

  function showEmpty(message) {
    $("messages").replaceChildren();
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = message;
    $("messages").append(empty);
  }

  function formatTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "방금";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function renderMessages() {
    const messages = [...currentMessages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const box = $("messages");
    box.replaceChildren();
    if (!messages.length) {
      showEmpty("첫 메시지를 보내 보세요!");
      return;
    }
    for (const message of messages) {
      const el = document.createElement("div");
      el.className = "msg" + (message.userId === myUserId ? " mine" : "");
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${message.nickname || "익명"} · ${formatTime(message.createdAt)}`;
      const body = document.createElement("div");
      body.className = "body";
      body.textContent = message.text || "";
      el.append(meta, body);
      box.append(el);
    }
    box.scrollTop = box.scrollHeight;
  }

  function addMessage(message) {
    if (!message?.id || message.roomId !== activeRoom?.id) return;
    currentMessages.set(message.id, message);
    renderMessages();
  }

  async function loadRooms() {
    try {
      const result = await api("rooms");
      const list = $("roomList");
      list.replaceChildren();
      if (!result.rooms.length) {
        const empty = document.createElement("div");
        empty.className = "hint";
        empty.textContent = "아직 방이 없어요. 첫 채팅방을 만들어 보세요!";
        list.append(empty);
        return;
      }
      for (const room of result.rooms) {
        const button = document.createElement("button");
        button.className = "room secondary";
        const title = document.createElement("span");
        title.textContent = `${room.private ? "🔒 " : "🌐 "}${room.name}`;
        const sub = document.createElement("small");
        sub.textContent = room.private ? "비밀번호 필요" : "공개 채팅방";
        button.append(title, sub);
        button.addEventListener("click", () => joinRoom(room));
        list.append(button);
      }
    } catch (error) {
      $("roomList").textContent = "방 목록을 불러오지 못했습니다.";
      setStatus(error.message, true);
    }
  }

  async function joinRoom(room) {
    let password = "";
    if (room.private) {
      password = prompt("채팅방 비밀번호를 입력하세요.");
      if (password === null) return;
    }
    try {
      const nickname = ($("nickname")?.value.trim() || "익명").slice(0, 20);
      const result = await api("join", { roomId: room.id, password, nickname });
      if (activeChannel) pusher.unsubscribe(activeChannel.name);
      activeRoom = result.room;
      activeTicket = result.ticket;
      myUserId = result.userId;
      currentMessages = new Map();
      $("roomTitle").textContent = room.name;
      $("roomSub").textContent = room.private ? "🔒 비밀번호 채팅방" : "🌐 공개 채팅방";
      $("messageInput").disabled = false;
      $("sendBtn").disabled = false;
      $("leaveBtn").classList.remove("hidden");
      showEmpty("채팅방에 연결하는 중...");
      setStatus("채팅방 연결 중...");
      activeChannel = pusher.subscribe(`private-room-${room.id}`);
      activeChannel.bind("new-message", addMessage);
      activeChannel.bind("pusher:subscription_succeeded", async () => {
        try {
          const history = await api("history", { roomId: room.id, ticket: activeTicket });
          if (activeRoom?.id !== room.id) return;
          for (const message of history.messages) currentMessages.set(message.id, message);
          renderMessages();
          setStatus("온라인");
        } catch (error) {
          setStatus(error.message, true);
        }
      });
      activeChannel.bind("pusher:subscription_error", () => {
        setStatus("방 인증 실패 · 다시 입장해 주세요", true);
      });
    } catch (error) {
      alert(error.message);
    }
  }

  async function createRoom() {
    const name = $("newRoom").value.trim();
    const password = $("newPass").value;
    if (!name) return alert("방 이름을 입력해 주세요.");
    if (password && password.length < 8) return alert("비밀번호는 8글자 이상으로 설정해 주세요.");
    try {
      const result = await api("create", { name, password });
      $("newRoom").value = "";
      $("newPass").value = "";
      await loadRooms();
      await joinRoom(result.room);
    } catch (error) {
      alert(error.message);
    }
  }

  async function sendMessage(event) {
    event.preventDefault();
    const text = $("messageInput").value.trim();
    if (!text || !activeRoom || !activeTicket) return;
    $("sendBtn").disabled = true;
    try {
      const result = await api("send", { roomId: activeRoom.id, ticket: activeTicket, text });
      $("messageInput").value = "";
      addMessage(result.message);
    } catch (error) {
      alert(error.message);
    } finally {
      $("sendBtn").disabled = !activeRoom;
    }
  }

  function leaveRoom() {
    if (activeChannel) pusher.unsubscribe(activeChannel.name);
    activeChannel = null;
    activeRoom = null;
    activeTicket = null;
    currentMessages = new Map();
    $("roomTitle").textContent = "채팅방을 선택하세요";
    $("roomSub").textContent = "왼쪽에서 방을 만들거나 선택하세요.";
    $("messageInput").disabled = true;
    $("sendBtn").disabled = true;
    $("leaveBtn").classList.add("hidden");
    showEmpty("채팅방에서 나왔습니다.");
    setStatus("온라인");
  }

  async function start() {
    $("signupBtn")?.addEventListener("click", signup);
    $("loginBtn")?.addEventListener("click", login);
    $("logoutBtn")?.addEventListener("click", logout);
    $("adminLoginBtn")?.addEventListener("click", adminLogin);
    $("createBtn").addEventListener("click", createRoom);
    $("refreshBtn").addEventListener("click", loadRooms);
    $("leaveBtn").addEventListener("click", leaveRoom);
    $("sendForm").addEventListener("submit", sendMessage);

    await refreshMe();

    try {
      const config = await api("config");
      if (!window.Pusher) throw new Error("Pusher 연결 라이브러리를 불러오지 못했습니다.");
      pusher = new Pusher(config.key, {
        cluster: config.cluster,
        forceTLS: true,
        channelAuthorization: {
          endpoint: `${API}?action=auth`,
          transport: "ajax",
          paramsProvider: () => ({ ticket: activeTicket || "" })
        }
      });
      pusher.connection.bind("state_change", (states) => {
        if (states.current === "connected") setStatus("온라인");
        else if (states.current === "connecting") setStatus("연결 중...");
        else if (states.current === "unavailable" || states.current === "failed") setStatus("연결을 확인해 주세요", true);
      });
      await loadRooms();
    } catch (error) {
      setStatus(error.message, true);
      $("roomList").textContent = error.message;
    }
  }

  document.addEventListener("DOMContentLoaded", start);
})();
