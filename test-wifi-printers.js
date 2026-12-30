// node test-wifi-printers.js - the network printer module against fake TCP
// printers on this computer. `--scan` also searches this computer's own network
// with a fake printer listening on port 9100.
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const W = require("./wifiPrinters");

// A printer: keeps each job's bytes. holdOpen = never closes its side;
// slow = reads one piece every 20 ms; stuck = stops reading.
function fakePrinter({ holdOpen, slow, stuck, port = 0, host = "127.0.0.1" } = {}) {
  const jobs = [];
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    const parts = [];
    s.on("error", () => {});
    if (stuck) return s.pause();
    s.on("data", (d) => {
      parts.push(d);
      if (slow) { s.pause(); setTimeout(() => s.resume(), 20); }
    });
    s.on("end", () => { jobs.push(Buffer.concat(parts)); if (!holdOpen) s.end(); });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve({ jobs, server, port: server.address().port }));
  });
}

const tests = {
  "addresses: own private /24 only": () => {
    const v4 = (address, netmask, internal = false) => ({ family: "IPv4", address, netmask, internal });
    const h = W.hostsToScan({ "Wi-Fi": [v4("192.168.1.23", "255.255.255.0")] });
    assert.deepStrictEqual([h.length, h[0], h[253]], [254, "192.168.1.1", "192.168.1.254"]);
    // A wide network: only the /24 around this PC. A small one: only itself.
    const wide = W.hostsToScan({ Ethernet: [v4("10.4.7.9", "255.0.0.0")] });
    assert.deepStrictEqual([wide.length, wide[0], wide[253]], [254, "10.4.7.1", "10.4.7.254"]);
    assert.deepStrictEqual(W.hostsToScan({ e: [v4("192.168.1.130", "255.255.255.248")] }),
      ["192.168.1.129", "192.168.1.130", "192.168.1.131", "192.168.1.132", "192.168.1.133", "192.168.1.134"]);
    // Same network twice, a public address, VMs, VPNs, loopback.
    assert.strictEqual(W.hostsToScan({
      "Wi-Fi": [v4("192.168.1.23", "255.255.255.0")], Ethernet: [v4("192.168.1.24", "255.255.255.0")],
      pub: [v4("8.8.8.8", "255.255.255.0")], lo: [v4("127.0.0.1", "255.0.0.0", true)],
      "vEthernet (WSL)": [v4("172.20.0.1", "255.255.240.0")], "OpenVPN TAP": [v4("10.8.0.2", "255.255.255.0")],
    }).length, 254);
  },
  "a big job arrives whole, on a slow printer": async () => {
    const p = await fakePrinter({ slow: true });
    const job = crypto.randomBytes(1500000);
    await W.send(job, "127.0.0.1", p.port);
    assert.ok(p.jobs.length === 1 && p.jobs[0].equals(job));
    p.server.close();
  },
  "a printer that never closes its side": async () => {
    const p = await fakePrinter({ holdOpen: true });
    const t0 = Date.now();
    await W.send(Buffer.from("KOT"), "127.0.0.1", p.port);
    assert.strictEqual(String(p.jobs[0]), "KOT");
    assert.ok(Date.now() - t0 < 3000);
    p.server.close();
  },
  "a printer out of paper is reported": async () => {
    const p = await fakePrinter({ stuck: true });
    await assert.rejects(W.send(Buffer.alloc(20000000), "127.0.0.1", p.port, { stallMs: 400 }), /stopped taking/);
    p.server.close();
  },
  "a busy printer is tried again": async () => {
    const free = await fakePrinter(); // a port that is then closed
    await new Promise((r) => free.server.close(r));
    setTimeout(async () => { free.again = await fakePrinter({ port: free.port }); }, 150);
    await W.send(Buffer.from("x"), "127.0.0.1", free.port, { retryMs: 150 });
    assert.strictEqual(free.again.jobs.length, 1);
    free.again.server.close();
  },
  "nothing there": async () => {
    const free = await fakePrinter();
    await new Promise((r) => free.server.close(r));
    await assert.rejects(W.send(Buffer.from("x"), "127.0.0.1", free.port, { retryMs: 10 }), /did not answer.*ECONNREFUSED/);
  },
  "saved printers": () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wifi-")), "wifi-printers.json");
    const s = new W.Store(file);
    assert.deepStrictEqual(s.list, []);
    s.add({ address: "192.168.1.50", name: " Kitchen ", paper: "80mm", type: "star", mode: "raster" });
    assert.throws(() => s.add({ address: "192.168.1.50", name: "Again" }), /already been added/);
    assert.throws(() => s.add({ address: "printer.example", name: "x" }));
    assert.throws(() => s.add({ address: "192.168.1.51", name: "  " }), /name/);
    assert.deepStrictEqual(new W.Store(file).get("192.168.1.50"),
      { id: "192.168.1.50", address: "192.168.1.50", port: 9100, name: "Kitchen", paper: "80mm", type: "star", mode: "raster" });
    s.remove("192.168.1.50");
    assert.deepStrictEqual(new W.Store(file).list, []);
    fs.writeFileSync(file, "{broken");
    const bad = new W.Store(file);
    assert.ok(bad.error && bad.list.length === 0);
  },
  "type guessed from the name": () => {
    assert.deepStrictEqual(["Star Micronics", "TSP143IIILAN", "192.168.1.50:9100"].map(W.guessType), ["star", "star", "escpos"]);
  },
};
if (process.argv.includes("--scan")) {
  tests["search this computer's own network"] = async () => {
    const p = await fakePrinter({ port: 9100, host: "0.0.0.0" });
    const mine = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
    const seen = [];
    const t0 = Date.now();
    const { printers, scanned } = await W.scan({ onFound: (f) => seen.push(f.address) });
    console.log(`     ${scanned} addresses in ${Date.now() - t0} ms, found: ${printers.map((x) => x.name).join(", ")}`);
    assert.ok(printers.some((x) => mine.includes(x.address)));
    assert.strictEqual(seen.length, printers.length);
    const stop = new AbortController();
    const t1 = Date.now();
    setTimeout(() => stop.abort(), 100);
    await W.scan({ signal: stop.signal });
    assert.ok(Date.now() - t1 < 1000, "stops at once");
    p.server.close();
  };
}

Promise.all(Object.entries(tests).map(async ([name, fn]) => {
  try { await fn(); console.log("ok   " + name); return true; }
  catch (e) { console.log("FAIL " + name + "\n     " + e.stack); return false; }
})).then((r) => process.exit(r.every(Boolean) ? 0 : 1));
