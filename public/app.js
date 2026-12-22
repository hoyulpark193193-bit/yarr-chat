(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const API = "/.netlify/functions/chat";
  const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
  const MAX_RENDERED_MESSAGES = 200;
  const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

  let pusher = null;
  let activeRoom = null;
  let activeTicket = null;
  let activeChannel = null;
  let currentMessages = new Map();
  let myUserId = null;
  let currentUser = null;
  let selectedFile = null;
  let selectedAvatar = null;
  let selectedAvatarPreview = null;
  let typingActive = false;
  let typingTimer = null;
  let presenceTimer = null;
  let notificationTimer = null;
  let readRefreshTimer = null;
  let roomReaders = [];
  let myReadState = null;
  let unreadBelowCount = 0;
  let knownNotificationIds = null;
  let currentNotifications = [];
  let openedProfile = null;
  const attachmentUrlCache = new Map();
  const avatarUrlCache = new Map();
  const typingUsers = new Map();

  async function api(action, payload) {
    const options = payload === undefined
      ? { method: "GET", credentials: "same-origin" }
      : {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        };
    const response = await fetch(`${API}?action=${encodeURIComponent(action)}`, options);
    let data;
    try { data = await response.json(); }
    catch { throw new Error("서버 응답을 읽지 못했습니다."); }
    if (!response.ok) throw new Error(data.error || `요청 실패 (${response.status})`);
    return data;
  }

  function setStatus(message, isError = false) {
    const el = $("connection");
    if (!el) return;
    el.textContent = `● ${message}`;
    el.classList.toggle("status-error", isError);
  }

  function showAccountStatus(message, isError = false) {
    const el = $("accountStatus");
    if (!el) return;
    el.textContent = message;
    el.style.color = isError ? "#ff9aa9" : "";
  }

  function setAccount(user) {
    const nextUser = user || null;
    if (activeRoom && (!nextUser || (currentUser && nextUser && currentUser.id !== nextUser.id))) leaveRoom();
    if (!nextUser || (currentUser && nextUser && currentUser.id !== nextUser.id)) {
      selectedAvatar = null;
      clearSelectedAvatarPreview();
      if ($("profileAvatarInput")) $("profileAvatarInput").value = "";
      if ($("avatarSelection")) $("avatarSelection").textContent = "선택한 사진 없음";
      if ($("profileBioInput")) $("profileBioInput").value = "";
    }
    currentUser = nextUser;
    $("quickActions").classList.toggle("hidden", !currentUser);
    if (currentUser) {
      showAccountStatus(`로그인됨: ${currentUser.username}`);
      $("accountId").value = currentUser.username;
      $("accountPw").value = "";
    } else {
      showAccountStatus("로그인이 필요합니다.");
      $("featurePanel").classList.add("hidden");
      closeProfile();
      currentNotifications = [];
      knownNotificationIds = null;
      updateNotificationBadge();
      $("friendList").replaceChildren();
      $("notificationList").replaceChildren();
      $("adminPanel").classList.add("hidden");
      clearAvatarUrlCache();
    }
  }

  async function refreshMe() {
    try {
      const result = await api("me");
      setAccount(result.user);
      if (result.user) await afterLogin();
    } catch (error) {
      showAccountStatus(`계정 상태 확인 실패: ${error.message}`, true);
    }
  }

  async function afterLogin() {
    await Promise.allSettled([refreshFriends(false), refreshNotifications(false)]);
    updateBrowserNotificationStatus();
  }

  async function signup() {
    const username = $("accountId").value.trim();
    const password = $("accountPw").value;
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
      await afterLogin();
      alert("회원가입이 완료됐어요!");
    } catch (error) { showAccountStatus(error.message, true); }
  }

  async function login() {
    const username = $("accountId").value.trim();
    const password = $("accountPw").value;
    if (!username || !password) {
      showAccountStatus("아이디와 비밀번호를 입력해 주세요.", true);
      return;
    }
    try {
      const result = await api("login", { username, password });
      setAccount(result.user);
      await afterLogin();
      alert("로그인됐어요!");
    } catch (error) { showAccountStatus(error.message, true); }
  }

  async function logout() {
    try {
      if (activeRoom) leaveRoom();
      await api("logout", {});
      setAccount(null);
      alert("로그아웃됐어요.");
    } catch (error) { showAccountStatus(error.message, true); }
  }

  async function adminLogin() {
    const password = prompt("관리자 비밀번호를 입력하세요.");
    if (password === null) return;
    if (!password) return alert("관리자 비밀번호를 입력해 주세요.");
    try {
      await api("admin-login", { password });
      await refreshAdmin();
      alert("관리자 로그인 성공!");
    } catch (error) { alert(error.message); }
  }

  function makeButton(label, className, onClick) {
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
        const button = makeButton(user.suspended ? "정지 해제" : "정지", "secondary smallbtn", async () => {
          try { await api("admin-user", { userId: user.id, suspended: !user.suspended }); await refreshAdmin(); }
          catch (error) { alert(error.message); }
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
        const button = makeButton("삭제", "secondary smallbtn", async () => {
          if (!confirm(`'${room.name}' 채팅방을 삭제할까요?`)) return;
          try { await api("admin-delete-room", { roomId: room.id }); await loadRooms(); await refreshAdmin(); }
          catch (error) { alert(error.message); }
        });
        row.append(label, button);
        content.append(row);
      }
    } catch (error) {
      panel.classList.remove("hidden");
      content.textContent = error.message;
    }
  }

  function formatTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "방금";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function formatDateTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "방금";
    return date.toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function formatBytes(value) {
    if (value < 1024) return `${value}B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
    return `${(value / (1024 * 1024)).toFixed(1)}MB`;
  }

  function clearObjectUrlCache(cache) {
    const values = [...cache.values()];
    cache.clear();
    for (const value of values) URL.revokeObjectURL(value);
  }
  function clearAttachmentUrlCache() { clearObjectUrlCache(attachmentUrlCache); }
  function clearAvatarUrlCache() { clearObjectUrlCache(avatarUrlCache); }

  async function getAttachmentUrl(attachment, roomId, ticket) {
    const cacheKey = `${roomId}:${attachment.id}`;
    if (attachmentUrlCache.has(cacheKey)) return attachmentUrlCache.get(cacheKey);
    const response = await fetch(`${API}?action=attachment-get`, {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomId, ticket, attachmentId: attachment.id }),
    });
    if (!response.ok) {
      let message = "첨부 파일을 불러오지 못했습니다.";
      try { message = (await response.json()).error || message; } catch {}
      throw new Error(message);
    }
    const url = URL.createObjectURL(await response.blob());
    attachmentUrlCache.set(cacheKey, url);
    return url;
  }

  async function getAvatarUrl(profile) {
    if (!profile?.hasAvatar) return null;
    const cacheKey = `${profile.username}:${profile.avatarUpdatedAt || "1"}`;
    if (avatarUrlCache.has(cacheKey)) return avatarUrlCache.get(cacheKey);
    const response = await fetch(`${API}?action=profile-avatar`, {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: profile.username }),
    });
    if (!response.ok) return null;
    const url = URL.createObjectURL(await response.blob());
    avatarUrlCache.set(cacheKey, url);
    return url;
  }

  function setAvatarDisplay(image, fallback, url, username) {
    if (url) {
      image.src = url;
      image.classList.remove("hidden");
      fallback.classList.add("hidden");
    } else {
      image.removeAttribute("src");
      image.classList.add("hidden");
      fallback.textContent = (username || "?").slice(0, 1).toUpperCase();
      fallback.classList.remove("hidden");
    }
  }

  async function presence(leave = false) {
    if (!activeRoom || !activeTicket) return;
    const roomId = activeRoom.id;
    try {
      const data = await api("presence", { roomId, ticket: activeTicket, leave });
      if (!leave && activeRoom?.id === roomId) $("onlineCount").textContent = `현재 접속 ${data.count}명`;
    } catch { /* 다음 주기에 재시도 */ }
  }

  function showTyping() {
    const now = Date.now();
    for (const [id, value] of typingUsers) if (value.until < now) typingUsers.delete(id);
    const names = [...typingUsers.values()].map(value => value.name);
    $("typingStatus").textContent = names.length === 1
      ? `${names[0]}님이 입력 중...`
      : names.length > 1 ? `${names.length}명이 입력 중...` : "";
  }

  function typingEvent(value) {
    if (value.userId === myUserId) return;
    if (!value.typing) typingUsers.delete(value.userId);
    else typingUsers.set(value.userId, { name: value.username, until: Date.now() + 4500 });
    showTyping();
  }

  function sendTyping(typing) {
    if (!activeRoom || !activeTicket || typing === typingActive) return;
    typingActive = typing;
    api("typing", { roomId: activeRoom.id, ticket: activeTicket, typing }).catch(() => {});
  }

  function isNearBottom() {
    const box = $("messages");
    return box.scrollHeight - box.scrollTop - box.clientHeight < 110;
  }

  function getLastVisibleMessageId() {
    const box = $("messages");
    const bounds = box.getBoundingClientRect();
    const elements = [...box.querySelectorAll(".msg[data-message-id]")];
    let lastId = null;
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom > bounds.top + 4 && rect.top < bounds.bottom - 4) lastId = element.dataset.messageId;
    }
    return lastId;
  }

  function getFirstUnreadIndex(messages) {
    if (!myReadState || !messages.length) return -1;
    let readIndex = -1;
    if (myReadState.lastReadMessageId) {
      readIndex = messages.findIndex(message => message.id === myReadState.lastReadMessageId);
    }
    if (readIndex < 0 && myReadState.lastReadAt) {
      readIndex = messages.reduce((last, message, index) => message.createdAt <= myReadState.lastReadAt ? index : last, -1);
    }
    return messages.findIndex((message, index) => index > readIndex && message.userId !== myUserId);
  }

  function updateNewMessageButton() {
    const button = $("jumpLatestBtn");
    if (!button) return;
    if (unreadBelowCount > 0) {
      button.textContent = `새 메시지 ${unreadBelowCount}개 · 최신으로 ↓`;
      button.classList.remove("hidden");
    } else {
      button.classList.add("hidden");
    }
  }

  function jumpToLatest(markRead = true) {
    const box = $("messages");
    box.scrollTop = box.scrollHeight;
    unreadBelowCount = 0;
    updateNewMessageButton();
    if (markRead) scheduleReadRefresh(true);
  }

  function handleMessagesScroll() {
    if (isNearBottom()) {
      unreadBelowCount = 0;
      updateNewMessageButton();
    }
    scheduleReadRefresh(true);
  }

  async function refreshReadState(mark = false, messageId = null) {
    if (!activeRoom || !activeTicket || document.visibilityState !== "visible") return;
    const roomId = activeRoom.id;
    const lastReadMessageId = mark ? (messageId || getLastVisibleMessageId()) : null;
    if (mark && !lastReadMessageId) return;
    try {
      const result = await api("read-state", { roomId, ticket: activeTicket, mark, lastReadMessageId });
      if (activeRoom?.id !== roomId) return;
      roomReaders = result.readers || [];
      myReadState = result.myRead || myReadState;
      renderMessages({ preserveScroll: true });
    } catch { /* 읽음 표시는 다음 갱신 때 다시 시도 */ }
  }

  function scheduleReadRefresh(mark = true) {
    clearTimeout(readRefreshTimer);
    readRefreshTimer = setTimeout(() => refreshReadState(mark), 750);
  }

  function renderMessages(options = {}) {
    const messages = [...currentMessages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const box = $("messages");
    const oldScrollTop = box.scrollTop;
    const wasAtBottom = options.forceBottom || isNearBottom();
    const firstUnreadIndex = getFirstUnreadIndex(messages);
    box.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "첫 메시지를 보내 보세요!";
      box.append(empty);
      unreadBelowCount = 0;
      updateNewMessageButton();
      return;
    }
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (index === firstUnreadIndex) {
        const marker = document.createElement("div");
        marker.className = "unread-divider";
        marker.dataset.unreadDivider = "true";
        marker.textContent = "여기부터 안 읽은 메시지";
        box.append(marker);
      }
      const el = document.createElement("div");
      const mine = message.userId === myUserId;
      el.className = "msg" + (mine ? " mine" : "");
      el.dataset.messageId = message.id;
      const meta = document.createElement("div");
      meta.className = "meta";
      const profile = document.createElement("button");
      profile.type = "button";
      profile.className = "userlink";
      profile.textContent = message.username || message.nickname || "익명";
      profile.addEventListener("click", () => openProfile(profile.textContent));
      meta.replaceChildren(profile, document.createTextNode(` · ${formatTime(message.createdAt)}`));
      const body = document.createElement("div");
      body.className = "body";
      body.textContent = message.text || "";
      if (/^#[0-9a-f]{6}$/i.test(message.color || "")) el.style.backgroundColor = message.color;
      el.append(meta);
      if (message.text) el.append(body);
      if (message.attachment?.id) {
        const attachmentBox = document.createElement("div");
        attachmentBox.className = "attachment";
        const loading = document.createElement("span");
        loading.className = "file-note";
        loading.textContent = `첨부 파일 불러오는 중: ${message.attachment.name}`;
        attachmentBox.append(loading);
        el.append(attachmentBox);
        getAttachmentUrl(message.attachment, message.roomId, activeTicket).then(url => {
          if (!attachmentBox.isConnected) return;
          const link = document.createElement("a");
          link.href = url;
          link.rel = "noopener noreferrer";
          if (message.attachment.kind === "image") {
            link.target = "_blank";
            const image = document.createElement("img");
            image.className = "attachment-image";
            image.alt = message.attachment.name || "첨부 이미지";
            image.loading = "lazy";
            image.src = url;
            link.append(image);
          } else {
            link.download = message.attachment.name || "첨부파일";
            link.textContent = `📎 ${message.attachment.name || "첨부파일"} (${formatBytes(message.attachment.size || 0)})`;
          }
          attachmentBox.replaceChildren(link);
        }).catch(() => {
          if (attachmentBox.isConnected) attachmentBox.textContent = "첨부 파일을 불러오지 못했습니다.";
        });
      }
      if (mine) {
        const count = roomReaders.filter(reader => {
          if (reader.userId === myUserId) return false;
          if (reader.lastReadMessageId) {
            const readerIndex = messages.findIndex(item => item.id === reader.lastReadMessageId);
            if (readerIndex >= 0) return readerIndex >= index;
          }
          return Boolean(reader.lastReadAt && reader.lastReadAt >= message.createdAt);
        }).length;
        const receipt = document.createElement("div");
        receipt.className = "read-receipt";
        receipt.textContent = `읽음 ${count}`;
        el.append(receipt);
      }
      box.append(el);
    }
    if (options.forceBottom) unreadBelowCount = 0;
    if (options.restoreReadPosition && firstUnreadIndex >= 0) {
      const marker = box.querySelector("[data-unread-divider]");
      if (marker) box.scrollTop += marker.getBoundingClientRect().top - box.getBoundingClientRect().top - 12;
    } else if (options.forceBottom || wasAtBottom) {
      box.scrollTop = box.scrollHeight;
    } else {
      box.scrollTop = oldScrollTop;
    }
    updateNewMessageButton();
  }

  function addMessage(message) {
    if (!message?.id || message.roomId !== activeRoom?.id) return;
    const isNew = !currentMessages.has(message.id);
    const wasAtBottom = isNearBottom();
    const mine = message.userId === myUserId;
    currentMessages.set(message.id, message);
    if (currentMessages.size > MAX_RENDERED_MESSAGES) {
      const ordered = [...currentMessages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const oldMessage of ordered.slice(0, ordered.length - MAX_RENDERED_MESSAGES)) currentMessages.delete(oldMessage.id);
    }
    if (isNew && !mine && !wasAtBottom) unreadBelowCount += 1;
    renderMessages({ forceBottom: mine || wasAtBottom });
    if (isNew && wasAtBottom && document.visibilityState === "visible") scheduleReadRefresh(true);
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
      $("roomList").textContent = "채팅방을 불러오지 못했습니다.";
      setStatus(error.message, true);
    }
  }

  async function joinRoom(room) {
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    let password = "";
    if (room.private && !room.direct) {
      password = prompt("채팅방 비밀번호를 입력하세요.");
      if (password === null) return;
    }
    try {
      const result = await api("join", { roomId: room.id, password });
      if (activeRoom) { presence(true); sendTyping(false); }
      clearInterval(presenceTimer);
      clearAttachmentUrlCache();
      clearSelectedFile();
      typingUsers.clear();
      typingActive = false;
      showTyping();
      if (activeChannel) pusher.unsubscribe(activeChannel.name);
      activeRoom = result.room;
      activeTicket = result.ticket;
      myUserId = result.userId;
      roomReaders = [];
      myReadState = null;
      unreadBelowCount = 0;
      updateNewMessageButton();
      currentMessages = new Map();
      $("roomTitle").textContent = result.room.name;
      $("roomSub").textContent = result.room.direct ? "👤 친구와의 1:1 대화" : result.room.private ? "🔒 비밀번호 채팅방" : "🌐 공개 채팅방";
      $("messageInput").disabled = false;
      $("sendBtn").disabled = false;
      $("attachBtn").disabled = false;
      $("leaveBtn").classList.remove("hidden");
      showEmptyMessage("채팅방에 연결하는 중...");
      setStatus("채팅방 연결 중...");
      activeChannel = pusher.subscribe(`private-room-${result.room.id}`);
      activeChannel.bind("new-message", addMessage);
      activeChannel.bind("typing", typingEvent);
      activeChannel.bind("read-state", value => {
        if (value.userId !== myUserId) refreshReadState(false);
      });
      activeChannel.bind("pusher:subscription_succeeded", async () => {
        clearInterval(presenceTimer);
        await presence();
        presenceTimer = setInterval(() => presence(), 10000);
        try {
          const history = await api("history", { roomId: result.room.id, ticket: activeTicket });
          if (activeRoom?.id !== result.room.id) return;
          for (const message of history.messages) currentMessages.set(message.id, message);
          await refreshReadState(false);
          renderMessages({ restoreReadPosition: true });
          setStatus("온라인");
        } catch (error) { setStatus(error.message, true); }
      });
      activeChannel.bind("pusher:subscription_error", () => setStatus("방 인증 실패 · 다시 입장해 주세요", true));
    } catch (error) { alert(error.message); }
  }

  function showEmptyMessage(message) {
    $("messages").replaceChildren();
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = message;
    $("messages").append(empty);
  }

  async function createRoom() {
    const name = $("newRoom").value.trim();
    const password = $("newPass").value;
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    if (!name) return alert("방 이름을 입력해 주세요.");
    if (password && password.length < 8) return alert("비밀번호는 8글자 이상으로 설정해 주세요.");
    try {
      const result = await api("create", { name, password });
      $("newRoom").value = "";
      $("newPass").value = "";
      await loadRooms();
      await joinRoom(result.room);
    } catch (error) { alert(error.message); }
  }

  function clearSelectedFile() {
    selectedFile = null;
    $("fileInput").value = "";
    $("attachmentSelection").textContent = "이미지·파일 최대 4MB";
    $("attachmentSelection").title = "";
  }

  function selectAttachmentFile(file) {
    if (!file) return clearSelectedFile();
    const allowed = /\.(jpe?g|png|gif|webp|pdf|txt|csv|zip|docx|xlsx|pptx)$/i.test(file.name);
    if (!allowed) { alert("이미지, PDF, TXT, CSV, ZIP, DOCX, XLSX, PPTX 파일만 첨부할 수 있어요."); return clearSelectedFile(); }
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) { alert("첨부 파일은 0보다 크고 4MB 이하여야 해요."); return clearSelectedFile(); }
    selectedFile = file;
    $("attachmentSelection").textContent = `${file.name} (${formatBytes(file.size)})`;
    $("attachmentSelection").title = file.name;
  }

  async function uploadAttachment(file, text) {
    const form = new FormData();
    form.append("roomId", activeRoom.id);
    form.append("ticket", activeTicket);
    form.append("text", text);
    form.append("file", file, file.name);
    const response = await fetch(`${API}?action=upload`, { method: "POST", credentials: "same-origin", body: form });
    let data;
    try { data = await response.json(); }
    catch { throw new Error("파일 업로드 응답을 읽지 못했습니다."); }
    if (!response.ok) throw new Error(data.error || `파일 업로드 실패 (${response.status})`);
    return data.message;
  }

  async function sendMessage(event) {
    event.preventDefault();
    const text = $("messageInput").value.trim();
    const file = selectedFile;
    if ((!text && !file) || !activeRoom || !activeTicket) return;
    $("sendBtn").disabled = true;
    $("attachBtn").disabled = true;
    try {
      const message = file
        ? await uploadAttachment(file, text)
        : (await api("send", { roomId: activeRoom.id, ticket: activeTicket, text })).message;
      sendTyping(false);
      $("messageInput").value = "";
      addMessage(message);
      if (file) clearSelectedFile();
      scheduleReadRefresh(true);
    } catch (error) { alert(error.message); }
    finally {
      $("sendBtn").disabled = !activeRoom;
      $("attachBtn").disabled = !activeRoom;
    }
  }

  function leaveRoom() {
    if (!activeRoom) return;
    presence(true);
    clearInterval(presenceTimer);
    clearTimeout(typingTimer);
    clearTimeout(readRefreshTimer);
    sendTyping(false);
    clearAttachmentUrlCache();
    clearSelectedFile();
    typingUsers.clear();
    typingActive = false;
    showTyping();
    if (activeChannel) pusher.unsubscribe(activeChannel.name);
    activeChannel = null;
    activeRoom = null;
    activeTicket = null;
    myUserId = currentUser?.id || null;
    currentMessages = new Map();
    roomReaders = [];
    myReadState = null;
    unreadBelowCount = 0;
    updateNewMessageButton();
    $("roomTitle").textContent = "채팅방을 선택하세요";
    $("roomSub").textContent = "왼쪽에서 방을 만들거나 선택하세요.";
    $("onlineCount").textContent = "";
    $("messageInput").disabled = true;
    $("sendBtn").disabled = true;
    $("attachBtn").disabled = true;
    $("leaveBtn").classList.add("hidden");
    showEmptyMessage("채팅방에서 나왔습니다.");
    setStatus("온라인");
  }

  function closeProfile() {
    $("profileCard").classList.add("hidden");
    $("profileBackdrop").classList.add("hidden");
    openedProfile = null;
  }

  async function openProfile(username) {
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    try {
      const { profile, isFriend, friendship } = await api("profile", { username });
      openedProfile = { ...profile, isFriend: !!isFriend, friendship };
      $("profileName").textContent = profile.username;
      $("profileBio").textContent = profile.bio || "자기소개가 없습니다.";
      $("profileCard").style.backgroundColor = "#14223a";
      $("profileCard").classList.remove("hidden");
      $("profileBackdrop").classList.remove("hidden");
      const avatarUrl = await getAvatarUrl(profile);
      setAvatarDisplay($("otherAvatarPreview"), $("otherAvatarFallback"), avatarUrl, profile.username);
      const isMe = profile.username === currentUser.username;
      $("profileAdd").classList.toggle("hidden", isMe || !!isFriend || !!friendship);
      $("profileChat").classList.toggle("hidden", isMe || !isFriend);
      $("profileInvite").classList.toggle("hidden", isMe || !isFriend);
    } catch (error) { alert(error.message); }
  }

  async function openDirectChat(username) {
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    try {
      const { room } = await api("friend-chat", { username });
      closeProfile();
      await joinRoom(room);
      document.querySelector(".chat")?.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (error) { alert(error.message); }
  }

  async function saveProfile() {
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    try {
      await api("profile-save", { bio: $("profileBioInput").value, color: $("profileColorInput").value });
      if (selectedAvatar) {
        const form = new FormData();
        form.append("file", selectedAvatar, selectedAvatar.name);
        const response = await fetch(`${API}?action=profile-avatar-upload`, { method: "POST", credentials: "same-origin", body: form });
        let data;
        try { data = await response.json(); } catch { throw new Error("프로필 사진 업로드 응답을 읽지 못했습니다."); }
        if (!response.ok) throw new Error(data.error || "프로필 사진을 업로드하지 못했습니다.");
        selectedAvatar = null;
        if (selectedAvatarPreview) URL.revokeObjectURL(selectedAvatarPreview);
        selectedAvatarPreview = null;
        $("profileAvatarInput").value = "";
        $("avatarSelection").textContent = "선택한 사진 없음";
        clearAvatarUrlCache();
        const url = await getAvatarUrl(data.profile);
        setAvatarDisplay($("myAvatarPreview"), $("myAvatarFallback"), url, data.profile.username);
      }
      const { profile } = await api("profile", { username: currentUser.username });
      $("myProfileUsername").textContent = profile.username;
      $("profileBioInput").value = profile.bio;
      $("profileColorInput").value = profile.color;
      if (profile.hasAvatar && !$("myAvatarPreview").src) {
        const url = await getAvatarUrl(profile);
        setAvatarDisplay($("myAvatarPreview"), $("myAvatarFallback"), url, profile.username);
      }
      alert("프로필을 저장했어요!");
    } catch (error) { alert(error.message); }
  }

  async function loadMyProfile() {
    if (!currentUser) return;
    try {
      const { profile } = await api("profile", { username: currentUser.username });
      $("myProfileUsername").textContent = profile.username;
      $("profileBioInput").value = profile.bio;
      $("profileColorInput").value = profile.color;
      const url = await getAvatarUrl(profile);
      setAvatarDisplay($("myAvatarPreview"), $("myAvatarFallback"), url, profile.username);
    } catch (error) { alert(error.message); }
  }

  async function refreshFriends(showErrors = true) {
    if (!currentUser) return;
    try {
      const { items } = await api("friends", {});
      const list = $("friendList");
      list.replaceChildren();
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "hint";
        empty.textContent = "친구나 친구 요청이 없습니다. 아이디를 검색해 보세요.";
        list.append(empty);
      }
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "list-row";
        const main = document.createElement("div");
        main.className = "list-main";
        const avatar = document.createElement("img");
        avatar.className = "avatar small hidden";
        avatar.alt = `${item.profile.username} 프로필 사진`;
        const fallback = document.createElement("div");
        fallback.className = "avatar-fallback avatar small";
        fallback.textContent = item.profile.username.slice(0, 1).toUpperCase();
        const details = document.createElement("div");
        const name = makeButton(item.profile.username, "userlink", () => openProfile(item.profile.username));
        const sub = document.createElement("div");
        sub.className = "list-sub";
        sub.textContent = item.state === "accepted" ? "친구 · 1:1 대화 가능" : item.incoming ? "받은 친구 요청" : "보낸 친구 요청";
        details.append(name, sub);
        main.append(avatar, fallback, details);
        getAvatarUrl(item.profile).then(url => {
          if (!url || !avatar.isConnected) return;
          avatar.src = url;
          avatar.classList.remove("hidden");
          fallback.classList.add("hidden");
        }).catch(() => {});
        const actions = document.createElement("div");
        actions.className = "list-buttons";
        const addAction = (label, action, extra = {}, className = "secondary smallbtn") => {
          actions.append(makeButton(label, className, async () => {
            if (action === "friend-remove" && !confirm(`${item.profile.username}님과의 친구 관계/요청을 삭제할까요?`)) return;
            try {
              await api(action, { username: item.profile.username, ...extra });
              await refreshFriends(false);
              await refreshNotifications(false);
            } catch (error) { alert(error.message); }
          }));
        };
        if (item.state === "pending" && item.incoming) {
          addAction("수락", "friend-answer", { accept: true });
          addAction("거절", "friend-answer", { accept: false }, "danger smallbtn");
        } else if (item.state === "accepted") {
          actions.append(makeButton("1:1 대화", "smallbtn", () => openDirectChat(item.profile.username)));
          actions.append(makeButton("프로필", "secondary smallbtn", () => openProfile(item.profile.username)));
          addAction("친구 삭제", "friend-remove", {}, "danger smallbtn");
        } else {
          addAction("요청 취소", "friend-remove");
          actions.append(makeButton("프로필", "secondary smallbtn", () => openProfile(item.profile.username)));
        }
        row.append(main, actions);
        list.append(row);
      }
    } catch (error) { if (showErrors) alert(error.message); }
  }

  function openFeaturePage(page) {
    if (!currentUser) return alert("먼저 로그인해 주세요.");
    $("featurePanel").classList.remove("hidden");
    for (const name of ["profile", "friends", "notifications"]) {
      $(`${name}Page`).classList.toggle("hidden", name !== page);
      const tab = document.querySelector(`[data-page="${name}"]`);
      tab.classList.toggle("active", name === page);
    }
    if (page === "profile") loadMyProfile();
    if (page === "friends") refreshFriends();
    if (page === "notifications") refreshNotifications(false);
    $("featurePanel").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function updateNotificationBadge() {
    const unread = currentNotifications.filter(item => !item.readAt).length;
    const badge = $("notificationBadge");
    badge.textContent = String(unread);
    badge.classList.toggle("hidden", unread === 0);
  }

  function updateBrowserNotificationStatus() {
    const status = $("browserNotificationStatus");
    const button = $("enableBrowserNotificationsBtn");
    if (!("Notification" in window)) {
      status.textContent = "이 브라우저에서는 알림 기능을 지원하지 않습니다.";
      button.disabled = true;
      return;
    }
    if (Notification.permission === "granted") {
      status.textContent = "브라우저 알림이 허용되어 있습니다.";
      button.textContent = "브라우저 알림 허용됨";
    } else if (Notification.permission === "denied") {
      status.textContent = "브라우저 알림이 차단되어 있습니다. 브라우저 사이트 설정에서 허용할 수 있어요.";
      button.textContent = "브라우저 설정 확인";
    } else {
      status.textContent = "브라우저 알림은 허용한 경우에만 표시됩니다. 사이트 내 알림은 별도로 확인할 수 있어요.";
      button.textContent = "브라우저 알림 켜기";
    }
  }

  function showBrowserNotification(item) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const notification = new Notification("HOYULCRAZY", { body: item.message, tag: `hoyulcrazy-${item.id}` });
      notification.onclick = () => { window.focus(); openFeaturePage("notifications"); notification.close(); };
    } catch { /* 일부 브라우저는 페이지 알림을 제한할 수 있음 */ }
  }

  function renderNotifications() {
    const list = $("notificationList");
    list.replaceChildren();
    if (!currentNotifications.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = "새 알림이 없습니다.";
      list.append(empty);
      return;
    }
    for (const item of currentNotifications) {
      const row = document.createElement("div");
      row.className = `list-row notification${item.readAt ? "" : " unread"}`;
      const main = document.createElement("div");
      main.className = "list-main";
      const textBox = document.createElement("div");
      const message = document.createElement("div");
      message.className = "notification-text";
      message.textContent = item.message;
      const time = document.createElement("div");
      time.className = "notification-time";
      time.textContent = formatDateTime(item.createdAt);
      textBox.append(message, time);
      main.append(textBox);
      const actions = document.createElement("div");
      actions.className = "list-buttons";
      if (item.type === "game-invite" && item.data?.inviteId && !item.data?.status) {
        actions.append(makeButton("수락", "smallbtn", async () => answerGameInvite(item, true)));
        actions.append(makeButton("거절", "danger smallbtn", async () => answerGameInvite(item, false)));
      }
      if (item.type === "friend-request") {
        actions.append(makeButton("요청 확인", "secondary smallbtn", async () => {
          try { await api("notification-read", { id: item.id }); await refreshNotifications(false); openFeaturePage("friends"); }
          catch (error) { alert(error.message); }
        }));
      }
      if (!item.readAt) {
        actions.append(makeButton("읽음", "secondary smallbtn", async () => {
          try { await api("notification-read", { id: item.id }); await refreshNotifications(false); }
          catch (error) { alert(error.message); }
        }));
      }
      row.append(main, actions);
      list.append(row);
    }
  }

  async function refreshNotifications(notifyBrowser = true) {
    if (!currentUser) return;
    try {
      const { notifications } = await api("notifications");
      currentNotifications = notifications || [];
      if (knownNotificationIds === null) knownNotificationIds = new Set(currentNotifications.map(item => item.id));
      else if (notifyBrowser) {
        for (const item of currentNotifications) {
          if (!knownNotificationIds.has(item.id)) showBrowserNotification(item);
        }
        for (const item of currentNotifications) knownNotificationIds.add(item.id);
      }
      updateNotificationBadge();
      renderNotifications();
    } catch (error) {
      if (error.message.includes("로그인")) setAccount(null);
    }
  }

  async function answerGameInvite(item, accept) {
    try {
      await api("game-invite-answer", { inviteId: item.data.inviteId, accept });
      await refreshNotifications(false);
      alert(accept ? "게임 초대를 수락했어요. 실제 게임 연결 기능은 별도 업데이트가 필요합니다." : "게임 초대를 거절했어요.");
    } catch (error) { alert(error.message); }
  }

  async function sendGameInvite() {
    if (!openedProfile || !currentUser) return;
    const targetName = openedProfile.username;
    try {
      await api("game-invite", { username: targetName });
      closeProfile();
      alert(`${targetName}님에게 게임 초대를 보냈어요.`);
    } catch (error) { alert(error.message); }
  }

  function clearSelectedAvatarPreview() {
    if (selectedAvatarPreview) URL.revokeObjectURL(selectedAvatarPreview);
    selectedAvatarPreview = null;
  }

  async function start() {
    $("signupBtn").addEventListener("click", signup);
    $("loginBtn").addEventListener("click", login);
    $("logoutBtn").addEventListener("click", logout);
    $("adminLoginBtn").addEventListener("click", adminLogin);
    $("createBtn").addEventListener("click", createRoom);
    $("refreshBtn").addEventListener("click", loadRooms);
    $("leaveBtn").addEventListener("click", leaveRoom);
    $("sendForm").addEventListener("submit", sendMessage);
    $("messages").addEventListener("scroll", handleMessagesScroll, { passive: true });
    $("jumpLatestBtn").addEventListener("click", () => jumpToLatest(true));

    $("attachBtn").addEventListener("click", () => { if (activeRoom) $("fileInput").click(); });
    $("fileInput").addEventListener("change", () => selectAttachmentFile($("fileInput").files?.[0] || null));
    const chatSurface = document.querySelector(".chat");
    chatSurface.addEventListener("dragover", event => {
      event.preventDefault();
      if (activeRoom) chatSurface.classList.add("dragover");
    });
    chatSurface.addEventListener("dragleave", event => {
      if (!chatSurface.contains(event.relatedTarget)) chatSurface.classList.remove("dragover");
    });
    chatSurface.addEventListener("drop", event => {
      event.preventDefault();
      chatSurface.classList.remove("dragover");
      if (!activeRoom) return;
      selectAttachmentFile(event.dataTransfer?.files?.[0] || null);
    });
    $("messageInput").addEventListener("paste", event => {
      if (!activeRoom) return;
      const pastedFile = [...(event.clipboardData?.items || [])].find(item => item.kind === "file")?.getAsFile();
      if (pastedFile) selectAttachmentFile(pastedFile);
    });

    $("messageInput").addEventListener("input", () => {
      if (!activeRoom) return;
      const hasText = !!$("messageInput").value.trim();
      sendTyping(hasText);
      clearTimeout(typingTimer);
      if (hasText) typingTimer = setTimeout(() => sendTyping(false), 2200);
    });
    setInterval(showTyping, 1000);

    $("profilePageBtn").addEventListener("click", () => openFeaturePage("profile"));
    $("friendsPageBtn").addEventListener("click", () => openFeaturePage("friends"));
    $("notificationsPageBtn").addEventListener("click", () => openFeaturePage("notifications"));
    document.querySelectorAll("[data-page]").forEach(button => button.addEventListener("click", () => openFeaturePage(button.dataset.page)));
    $("featureClose").addEventListener("click", () => $("featurePanel").classList.add("hidden"));
    $("friendSearchBtn").addEventListener("click", () => {
      const username = $("friendSearchId").value.trim();
      if (!username) return alert("검색할 아이디를 입력해 주세요.");
      openProfile(username);
    });
    $("friendSearchId").addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault(); $("friendSearchBtn").click(); }
    });
    $("friendRefresh").addEventListener("click", () => refreshFriends());
    $("profileAdd").addEventListener("click", async () => {
      if (!openedProfile) return;
      try {
        await api("friend-request", { username: openedProfile.username });
        openedProfile.friendship = { state: "pending", incoming: false };
        $("profileAdd").classList.add("hidden");
        await refreshFriends(false);
        await refreshNotifications(false);
        alert("친구 요청을 보냈어요.");
      } catch (error) { alert(error.message); }
    });
    $("profileInvite").addEventListener("click", sendGameInvite);
    $("profileChat").addEventListener("click", () => { if (openedProfile) openDirectChat(openedProfile.username); });
    $("profileClose").addEventListener("click", closeProfile);
    $("profileBackdrop").addEventListener("click", closeProfile);

    $("chooseAvatarBtn").addEventListener("click", () => $("profileAvatarInput").click());
    $("profileAvatarInput").addEventListener("change", () => {
      const file = $("profileAvatarInput").files?.[0] || null;
      if (!file) return;
      if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size <= 0 || file.size > MAX_AVATAR_BYTES) {
        alert("JPG, PNG, WEBP 이미지 중 2MB 이하 파일만 선택해 주세요.");
        $("profileAvatarInput").value = "";
        return;
      }
      selectedAvatar = file;
      clearSelectedAvatarPreview();
      selectedAvatarPreview = URL.createObjectURL(file);
      $("myAvatarPreview").src = selectedAvatarPreview;
      $("myAvatarPreview").classList.remove("hidden");
      $("myAvatarFallback").classList.add("hidden");
      $("avatarSelection").textContent = `${file.name} (${formatBytes(file.size)}) · 저장 버튼을 눌러 주세요.`;
    });
    $("saveProfileBtn").addEventListener("click", saveProfile);

    $("enableBrowserNotificationsBtn").addEventListener("click", async () => {
      if (!("Notification" in window)) return updateBrowserNotificationStatus();
      if (Notification.permission === "denied") return alert("브라우저 설정에서 이 사이트의 알림을 허용해 주세요.");
      try { await Notification.requestPermission(); } catch {}
      updateBrowserNotificationStatus();
    });
    $("markAllNotificationsBtn").addEventListener("click", async () => {
      try { await api("notification-read-all", {}); await refreshNotifications(false); }
      catch (error) { alert(error.message); }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && activeRoom) scheduleReadRefresh(true);
      if (document.visibilityState === "visible" && currentUser) refreshNotifications(true);
    });
    window.addEventListener("focus", () => {
      if (activeRoom) scheduleReadRefresh(true);
      if (currentUser) refreshNotifications(true);
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        closeProfile();
        $("featurePanel").classList.add("hidden");
      }
    });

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
          paramsProvider: () => ({ ticket: activeTicket || "" }),
        },
      });
      pusher.connection.bind("state_change", states => {
        if (states.current === "connected") setStatus("온라인");
        else if (states.current === "connecting") setStatus("연결 중...");
        else if (states.current === "unavailable" || states.current === "failed") setStatus("연결을 확인해 주세요", true);
      });
      await loadRooms();
      clearInterval(notificationTimer);
      notificationTimer = setInterval(() => { if (currentUser) refreshNotifications(true); }, 20000);
    } catch (error) {
      setStatus(error.message, true);
      $("roomList").textContent = error.message;
    }
  }

  document.addEventListener("DOMContentLoaded", start);
})();
