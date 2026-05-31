const state = {
  roomId: null,
  difficulty: 3,
  playerId: null,
  playerToken: null,
  socket: null,
  puzzle: [],
  givens: [],
  values: Array(81).fill(0),
  selectedCell: null,
  armedNumber: null,
  errorCell: null,
  players: [],
  totalBlanks: 0,
  startedAt: null,
  winnerId: null,
  mistakes: 0,
  locked: true,
  reconnectAttempts: 0,
  reconnectHandle: null,
  heartbeatHandle: null,
  timerHandle: null,
  countdownHandle: null
};

const board = document.querySelector("#board");
const numberPad = document.querySelector("#numberPad");
const roomLabel = document.querySelector("#roomLabel");
const gameStatus = document.querySelector("#gameStatus");
const timer = document.querySelector("#timer");
const players = document.querySelector("#players");
const countdown = document.querySelector("#countdown");
const nameInput = document.querySelector("#nameInput");
const roomInput = document.querySelector("#roomInput");
const difficultySelect = document.querySelector("#difficultySelect");
const connectionLabel = document.querySelector("#connectionLabel");
const newRoomButton = document.querySelector("#newRoomButton");
const copyLinkButton = document.querySelector("#copyLinkButton");
const eraseButton = document.querySelector("#eraseButton");
const checkButton = document.querySelector("#checkButton");
const newGameButton = document.querySelector("#newGameButton");

nameInput.value = localStorage.getItem("sudoku-duel-name") || `玩家${Math.floor(Math.random() * 90 + 10)}`;

newRoomButton.addEventListener("click", createOrJoinRoom);
copyLinkButton.addEventListener("click", copyLink);
newGameButton.addEventListener("click", requestNewGame);
eraseButton.addEventListener("click", () => {
  if (state.selectedCell !== null) applyMove(state.selectedCell, 0);
  else state.armedNumber = state.armedNumber === 0 ? null : 0;
  renderBoard();
  renderPad();
});
checkButton.addEventListener("click", submitAnswer);
nameInput.addEventListener("change", () => localStorage.setItem("sudoku-duel-name", nameInput.value.trim()));
roomInput.addEventListener("input", () => {
  roomInput.value = roomInput.value.replace(/\D/g, "").slice(0, 3);
});
roomInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") createOrJoinRoom();
});
document.addEventListener("keydown", handleKeydown);
window.addEventListener("online", () => {
  if (state.roomId && (!state.socket || state.socket.readyState !== WebSocket.OPEN)) {
    connectSocket();
  }
});

renderPad();
renderEmptyBoard();
bootFromUrl();

async function bootFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const room = params.get("room");
  if (!room) return;

  roomInput.value = cleanRoom(room);
  await createOrJoinRoom();
}

async function createOrJoinRoom() {
  const roomId = cleanRoom(roomInput.value);
  if (roomId.length !== 3) {
    gameStatus.textContent = "请输入三位数字房间号";
    return;
  }

  const difficulty = Number(difficultySelect.value) || 3;
  const response = await fetch("/api/rooms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ roomId, difficulty })
  });
  const data = await response.json();
  history.replaceState(null, "", `/?room=${data.roomId}`);
  joinRoom(data.roomId, data.difficulty || difficulty);
}

function joinRoom(roomId, difficulty) {
  if (state.socket) state.socket.close();
  clearTimeout(state.reconnectHandle);

  localStorage.setItem("sudoku-duel-name", nameInput.value.trim());
  state.roomId = cleanRoom(roomId);
  state.difficulty = difficulty;
  state.playerToken = getRoomToken(state.roomId);
  state.reconnectAttempts = 0;
  roomInput.value = state.roomId;
  roomLabel.textContent = state.roomId;
  copyLinkButton.disabled = false;
  newGameButton.disabled = false;
  gameStatus.textContent = "正在连接房间";
  connectSocket();
}

function connectSocket() {
  if (!state.roomId) return;
  clearTimeout(state.reconnectHandle);

  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const name = encodeURIComponent(nameInput.value.trim() || "Player");
  const token = encodeURIComponent(state.playerToken || getRoomToken(state.roomId));
  const socket = new WebSocket(`${protocol}://${window.location.host}/ws?room=${state.roomId}&name=${name}&token=${token}`);
  state.socket = socket;

  socket.addEventListener("open", () => {
    state.reconnectAttempts = 0;
    connectionLabel.textContent = "live";
    connectionLabel.classList.add("live");
    clearInterval(state.heartbeatHandle);
    state.heartbeatHandle = setInterval(sendHeartbeat, 5000);
  });

  socket.addEventListener("message", (event) => {
    handleServerMessage(JSON.parse(event.data));
  });

  socket.addEventListener("close", () => {
    if (state.socket !== socket || state.winnerId) return;
    clearInterval(state.heartbeatHandle);
    connectionLabel.textContent = "offline";
    connectionLabel.classList.remove("live");
    gameStatus.textContent = "连接断开，正在重连";
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    if (state.socket === socket) socket.close();
  });
}

