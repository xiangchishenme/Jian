const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const rooms = new Map();
const DIFFICULTY_BLANKS = {
  1: 32,
  2: 40,
  3: 48,
  4: 54,
  5: 60
};
const MAX_MISTAKES_BEFORE_LOSS = 4;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "POST" && url.pathname === "/api/rooms") {
    readJson(req, (body) => {
      const roomId = cleanRoomId(body.roomId || uniqueRoomId());
      const difficulty = cleanDifficulty(body.difficulty);
      const room = rooms.get(roomId) || createRoom(roomId, difficulty);
      sendJson(res, { roomId: room.id, difficulty: room.difficulty });
    });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/rooms/")) {
    const roomId = url.pathname.split("/").pop().toUpperCase();
    sendJson(res, { exists: rooms.has(roomId) });
    return;
  }

  serveStatic(url.pathname, res);
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }

  const roomId = String(url.searchParams.get("room") || "").toUpperCase();
  const name = cleanName(url.searchParams.get("name") || "Player");
  const token = cleanToken(url.searchParams.get("token") || "");
  const room = rooms.get(roomId);

  if (!room) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  attachClient(room, socket, name, token);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Sudoku Duel running at http://localhost:${PORT}`);
});

function createRoom(id, difficulty = 3) {
  const puzzle = generatePuzzle(difficulty);
  const room = {
    id,
    difficulty,
    puzzle,
    createdAt: Date.now(),
    startedAt: null,
    winnerId: null,
    loserId: null,
    clients: new Map()
  };
  rooms.set(id, room);
  return room;
}

function uniqueRoomId() {
  let id;
  do {
    id = String(crypto.randomInt(1000)).padStart(3, "0");
  } while (rooms.has(id));
  return id;
}

function attachClient(room, socket, name, token) {
  const existingClient = findClientByToken(room, token);
  if (!existingClient && room.clients.size >= 2) {
    sendFrame(socket, { type: "full" });
    socket.end();
    return;
  }

  const client =
    existingClient ||
    {
      id: crypto.randomUUID(),
      token,
      socket: null,
      heartbeat: null,
      name,
      joinedAt: Date.now(),
      lastSeenAt: Date.now(),
      connected: false,
      values: room.puzzle.grid.slice(),
      filled: 0,
      mistakes: 0,
      complete: false
    };

  if (client.socket && client.socket !== socket) {
    client.socket.destroy();
  }

  client.socket = socket;
  socket.setKeepAlive(true, 10000);
  client.name = name;
  client.token = token;
  client.connected = true;
  client.lastSeenAt = Date.now();

  if (!existingClient) {
    room.clients.set(client.id, client);
  }

  clearInterval(client.heartbeat);
  client.heartbeat = setInterval(() => {
    if (!client.socket || !client.connected) return;
    sendPingFrame(client.socket);
  }, 15000);
  client.heartbeat.unref();

  sendFrame(socket, {
    type: "hello",
    playerId: client.id,
    roomId: room.id,
    puzzle: room.puzzle.grid,
    givens: room.puzzle.givens,
    values: client.values,
    totalBlanks: room.puzzle.totalBlanks,
    difficulty: room.difficulty,
    players: getPlayers(room),
    startedAt: room.startedAt,
    winnerId: room.winnerId
  });

  broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });

  if (getConnectedCount(room) >= 2 && !room.startedAt && !room.winnerId) {
    room.startedAt = Date.now() + 3000;
    broadcast(room, { type: "start", startedAt: room.startedAt, players: getPlayers(room) });
  }

  socket.on("data", (chunk) => {
    for (const message of parseFrames(chunk)) {
      handleClientMessage(room, client, message);
    }
  });

  socket.on("close", () => markClientDisconnected(room, client, socket));
  socket.on("error", () => markClientDisconnected(room, client, socket));
}

