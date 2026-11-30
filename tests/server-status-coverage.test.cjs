const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const net = require("node:net");
const {
  createStatusRequest,
  decodeVarInt,
  encodeString,
  encodeVarInt,
  motdToText,
  parseStatusResponse,
  pingMinecraftServer,
  resolveMinecraftEndpoint,
} = require("../electron/services/server-status.cjs");

function makeStatusFrame(status, packetId = 0) {
  const json = Buffer.from(JSON.stringify(status), "utf8");
  const payload = Buffer.concat([
    encodeVarInt(packetId),
    encodeVarInt(json.length),
    json,
  ]);
  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

class FakeDnsResolver {
  constructor(records) {
    this.records = records;
    this.queries = [];
  }

  async resolveSrv(query) {
    this.queries.push(query);
    return this.records;
  }
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.destroyed = false;
    this.timeoutMs = null;
  }

  setTimeout(timeoutMs) {
    this.timeoutMs = timeoutMs;
  }

  write(data) {
    this.writes.push(Buffer.from(data));
  }

  destroy() {
    this.destroyed = true;
  }
}

// Zakódujeme malé aj hraničné unsigned hodnoty a overíme, že dekodér vráti pôvodnú hodnotu.
test("VarInt encoder round-trips unsigned boundary values", () => {
  for (const value of [0, 1, 127, 128, 255, 16_384, 2 ** 32 - 1]) {
    const encoded = encodeVarInt(value);
    assert.deepEqual(decodeVarInt(encoded), {
      value,
      size: encoded.length,
    });
  }
});

// Overíme dekódovanie od offsetu, čakanie na neúplné dáta a odmietnutie príliš dlhého VarIntu.
test("VarInt decoder supports offsets, incomplete values, and rejects overlong values", () => {
  assert.deepEqual(decodeVarInt(Buffer.from([0xff, 0xac, 0x02]), 1), {
    value: 300,
    size: 2,
  });
  assert.equal(decodeVarInt(Buffer.from([0x80])), null);
  assert.throws(
    () => decodeVarInt(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80])),
    /Invalid Minecraft server response/,
  );
});

// Vytvoríme handshake a kontrolujeme jeho ID, verziu protokolu, host, port aj následný status request.
test("Status request encodes the handshake, host, port, and status query", () => {
  const request = createStatusRequest("mc.example.org", 25570, 767);
  const handshakeLength = decodeVarInt(request);
  let offset = handshakeLength.size;
  const handshakeEnd = offset + handshakeLength.value;
  assert.deepEqual(decodeVarInt(request, offset), { value: 0, size: 1 });
  offset += 1;
  assert.deepEqual(decodeVarInt(request, offset), { value: 767, size: 2 });
  offset += 2;
  const hostLength = decodeVarInt(request, offset);
  offset += hostLength.size;
  assert.equal(request.subarray(offset, offset + hostLength.value).toString("utf8"), "mc.example.org");
  offset += hostLength.value;
  assert.equal(request.readUInt16BE(offset), 25570);
  offset += 2;
  assert.deepEqual(decodeVarInt(request, offset), { value: 1, size: 1 });

  const statusLength = decodeVarInt(request, handshakeEnd);
  assert.deepEqual(statusLength, { value: 1, size: 1 });
  assert.deepEqual(decodeVarInt(request, handshakeEnd + statusLength.size), {
    value: 0,
    size: 1,
  });
  assert.deepEqual(encodeString("abc"), Buffer.from([3, 0x61, 0x62, 0x63]));
});

// Parser dostane najprv skrátené rámce, ktoré majú vrátiť null, a potom kompletnú JSON odpoveď.
test("Status parser waits for incomplete frame and JSON data", () => {
  const frame = makeStatusFrame({ version: { name: "1.20" } });
  assert.equal(parseStatusResponse(Buffer.from([0x80])), null);
  assert.equal(parseStatusResponse(frame.subarray(0, frame.length - 1)), null);
  assert.deepEqual(parseStatusResponse(frame), { version: { name: "1.20" } });
});

// Vyrobíme nesprávne ID paketu, dĺžku presahujúcu rámec a neplatný JSON; každý prípad musí zlyhať.
test("Status parser rejects unexpected packet IDs and corrupt JSON lengths", () => {
  assert.throws(
    () => parseStatusResponse(makeStatusFrame({}, 1)),
    /unexpected status packet/,
  );

  const badLengthPayload = Buffer.from([0, 8, 0x7b, 0x7d]);
  const badLengthFrame = Buffer.concat([
    encodeVarInt(badLengthPayload.length),
    badLengthPayload,
  ]);
  assert.throws(() => parseStatusResponse(badLengthFrame), /Corrupted Minecraft server response/);

  const invalidJsonPayload = Buffer.from([0, 1, 0x78]);
  const invalidJsonFrame = Buffer.concat([
    encodeVarInt(invalidJsonPayload.length),
    invalidJsonPayload,
  ]);
  assert.throws(() => parseStatusResponse(invalidJsonFrame), SyntaxError);
});

// Oznámime dĺžku nad limitom protokolu a overíme, že parser odmietne odpoveď ešte pred čítaním tela.
test("Status parser rejects responses larger than the protocol limit", () => {
  const oversizedLength = encodeVarInt(1024 * 1024 + 1);
  assert.throws(
    () => parseStatusResponse(oversizedLength),
    /response is too large/,
  );
});

