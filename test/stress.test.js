const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const child_process = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const REPO = path.resolve(__dirname, "..");
const CLI = path.join(REPO, "bin", "opencode-unlimited");

const dbTools = require(path.join(REPO, "lib", "db-tools.js"));
const sessionReid = require(path.join(REPO, "lib", "session-reid.js"));
const proxyBridge = require(path.join(REPO, "lib", "proxy-bridge.js"));

function startMockSocks5Server() {
  return new Promise((resolve) => {
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      let stage = "greeting";
      let buf = Buffer.alloc(0);
      let remote = null;

      client.on("error", () => remote && remote.destroy());

      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          if (stage === "greeting") {
            if (buf.length < 2) return;
            const nMethods = buf[1];
            if (buf.length < 2 + nMethods) return;
            const methods = buf.subarray(2, 2 + nMethods);
            buf = buf.subarray(2 + nMethods);
            if (methods.includes(0x02)) {
              client.write(Buffer.from([0x05, 0x02]));
              stage = "auth";
            } else {
              client.write(Buffer.from([0x05, 0x00]));
              stage = "request";
            }
          } else if (stage === "auth") {
            if (buf.length < 2) return;
            const uLen = buf[1];
            if (buf.length < 3 + uLen) return;
            const pLen = buf[2 + uLen];
            if (buf.length < 3 + uLen + pLen) return;
            const user = buf.subarray(2, 2 + uLen).toString("utf8");
            const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
            buf = buf.subarray(3 + uLen + pLen);
            if (user !== "alice" || pass !== "s3cr3t") {
              client.write(Buffer.from([0x01, 0x01]));
              client.end();
              return;
            }
            client.write(Buffer.from([0x01, 0x00]));
            stage = "request";
          } else if (stage === "request") {
            if (buf.length < 5) return;
            const atyp = buf[3];
            let host = "";
            let offset = 4;
            if (atyp === 0x01) {
              if (buf.length < 10) return;
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
              offset = 8;
            } else if (atyp === 0x03) {
              const len = buf[4];
              if (buf.length < 5 + len + 2) return;
              host = buf.subarray(5, 5 + len).toString("utf8");
              offset = 5 + len;
            } else {
              client.end();
              return;
            }
            const port = (buf[offset] << 8) | buf[offset + 1];
            buf = buf.subarray(offset + 2);
            client.removeListener("data", onData);
            remote = net.connect({ host, port, allowHalfOpen: true }, () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              if (buf.length) remote.write(buf);
              client.pipe(remote);
              remote.pipe(client);
            });
            remote.on("error", () => client.destroy());
            client.on("close", () => remote.destroy());
            remote.on("close", () => client.destroy());
            return;
          }
        }
      };
      client.on("data", onData);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("stress: 500 sessions, 10k messages, 20k parts, duplicate projects, scoped clear, 150 re-ids", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-stress-db-"));
  const dbPath = path.join(root, "opencode.db");
  const projA = path.join(root, "proj-a");
  const projB = path.join(root, "proj-b");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, time_created INTEGER);
      CREATE TABLE project_directory (
        project_id TEXT NOT NULL, directory TEXT NOT NULL, type TEXT, strategy TEXT, time_created INTEGER NOT NULL,
        PRIMARY KEY (project_id, directory),
        FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
      );
      CREATE TABLE worktree (
        project_id TEXT NOT NULL, directory TEXT NOT NULL, strategy TEXT, time_created INTEGER NOT NULL,
        PRIMARY KEY (project_id, directory),
        FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
      );
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT,
        directory TEXT NOT NULL, title TEXT, model TEXT, revert TEXT, idle_outcome TEXT,
        time_created INTEGER, time_updated INTEGER,
        FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal),
        FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE,
        FOREIGN KEY (message_id) REFERENCES session_message(id) ON DELETE CASCADE
      );
      CREATE TABLE session_inbox (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
      );
      CREATE TABLE job (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, child_session_id TEXT, title TEXT
      );
    `);

    db.exec("BEGIN");
    db.prepare("INSERT INTO project VALUES (?, ?, ?)").run("p_a1", projA, 100);
    db.prepare("INSERT INTO project VALUES (?, ?, ?)").run("p_a2", projA, 200);
    db.prepare("INSERT INTO project VALUES (?, ?, ?)").run("p_b", projB, 300);
    db.prepare("INSERT INTO project_directory VALUES (?, ?, NULL, NULL, ?)").run("p_a1", projA, 100);
    db.prepare("INSERT INTO project_directory VALUES (?, ?, NULL, NULL, ?)").run("p_a2", projA, 200);
    db.prepare("INSERT INTO project_directory VALUES (?, ?, NULL, NULL, ?)").run("p_b", projB, 300);

    const insSes = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)");
    const insMsg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insPart = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, 'text', ?, ?, ?)");
    const insInb = db.prepare("INSERT INTO session_inbox VALUES (?, ?, 'err', ?)");
    const insJob = db.prepare("INSERT INTO job VALUES (?, ?, ?, ?)");

    const A_COUNT = 150;
    const B_COUNT = 350;
    for (let i = 0; i < A_COUNT + B_COUNT; i++) {
      const isA = i < A_COUNT;
      const pid = isA ? (i % 2 === 0 ? "p_a1" : "p_a2") : "p_b";
      const dir = isA ? projA : projB;
      const sid = `ses_stress_${String(i).padStart(4, "0")}`;
      const parent = isA && i > 0 ? `ses_stress_${String(i - 1).padStart(4, "0")}` : null;
      const badRevert = i % 25 === 0 ? JSON.stringify({ messageID: "missing_msg" }) : null;
      const idleOutcome = i % 10 === 0 ? "failed" : "succeeded";
      insSes.run(
        sid, pid, parent, dir, `Stress ${i}`,
        JSON.stringify({ providerID: "opencode", id: "deepseek-v4.1-flash-free" }),
        badRevert, idleOutcome, 1000 + i, 2000 + i
      );

      for (let m = 0; m < 20; m++) {
        const mid = `msg_${i}_${m}`;
        const isLimit = m === 19 && i % 2 === 0;
        const isBadIdle = m === 0 && i % 20 === 0;
        const body = isLimit
          ? JSON.stringify({ error: { type: "provider.free-limit" }, outcome: "failed", finish: "error" })
          : isBadIdle
          ? JSON.stringify({ outcome: "weird" })
          : JSON.stringify({ outcome: "succeeded", text: "x".repeat(128) });
        insMsg.run(mid, sid, isBadIdle ? "idle" : "assistant", m, 1000 + m, 1000 + m, body);
        insPart.run(mid, sid, 0, 1000 + m, 1000 + m, JSON.stringify({ text: `part ${i}:${m}` }));
        insPart.run(mid, sid, 1, 1000 + m, 1000 + m, JSON.stringify({ text: `part2 ${i}:${m}` }));
      }
      if (i === 0) {
        insMsg.run("msg_corrupt_0", sid, "assistant", 99, 1000, 1000, "{broken provider.free-limit");
      }
      if (i % 5 === 0) {
        insInb.run(`inb_${i}`, sid, JSON.stringify({ sessionId: sid, error: { type: "provider.free-limit" } }));
      }
      if (i % 3 === 0 && i + 1 < A_COUNT) {
        insJob.run(`job_${i}`, sid, `ses_stress_${String(i + 1).padStart(4, "0")}`, `job ${i}`);
      }
    }
    db.exec("COMMIT");

    const vBefore = dbTools.verify(db, false);
    assert.ok(vBefore.some((l) => l.includes("duplicate project folders: 1")));
    assert.ok(vBefore.some((l) => l.includes("invalid idle outcome:")));
    assert.ok(vBefore.some((l) => l.includes("revert points at a missing message:")));
    const vFix = dbTools.verify(db, true);
    assert.ok(vFix.every((l) => l.includes("fixed") || l.includes("stored free-limit")));

    const clearMsg = dbTools.clear(db, projA);
    assert.ok(clearMsg.includes("limit errors cleared: 75"), clearMsg);
    assert.ok(clearMsg.includes("skipped: 1"), clearMsg);

    const bRemaining = db.prepare("SELECT count(*) c FROM session_message WHERE session_id LIKE 'ses_stress_%' AND session_id >= 'ses_stress_0150' AND data LIKE '%provider.free-limit%'").get().c;
    assert.equal(bRemaining, 175);
    const bInbox = db.prepare("SELECT count(*) c FROM session_inbox WHERE session_id >= 'ses_stress_0150'").get().c;
    assert.equal(bInbox, 70);
    const aInbox = db.prepare("SELECT count(*) c FROM session_inbox WHERE session_id < 'ses_stress_0150'").get().c;
    assert.equal(aInbox, 0);

    const reidRes = sessionReid.reidAll(db, projA, {});
    assert.equal(reidRes.total, A_COUNT);
    assert.equal(reidRes.reid, A_COUNT);
    assert.equal(reidRes.failed.length, 0);
    assert.ok(reidRes.messages >= A_COUNT * 20);
    const newIds = new Set(reidRes.results.map((r) => r.newId));
    assert.equal(newIds.size, A_COUNT);

    const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
    assert.equal(fkViolations.length, 0);

    const staleJobs = db.prepare("SELECT count(*) c FROM job WHERE (session_id LIKE 'ses_stress_%' AND session_id < 'ses_stress_0150') OR (child_session_id LIKE 'ses_stress_%' AND child_session_id < 'ses_stress_0150')").get().c;
    assert.equal(staleJobs, 0);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stress: proxy-bridge handles 40 HTTP + 40 CONNECT tunnels concurrently and error closes", async () => {
  const origin = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200, { "content-type": "application/octet-stream", "x-url": req.url });
      res.end(body);
    });
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = origin.address().port;

  const tcpOrigin = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.pipe(sock);
    sock.on("error", () => {});
  });
  await new Promise((r) => tcpOrigin.listen(0, "127.0.0.1", r));
  const tcpPort = tcpOrigin.address().port;

  const socks = await startMockSocks5Server();
  const socksPort = socks.address().port;

  const bridgePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const bridge = proxyBridge.start({
    listen: `127.0.0.1:${bridgePort}`,
    upstream: `socks5://alice:s3cr3t@127.0.0.1:${socksPort}`,
    logPath: "",
  });
  await new Promise((r) => setTimeout(r, 100));

  try {
    const httpTasks = Array.from({ length: 40 }, (_, i) => new Promise((resolve, reject) => {
      const payload = Buffer.alloc(32 * 1024, (i % 26) + 65);
      const req = http.request({
        host: "127.0.0.1",
        port: bridgePort,
        method: "POST",
        path: `http://127.0.0.1:${originPort}/echo/${i}`,
        headers: {
          "content-length": payload.length,
          "connection": "close",
        },
      }, (res) => {
        const out = [];
        res.on("data", (c) => out.push(c));
        res.on("end", () => {
          const got = Buffer.concat(out);
          if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
          if (!got.equals(payload)) return reject(new Error(`payload mismatch on ${i}`));
          resolve();
        });
      });
      req.on("error", reject);
      req.end(payload);
    }));
    await Promise.all(httpTasks);

    const connectTasks = Array.from({ length: 40 }, (_, i) => new Promise((resolve, reject) => {
      const payload = Buffer.alloc(64 * 1024, (i % 26) + 97);
      const sock = net.connect({ host: "127.0.0.1", port: bridgePort }, () => {
        sock.write(`CONNECT 127.0.0.1:${tcpPort} HTTP/1.1\r\nHost: 127.0.0.1:${tcpPort}\r\n\r\n`);
      });
      let established = false;
      let headBuf = Buffer.alloc(0);
      let echoed = Buffer.alloc(0);
      sock.on("data", (chunk) => {
        if (!established) {
          headBuf = Buffer.concat([headBuf, chunk]);
          const idx = headBuf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const status = headBuf.subarray(0, idx).toString("latin1");
          if (!status.includes("200")) return reject(new Error(`bad CONNECT: ${status}`));
          established = true;
          const rest = headBuf.subarray(idx + 4);
          if (rest.length) echoed = Buffer.concat([echoed, rest]);
          sock.end(payload);
        } else {
          echoed = Buffer.concat([echoed, chunk]);
        }
        if (established && echoed.length >= payload.length) {
          if (!echoed.equals(payload)) return reject(new Error(`CONNECT payload mismatch on ${i}`));
          sock.destroy();
          resolve();
        }
      });
      sock.on("error", reject);
    }));
    await Promise.all(connectTasks);

    const err400 = await new Promise((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: bridgePort }, () => {
        s.write("GET /relative HTTP/1.1\r\nHost: x\r\n\r\n");
      });
      let d = "";
      s.on("data", (c) => (d += c.toString()));
      s.on("end", () => resolve(d));
    });
    assert.ok(err400.startsWith("HTTP/1.1 400"), err400);

    const err431 = await new Promise((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port: bridgePort }, () => {
        s.write("GET http://127.0.0.1/ HTTP/1.1\r\nX-Big: " + "a".repeat(70 * 1024) + "\r\n\r\n");
      });
      let d = "";
      s.on("data", (c) => (d += c.toString()));
      s.on("end", () => resolve(d));
    });
    assert.ok(err431.startsWith("HTTP/1.1 431"), err431);
  } finally {
    await new Promise((r) => bridge.close(r));
    await new Promise((r) => socks.close(r));
    await new Promise((r) => origin.close(r));
    await new Promise((r) => tcpOrigin.close(r));
  }
});