function handleClientMessage(room, client, message) {
  if (message.type === "heartbeat") {
    client.lastSeenAt = Date.now();
    return;
  }

  if (message.type === "move") {
    const index = clamp(Number(message.index), 0, 80);
    const value = clamp(Number(message.value) || 0, 0, 9);

    if (room.puzzle.givens[index] || room.winnerId) {
      return;
    }

    client.lastSeenAt = Date.now();

    if (value === 0) {
      client.values[index] = 0;
      client.filled = countFilled(client.values, room.puzzle.givens);
      sendFrame(client.socket, { type: "moveResult", ok: true, index, value, values: client.values, mistakes: client.mistakes });
      broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });
      return;
    }

    if (value !== room.puzzle.solution[index]) {
      client.mistakes = clamp(client.mistakes + 1, 0, 999);
      if (client.mistakes >= MAX_MISTAKES_BEFORE_LOSS) {
        client.complete = false;
        room.loserId = client.id;
        const opponent = getOpponent(room, client.id);
        if (opponent) room.winnerId = opponent.id;
      }
      sendFrame(client.socket, {
        type: "moveResult",
        ok: false,
        index,
        value,
        values: client.values,
        mistakes: client.mistakes,
        disqualified: client.mistakes >= MAX_MISTAKES_BEFORE_LOSS
      });
      broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });
      if (room.winnerId) {
        broadcast(room, { type: "finish", winnerId: room.winnerId, loserId: room.loserId, players: getPlayers(room) });
      }
      return;
    }

    client.values[index] = value;
    client.filled = countFilled(client.values, room.puzzle.givens);
    sendFrame(client.socket, { type: "moveResult", ok: true, index, value, values: client.values, mistakes: client.mistakes });
    broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });
    return;
  }

  if (message.type === "progress") {
    client.filled = countFilled(client.values, room.puzzle.givens);
    client.mistakes = clamp(Number(message.mistakes) || 0, 0, 999);
    client.lastSeenAt = Date.now();
    broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });
    return;
  }

  if (message.type === "complete" && !room.winnerId) {
    client.lastSeenAt = Date.now();

    if (!isSolved(client.values, room.puzzle.solution)) {
      client.mistakes = clamp(client.mistakes + 1, 0, 999);
      sendFrame(client.socket, { type: "submitResult", ok: false, mistakes: client.mistakes });
      broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });
      return;
    }

    client.filled = room.puzzle.totalBlanks;
    client.complete = true;
    room.winnerId = client.id;
    broadcast(room, {
      type: "finish",
      winnerId: client.id,
      players: getPlayers(room),
      elapsedMs: room.startedAt ? Date.now() - room.startedAt : 0
    });
    return;
  }

  if (message.type === "reset") {
    resetRoom(room, cleanDifficulty(message.difficulty));
    for (const player of room.clients.values()) {
      if (!player.socket || !player.connected) continue;
      sendFrame(player.socket, {
        type: "reset",
        playerId: player.id,
        roomId: room.id,
        puzzle: room.puzzle.grid,
        givens: room.puzzle.givens,
        values: player.values,
        totalBlanks: room.puzzle.totalBlanks,
        difficulty: room.difficulty,
        players: getPlayers(room),
        startedAt: room.startedAt,
        winnerId: room.winnerId
      });
    }
  }
}

function markClientDisconnected(room, client, socket) {
  if (!room.clients.has(client.id) || client.socket !== socket) return;
  client.socket = null;
  client.connected = false;
  client.lastSeenAt = Date.now();
  clearInterval(client.heartbeat);
  client.heartbeat = null;
  broadcast(room, { type: "players", players: getPlayers(room), startedAt: room.startedAt, winnerId: room.winnerId });

  setTimeout(() => {
    const stale = rooms.get(room.id);
    if (!stale) return;
    const allGone = Array.from(stale.clients.values()).every((player) => !player.connected);
    const inactiveFor = Date.now() - Math.max(...Array.from(stale.clients.values()).map((player) => player.lastSeenAt));
    if (allGone && inactiveFor > 2 * 60 * 60 * 1000) {
      rooms.delete(room.id);
    }
  }, 2 * 60 * 60 * 1000).unref();
}

function getPlayers(room) {
  return Array.from(room.clients.values()).map((player) => ({
    id: player.id,
    name: player.name,
    filled: player.filled,
    totalBlanks: room.puzzle.totalBlanks,
    mistakes: player.mistakes,
    lives: Math.max(0, 3 - player.mistakes),
    disqualified: player.mistakes >= MAX_MISTAKES_BEFORE_LOSS,
    complete: player.complete,
    connected: player.connected
  }));
}

function broadcast(room, payload) {
  for (const client of room.clients.values()) {
    if (client.socket && client.connected) {
      sendFrame(client.socket, payload);
    }
  }
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJson(req, callback) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 2048) req.destroy();
  });
  req.on("end", () => {
    try {
      callback(body ? JSON.parse(body) : {});
    } catch {
      callback({});
    }
  });
}