// Zložíme vnorené texty a preklady MOTD; kontrolujeme medzery, formátovacie kódy aj neplatné vstupy.
test("MOTD formatter flattens nested text and translations and removes formatting codes", () => {
  const motd = {
    text: "  §aWelcome ",
    extra: [
      { translate: "  to   the " },
      { text: "§bserver  ", extra: [{ text: "§l today" }] },
    ],
  };
  assert.equal(motdToText(motd), "Welcome to the server today");
  assert.equal(motdToText("plain §a string"), "plain §a string");
  assert.equal(motdToText(null), "");
  assert.equal(motdToText(42), "");
});

// Mock overí, že pri explicitnom porte sa DNS nevolá; fake resolver dodá SRV záznamy na test výberu.
test("Mock and fake DNS resolvers cover bypass and SRV selection", async (context) => {
  let calls = 0;
  const resolveSrvMock = context.mock.fn(async () => {
    calls += 1;
    return [];
  });
  const cases = [
    [{ host: "mc.example.org", port: 25565 }, "mc.example.org:25565"],
    [{ host: "127.0.0.1", port: 25565 }, "127.0.0.1"],
    [{ host: "2001:db8::1", port: 25570 }, "[2001:db8::1]:25570"],
    [{ host: "localhost", port: 25565 }, "localhost"],
  ];

  for (const [address, input] of cases) {
    const endpoint = await resolveMinecraftEndpoint(address, input, {
      resolveSrvFn: resolveSrvMock,
    });
    assert.equal(endpoint.host, address.host);
    assert.equal(endpoint.port, address.port);
    assert.equal(endpoint.viaSrv, false);
  }
  assert.equal(calls, 0);
  assert.equal(resolveSrvMock.mock.callCount(), 0);

  const fakeDns = new FakeDnsResolver([
    { name: "invalid.example.", port: 0, priority: 0, weight: 99 },
    { name: "later.example.", port: 25567, priority: 1, weight: 20 },
    { name: "backup.example.", port: 25568, priority: 0, weight: 1 },
    { name: "primary.example.", port: 25569, priority: 0, weight: 20 },
  ]);
  const endpoint = await resolveMinecraftEndpoint(
    { host: "mc.example.org", port: 25565 },
    "mc.example.org",
    { resolveSrvFn: fakeDns.resolveSrv.bind(fakeDns) },
  );

  assert.deepEqual(fakeDns.queries, ["_minecraft._tcp.mc.example.org"]);
  assert.deepEqual(endpoint, {
    host: "primary.example",
    port: 25569,
    viaSrv: true,
  });
});

// Stub resolvera vždy zlyhá, aby sme overili bezpečný fallback na pôvodný host a port servera.
test("Stubbed DNS failures fall back to the original Minecraft endpoint", async () => {
  const resolveSrvStub = async () => {
    throw new Error("DNS unavailable in this test");
  };
  const address = { host: "mc.example.org", port: 25565 };
  assert.deepEqual(
    await resolveMinecraftEndpoint(address, "mc.example.org", {
      resolveSrvFn: resolveSrvStub,
    }),
    { host: "mc.example.org", port: 25565, viaSrv: false },
  );
});

// Fake socket riadene emuluje odpoveď, odmietnutie, timeout aj zatvorenie; mock kontroluje TCP pripojenie.
test("Ping uses a fake socket for success and network failure paths", async (context) => {
  const sockets = [];
  const connectionOptions = [];
  const createConnectionMock = context.mock.method(net, "createConnection", (options) => {
    connectionOptions.push(options);
    return sockets.shift();
  });

  const runPing = async (socket, emitResponse) => {
    sockets.push(socket);
    const pending = pingMinecraftServer("127.0.0.1:25565", { timeoutMs: 100 });
    await new Promise((resolve) => setImmediate(resolve));
    emitResponse(socket);
    const result = await pending;
    assert.equal(socket.timeoutMs, 750);
    assert.equal(socket.destroyed, true);
    return result;
  };

  const successSocket = new FakeSocket();
  const success = await runPing(successSocket, (socket) => {
    socket.emit("connect");
    socket.emit("data", makeStatusFrame({
      version: { name: "1.21.1", protocol: 767 },
      players: { online: 4, max: 20 },
      description: { text: "§aTest world" },
    }));
  });
  assert.equal(success.online, true);
  assert.equal(success.version, "1.21.1");
  assert.equal(success.protocol, 767);
  assert.equal(success.playersOnline, 4);
  assert.equal(success.playersMax, 20);
  assert.equal(success.motd, "Test world");
  assert.equal(successSocket.writes.length, 1);

  const refusedSocket = new FakeSocket();
  const refused = await runPing(refusedSocket, (socket) => {
    socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
  });
  assert.equal(refused.error, "The server refused the connection");

  const timeoutSocket = new FakeSocket();
  const timedOut = await runPing(timeoutSocket, (socket) => socket.emit("timeout"));
  assert.equal(timedOut.error, "The server did not respond in time");

  const closedSocket = new FakeSocket();
  const closed = await runPing(closedSocket, (socket) => socket.emit("end"));
  assert.equal(closed.error, "The server closed the connection without responding");

  const invalidPacketSocket = new FakeSocket();
  const invalidPacket = await runPing(invalidPacketSocket, (socket) => {
    socket.emit("data", makeStatusFrame({}, 2));
  });
  assert.match(invalidPacket.error, /unexpected status packet/);

  assert.equal(createConnectionMock.mock.callCount(), 5);
  assert.ok(connectionOptions.every((options) => options.port === 25565));
  await assert.rejects(
    pingMinecraftServer(""),
    /Enter a server address first/,
  );
});