function scheduleReconnect() {
  clearTimeout(state.reconnectHandle);
  state.reconnectAttempts += 1;
  const delay = Math.min(8000, 500 * 2 ** Math.min(state.reconnectAttempts, 4));
  state.reconnectHandle = setTimeout(connectSocket, delay);
}

function handleServerMessage(message) {
  if (message.type === "full") {
    gameStatus.textContent = "房间已满";
    return;
  }

  if (message.type === "hello" || message.type === "reset") {
    state.playerId = message.playerId;
    state.puzzle = message.puzzle;
    state.givens = message.givens;
    state.totalBlanks = message.totalBlanks;
    state.values = Array.isArray(message.values) ? message.values.slice() : message.puzzle.slice();
    state.players = message.players;
    state.startedAt = message.startedAt;
    state.winnerId = message.winnerId;
    state.difficulty = message.difficulty || state.difficulty;
    difficultySelect.value = String(state.difficulty);
    state.mistakes = getMe()?.mistakes || 0;
    state.selectedCell = null;
    state.armedNumber = null;
    state.errorCell = null;
    state.locked = !message.startedAt || Date.now() < message.startedAt || Boolean(message.winnerId);
    renderBoard();
    renderPad();
    renderPlayers();
    updateGameStatus();
    sendProgress();
    if (state.startedAt) scheduleStart(state.startedAt);
    return;
  }

  if (message.type === "moveResult") {
    state.mistakes = message.mistakes;
    if (Array.isArray(message.values)) state.values = message.values.slice();
    state.selectedCell = null;
    state.armedNumber = null;

    if (!message.ok) {
      state.errorCell = message.index;
      gameStatus.textContent = message.disqualified ? "第四次填错，已判负" : "这一格不是这个数字";
      setTimeout(() => {
        if (state.errorCell === message.index) {
          state.errorCell = null;
          renderBoard();
        }
      }, 620);
    }

    renderBoard();
    renderPad();
    sendProgress();
    return;
  }

  if (message.type === "players") {
    state.players = message.players;
    state.startedAt = message.startedAt;
    state.winnerId = message.winnerId;
    state.mistakes = getMe()?.mistakes || state.mistakes;
    renderPlayers();
    updateGameStatus();
    return;
  }

  if (message.type === "start") {
    state.players = message.players;
    state.startedAt = message.startedAt;
    state.locked = true;
    renderPlayers();
    scheduleStart(message.startedAt);
    return;
  }

  if (message.type === "submitResult" && !message.ok) {
    state.mistakes = message.mistakes;
    gameStatus.textContent = "答案还不完整";
    sendProgress();
    return;
  }

  if (message.type === "finish") {
    state.winnerId = message.winnerId;
    state.players = message.players;
    state.locked = true;
    clearTimeout(state.reconnectHandle);
    renderPlayers();
    updateGameStatus();
  }
}

function renderEmptyBoard() {
  board.innerHTML = "";
  for (let index = 0; index < 81; index += 1) {
    const cell = document.createElement("button");
    cell.className = "cell";
    cell.type = "button";
    cell.disabled = true;
    board.append(cell);
  }
}

function renderBoard() {
  board.innerHTML = "";
  for (let index = 0; index < 81; index += 1) {
    const cell = document.createElement("button");
    cell.className = "cell";
    cell.type = "button";
    cell.textContent = state.values[index] || "";
    cell.disabled = state.locked || state.givens[index];
    cell.dataset.index = String(index);

    if (state.givens[index]) cell.classList.add("given");
    if (state.selectedCell === index) cell.classList.add("selected");
    if (state.errorCell === index) cell.classList.add("error");
    if (!state.givens[index] && !state.values[index]) cell.classList.add("empty");

    cell.addEventListener("click", () => selectCell(index));
    board.append(cell);
  }
}

function renderPad() {
  numberPad.innerHTML = "";
  for (let value = 1; value <= 9; value += 1) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = value;
    if (state.armedNumber === value) button.classList.add("armed");
    button.addEventListener("click", () => selectNumber(value));
    numberPad.append(button);
  }
}

function renderPlayers() {
  players.innerHTML = "";
  if (!state.players.length) {
    players.textContent = "等待加入房间";
    return;
  }

  for (const player of state.players) {
    const item = document.createElement("article");
    item.className = "player";
    const totalBlanks = player.totalBlanks || state.totalBlanks || 1;
    const filled = Math.max(0, Math.min(totalBlanks, Number(player.filled) || 0));
    const progress = Math.round((filled / totalBlanks) * 100);
    const connection = player.connected ? "" : " · 离线";

    item.innerHTML = `
      <div class="player-top">
        <span class="hearts">${renderHearts(player.lives)}</span>
        <span>${escapeHtml(player.name)}${player.id === state.playerId ? "（你）" : ""}${connection}</span>
      </div>
      <div class="player-header">
        <div class="progress" aria-label="完成进度"><span style="width:${progress}%"></span></div>
        <strong>${progress}%</strong>
      </div>
    `;
    players.append(item);
  }
}