function serveStatic(urlPath, res) {
  const safePath = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
  let filePath = path.join(PUBLIC_DIR, safePath === "/" ? "index.html" : safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      filePath = path.join(PUBLIC_DIR, "index.html");
    }
    fs.readFile(filePath, (readError, data) => {
      if (readError) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    });
  });
}

function cleanName(value) {
  return String(value)
    .trim()
    .replace(/[^\p{L}\p{N} \-'.]/gu, "")
    .slice(0, 18) || "Player";
}

function cleanToken(value) {
  const token = String(value).trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return token || crypto.randomUUID();
}

function cleanRoomId(value) {
  const roomId = String(value).replace(/\D/g, "").slice(0, 3);
  return roomId.padStart(3, "0");
}

function cleanDifficulty(value) {
  const difficulty = Number(value);
  return DIFFICULTY_BLANKS[difficulty] ? difficulty : 3;
}

function findClientByToken(room, token) {
  return Array.from(room.clients.values()).find((client) => client.token === token);
}

function sendFrame(socket, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  let header;

  if (data.length < 126) {
    header = Buffer.from([0x81, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }

  socket.write(Buffer.concat([header, data]));
}

function sendPingFrame(socket) {
  socket.write(Buffer.from([0x89, 0x00]));
}

function parseFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    offset += 2;

    if (length === 126) {
      if (offset + 2 > buffer.length) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (offset + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }

    if (opcode === 8) break;
    if (!masked || offset + 4 + length > buffer.length) break;

    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = buffer.subarray(offset, offset + length);
    offset += length;

    for (let index = 0; index < payload.length; index += 1) {
      payload[index] ^= mask[index % 4];
    }

    try {
      messages.push(JSON.parse(payload.toString("utf8")));
    } catch {
      // Ignore malformed client payloads.
    }
  }

  return messages;
}

function resetRoom(room, difficulty) {
  room.difficulty = difficulty;
  room.puzzle = generatePuzzle(difficulty);
  room.startedAt = getConnectedCount(room) >= 2 ? Date.now() + 3000 : null;
  room.winnerId = null;
  room.loserId = null;

  for (const player of room.clients.values()) {
    player.values = room.puzzle.grid.slice();
    player.filled = 0;
    player.mistakes = 0;
    player.complete = false;
  }
}

function getConnectedCount(room) {
  return Array.from(room.clients.values()).filter((player) => player.connected).length;
}

function getOpponent(room, id) {
  return Array.from(room.clients.values()).find((player) => player.id !== id);
}

function generatePuzzle(difficulty = 3) {
  const solution = makeSolvedGrid();
  const grid = solution.slice();
  const cells = shuffle(Array.from({ length: 81 }, (_, index) => index));
  const blanks = DIFFICULTY_BLANKS[difficulty] || DIFFICULTY_BLANKS[3];

  for (let index = 0; index < blanks; index += 1) {
    grid[cells[index]] = 0;
  }

  return {
    grid,
    solution,
    givens: grid.map((value) => value !== 0),
    totalBlanks: blanks
  };
}

function isSolved(values, solution) {
  if (!Array.isArray(values) || values.length !== 81) return false;
  return values.every((value, index) => Number(value) === solution[index]);
}

function normalizeValues(values, grid) {
  if (!Array.isArray(values) || values.length !== 81) {
    return grid.slice();
  }

  return values.map((value, index) => {
    if (grid[index]) return grid[index];
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= 9 ? number : 0;
  });
}

function countFilled(values, givens) {
  return values.reduce((count, value, index) => count + (!givens[index] && Boolean(value) ? 1 : 0), 0);
}

function makeSolvedGrid() {
  const base = 3;
  const side = base * base;
  const rows = shuffleBands(base);
  const cols = shuffleBands(base);
  const nums = shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9]);

  return rows.flatMap((row) =>
    cols.map((col) => nums[(base * (row % base) + Math.floor(row / base) + col) % side])
  );
}

function shuffleBands(base) {
  return shuffle([0, 1, 2]).flatMap((band) => shuffle([0, 1, 2]).map((offset) => band * base + offset));
}

function shuffle(values) {
  const copy = values.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