test("stress: 200 mixed IPv4/IPv6 egress logs and 50 rapid identity rotations", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-stress-egress-"));
  const origXdg = process.env.XDG_CONFIG_HOME;
  const origData = process.env.XDG_DATA_HOME;
  const origLocal = process.env.LOCALAPPDATA;
  try {
    process.env.XDG_CONFIG_HOME = root;
    process.env.XDG_DATA_HOME = root;
    process.env.LOCALAPPDATA = root;
    delete require.cache[require.resolve(path.join(REPO, "lib", "egress.js"))];
    delete require.cache[require.resolve(path.join(REPO, "lib", "identity.js"))];
    const eg = require(path.join(REPO, "lib", "egress.js"));
    const id = require(path.join(REPO, "lib", "identity.js"));

    for (let i = 0; i < 100; i++) {
      eg.record({ ip: `198.51.100.${i % 50}`, status: i % 3 === 0 ? 429 : 200, retryAfter: 60 });
      eg.record({ ip: `2001:db8::${(i % 20).toString(16)}`, status: i % 4 === 0 ? 429 : 200 });
    }
    const shown = eg.show();
    assert.equal(shown.total, 51, `expected 50 ipv4 + 1 ipv6 /64 block, got ${shown.total}`);
    assert.throws(() => eg.record({ ip: "unavailable", status: 429 }));

    for (let i = 0; i < 50; i++) {
      const r = id.rotate();
      assert.equal(r.generation, i + 1);
    }
    const rawState = JSON.parse(fs.readFileSync(id.STATE_FILE, "utf8"));
    assert.equal(rawState.history.length, 20);
  } finally {
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    if (origData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = origData;
    if (origLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = origLocal;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stress: end-to-end CLI run retries on FreeUsageLimit and reset . cleans session", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-stress-e2e-"));
  const home = path.join(root, "home");
  const xdgCfg = path.join(root, "xdg_cfg");
  const xdgData = path.join(root, "xdg_data");
  const xdgCache = path.join(root, "xdg_cache");
  const fakeBin = path.join(root, "fake-bin");
  const projA = path.join(root, "proj-a");
  const countFile = path.join(root, "run-attempts.txt");

  for (const d of [home, path.join(xdgCfg, "opencode"), path.join(xdgData, "opencode"), path.join(xdgCache, "opencode"), fakeBin, projA]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const dbPath = path.join(xdgData, "opencode", "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, time_created INTEGER);
    CREATE TABLE project_directory (project_id TEXT NOT NULL, directory TEXT NOT NULL, type TEXT, strategy TEXT, time_created INTEGER NOT NULL, PRIMARY KEY (project_id, directory));
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, directory TEXT NOT NULL, title TEXT, model TEXT, revert TEXT, idle_outcome TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO project VALUES ('p1', ?, 100)").run(projA);
  db.prepare("INSERT INTO project_directory VALUES ('p1', ?, NULL, NULL, 100)").run(projA);
  db.prepare("INSERT INTO session_v2 VALUES ('ses_e2e_1', 'p1', NULL, NULL, NULL, ?, 'E2E', NULL, NULL, 'failed', 100, 100)").run(projA);
  db.prepare("INSERT INTO session_message VALUES ('msg_1', 'ses_e2e_1', 'assistant', 1, 100, 100, ?)").run(
    JSON.stringify({ error: { type: "provider.free-limit" }, outcome: "failed", finish: "error" })
  );
  db.close();

  const mockScript = path.join(fakeBin, "mock-opencode.js");
  fs.writeFileSync(mockScript, `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.4.6"); process.exit(0); }
if (args[0] === "api" && args[1] === "get") {
  if (args[2] === "/api/info") console.log(JSON.stringify({ version: "2.4.6", pid: 1234, urls: ["http://127.0.0.1:4096"] }));
  else if (args[2] === "/api/provider") console.log(JSON.stringify({ data: [{ id: "opencode", settings: { baseURL: "https://opencode.ai/inference/openai/v1" }, headers: { "x-opencode-org-id": "org_mock" } }] }));
  else if (args[2] === "/api/model") console.log(JSON.stringify({ data: [{ providerID: "opencode", modelID: "deepseek-v4.1-flash-free", name: "DeepSeek Free", cost: [{ input: 0, output: 0 }], time: { released: 1 } }] }));
  process.exit(0);
}
if (args[0] === "service") { process.exit(0); }
if (args[0] === "run") {
  const cf = ${JSON.stringify(countFile)};
  let n = 0;
  try { n = Number(fs.readFileSync(cf, "utf8")); } catch {}
  n += 1;
  fs.writeFileSync(cf, String(n));
  if (n < 3) {
    console.error("FreeUsageLimitError: You've used today's free messages");
    process.exit(1);
  }
  console.log("ok");
  process.exit(0);
}
`);

  let mockOc;
  if (process.platform === "win32") {
    mockOc = path.join(fakeBin, "opencode.cmd");
    fs.writeFileSync(mockOc, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  } else {
    mockOc = path.join(fakeBin, "opencode");
    fs.writeFileSync(mockOc, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    fs.chmodSync(mockOc, 0o755);
  }

  const sep = process.platform === "win32" ? ";" : ":";
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgCfg,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    LOCALAPPDATA: xdgData,
    PATH: `${fakeBin}${sep}${process.env.PATH}`,
    OPENCODE_BIN: mockOc,
  };

  try {
    const runRes = child_process.spawnSync(process.execPath, [CLI, "run", "run", "hello"], {
      cwd: projA, env, encoding: "utf8",
    });
    assert.equal(runRes.status, 0, runRes.stderr + runRes.stdout);
    assert.ok(runRes.stdout.includes("free limit hit (attempt 1/3)"), runRes.stdout);
    assert.ok(runRes.stdout.includes("free limit hit (attempt 2/3)"), runRes.stdout);
    assert.ok(runRes.stdout.includes("ok"), runRes.stdout);

    const idData = JSON.parse(fs.readFileSync(path.join(xdgCfg, "opencode", "unlimited-identity.json"), "utf8"));
    assert.equal(idData.generation, 2);

    const resetRes = child_process.spawnSync(process.execPath, [CLI, "reset", "."], {
      cwd: projA, env, encoding: "utf8",
    });
    assert.equal(resetRes.status, 0, resetRes.stderr + resetRes.stdout);
    assert.ok(resetRes.stdout.includes("reset complete"), resetRes.stdout);

    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const sessions = db2.prepare("SELECT id, idle_outcome FROM session_v2").all();
    assert.equal(sessions.length, 1);
    assert.notEqual(sessions[0].id, "ses_e2e_1");
    assert.equal(sessions[0].idle_outcome, "succeeded");
    const msg = JSON.parse(db2.prepare("SELECT data FROM session_message WHERE id = 'msg_1'").get().data);
    assert.equal(msg.error, undefined);
    db2.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