function renderHearts(lives = 3) {
  const count = Math.max(0, Math.min(3, Number(lives) || 0));
  return `${"❤️".repeat(count)}${"♡".repeat(3 - count)}`;
}

function selectCell(index) {
  if (state.locked || state.givens[index]) return;

  if (state.armedNumber !== null) {
    applyMove(index, state.armedNumber);
    return;
  }

  state.selectedCell = state.selectedCell === index ? null : index;
  renderBoard();
  updateGameStatus();
}

function selectNumber(value) {
  if (state.locked) return;

  if (state.selectedCell !== null) {
    applyMove(state.selectedCell, value);
    return;
  }

  state.armedNumber = state.armedNumber === value ? null : value;
  renderPad();
  updateGameStatus();
}

function applyMove(index, value) {
  if (state.locked || state.givens[index] || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({ type: "move", index, value }));
}

function submitAnswer() {
  if (state.locked || !state.startedAt || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({ type: "complete" }));
}

function requestNewGame() {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({ type: "reset", difficulty: Number(difficultySelect.value) || 3 }));
}

function sendProgress() {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({ type: "progress", mistakes: state.mistakes }));
}

function sendHeartbeat() {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({ type: "heartbeat" }));
}

function scheduleStart(startedAt) {
  clearInterval(state.countdownHandle);
  clearInterval(state.timerHandle);

  const beginGame = () => {
    clearInterval(state.countdownHandle);
    countdown.classList.add("hidden");
    state.locked = Boolean(state.winnerId);
    updateTimer();
    renderBoard();
    updateGameStatus();
    state.timerHandle = setInterval(updateTimer, 1000);
  };

  const tick = () => {
    const remaining = startedAt - Date.now();
    if (remaining <= 0) {
      beginGame();
      return;
    }

    countdown.classList.remove("hidden");
    countdown.textContent = Math.ceil(remaining / 1000);
    gameStatus.textContent = "两名玩家已就位";
    state.locked = true;
    renderBoard();
  };

  if (Date.now() >= startedAt) {
    beginGame();
    return;
  }

  tick();
  state.countdownHandle = setInterval(tick, 250);
}

function updateGameStatus() {
  if (!state.roomId) return;
  if (state.winnerId) {
    const winner = state.players.find((player) => player.id === state.winnerId);
    gameStatus.textContent = winner?.id === state.playerId ? "你赢了" : `${winner?.name || "对手"} 获胜`;
    return;
  }

  if (getMe()?.disqualified) {
    gameStatus.textContent = "第四次填错，已判负";
    return;
  }

  if (state.players.length < 2) {
    gameStatus.textContent = "等待朋友输入同一房间号";
    return;
  }

  if (state.players.some((player) => !player.connected)) {
    gameStatus.textContent = "有人断线，等待自动重连";
    return;
  }

  if (!state.startedAt || Date.now() < state.startedAt) {
    gameStatus.textContent = "即将开始";
    return;
  }

  gameStatus.textContent = state.armedNumber
    ? `已锁定数字 ${state.armedNumber}，请选择格子`
    : state.selectedCell !== null
      ? "已选择格子，请选择数字"
      : "比赛中";
}

function updateTimer() {
  if (!state.startedAt || Date.now() < state.startedAt) {
    timer.textContent = "00:00";
    return;
  }

  const elapsed = Math.max(0, Date.now() - state.startedAt);
  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  timer.textContent = `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

async function copyLink() {
  const link = `${window.location.origin}/?room=${state.roomId}`;
  await navigator.clipboard.writeText(link);
  copyLinkButton.textContent = "已复制";
  setTimeout(() => {
    copyLinkButton.textContent = "复制链接";
  }, 1200);
}

function handleKeydown(event) {
  if (event.key >= "1" && event.key <= "9") {
    selectNumber(Number(event.key));
  } else if (event.key === "Backspace" || event.key === "Delete" || event.key === "0") {
    if (state.selectedCell !== null) applyMove(state.selectedCell, 0);
    else state.armedNumber = state.armedNumber === 0 ? null : 0;
    renderPad();
  } else if (event.key === "Escape") {
    state.selectedCell = null;
    state.armedNumber = null;
    renderBoard();
    renderPad();
  }
}

function cleanRoom(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 3);
}

function getMe() {
  return state.players.find((player) => player.id === state.playerId);
}

function getRoomToken(roomId) {
  const key = `sudoku-duel-token-${roomId}`;
  let token = localStorage.getItem(key);
  if (!token) {
    token = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    localStorage.setItem(key, token);
  }
  return token;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
