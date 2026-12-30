// Wi-Fi / LAN printers: finding them, keeping the ones added, and sending jobs
// straight to them over TCP (raw port 9100), without a Windows driver.
//
// Same behaviour as the Android app (add_wifi_printer_screen.dart and
// thermal_printer_plus): every address of this device's own /24 network is
// tried on port 9100 at once with a 5 s timeout, and whatever accepts is
// listed as "<ip>:9100". A printer's id is its IP address.
//
// Plain Node, no Electron: runs on the Windows 7 build (Electron 22) and in
// test-wifi-printers.js.
const net = require("net");
const os = require("os");
const fs = require("fs");

const PORT = 9100;
const CONNECT_TIMEOUT_MS = 5000;
const SCAN_AT_ONCE = 254; // one whole /24
const STALL_TIMEOUT_MS = 30000; // the printer stopped taking the job
const CHUNK = 16 * 1024;

// Adapters that are not the shop's network: virtual machines and VPNs.
const SKIP_ADAPTER_RE = /vethernet|vmware|virtualbox|hyper-v|wsl|docker|bridge|loopback|tailscale|zerotier|wireguard|openvpn|vpn|\btap\b|utun|\btun\d/i;
const isIPv4 = (v) => typeof v === "string" && net.isIP(v) === 4;

function isPrivate(ip) {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
const toInt = (ip) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");

// The addresses to try: the /24 around each of this PC's own private
// addresses, or less when its network is smaller than that. Never wider.
function hostsToScan(interfaces = os.networkInterfaces()) {
  const hosts = new Set();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (SKIP_ADAPTER_RE.test(name)) continue;
    for (const a of addrs || []) {
      if ((a.family !== "IPv4" && a.family !== 4) || a.internal || !isPrivate(a.address)) continue;
      const size = Math.min(256, 2 ** 32 - toInt(a.netmask || "255.255.255.0"));
      if (size < 4) continue; // point to point
      const base = Math.floor(toInt(a.address) / size) * size;
      for (let i = 1; i < size - 1; i++) hosts.add(toIp(base + i));
    }
  }
  return [...hosts];
}

// True when something accepts a connection there. Opens and closes, sends
// nothing. `stops` collects how to give up early.
function probe(ip, port, timeoutMs, stops) {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port });
    const done = (ok) => {
      clearTimeout(timer);
      stops.delete(stop);
      s.destroy();
      resolve(ok);
    };
    const stop = () => done(false);
    const timer = setTimeout(stop, timeoutMs);
    stops.add(stop);
    s.once("connect", () => done(true));
    s.on("error", stop);
  });
}

// Finds printers; onFound({ address, name }) as each answers. Resolves with
// { printers, scanned } when every address was tried or `signal` aborted it.
async function scan({ hosts = hostsToScan(), port = PORT, timeoutMs = CONNECT_TIMEOUT_MS, signal, onFound } = {}) {
  const printers = [];
  const stops = new Set();
  const stopped = () => !!signal && signal.aborted;
  if (signal) signal.addEventListener("abort", () => [...stops].forEach((stop) => stop()));
  let next = 0;
  const worker = async () => {
    while (next < hosts.length && !stopped()) {
      const address = hosts[next++];
      if (await probe(address, port, timeoutMs, stops)) {
        const p = { address, name: `${address}:${port}` };
        printers.push(p);
        if (onFound) onFound(p);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_AT_ONCE, hosts.length) }, worker));
  return { printers, scanned: hosts.length };
}

const NO_ANSWER = "The printer did not answer. Check that it is on and on the same network.";
const UNREACHABLE = ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ETIMEDOUT"];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function sendOnce(bytes, address, port, timing) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: address, port });
    let connected = false;
    let sent = false; // every byte and our end-of-job handed over
    let timer;
    const finish = (err) => {
      clearTimeout(timer);
      s.destroy();
      if (!err) return resolve();
      err.connected = connected;
      reject(err);
    };
    const arm = (ms, message) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(message ? new Error(message) : null), ms);
    };
    arm(timing.connectMs, NO_ANSWER);
    s.on("error", (e) => finish(sent ? null : e));
    s.on("close", () => finish(sent ? null : new Error("The printer closed the connection before the whole job was sent.")));
    s.resume(); // status bytes some printers send back
    s.once("connect", () => {
      connected = true;
      let at = 0;
      const push = () => {
        if (at >= bytes.length) {
          arm(timing.stallMs, "The printer stopped taking the job. Check its paper and cover.");
          s.end(() => {
            sent = true;
            // The printer closes when it has everything. One that never does
            // gets the Android app's wait, which grows with the job.
            arm(Math.min(30000, Math.max(2000, Math.round(bytes.length / 50))));
          });
          return;
        }
        arm(timing.stallMs, "The printer stopped taking the job. Check its paper and cover.");
        s.write(bytes.subarray(at, (at += CHUNK)), (err) => { if (!err) push(); });
      };
      push();
    });
  });
}

// Sends one finished job. A printer takes one connection at a time, so one that
// refuses (a phone is printing on it) is tried again; nothing was sent yet.
async function send(bytes, address, port = PORT, opts = {}) {
  const timing = { connectMs: CONNECT_TIMEOUT_MS, stallMs: STALL_TIMEOUT_MS, retryMs: 1500, ...opts };
  for (let attempt = 1; ; attempt++) {
    try {
      return await sendOnce(bytes, address, port, timing);
    } catch (e) {
      if (attempt >= 4 || e.connected || e.code !== "ECONNREFUSED") {
        // Shown to the partner; the code stays for the log.
        if (!e.connected && UNREACHABLE.includes(e.code)) e.message = `${NO_ANSWER} (${e.code})`;
        throw e;
      }
      await wait(timing.retryMs);
    }
  }
}

// Star TSP100 / TSP143 by name, as the Android app guesses it.
const STAR_NAME_RE = /^star micronics\b|\btsp ?1\d\d|\btsp1\d\d/i;
const guessType = (name) => (STAR_NAME_RE.test(String(name || "").trim()) ? "star" : "escpos");

// One saved printer: { id, address, port, name, paper, type, mode }, or null.
function clean(raw) {
  if (!raw || !isIPv4(raw.address)) return null;
  const name = String(raw.name || "").trim().slice(0, 120);
  if (!name) return null;
  const port = Number(raw.port);
  return {
    id: raw.address,
    address: raw.address,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : PORT,
    name,
    paper: ["58mm", "80mm", "100mm"].includes(raw.paper) ? raw.paper : "58mm",
    type: raw.type === "star" ? "star" : "escpos",
    mode: raw.mode === "escpos" ? "escpos" : "raster",
  };
}

// The added printers, in their own file so print-config.json (and every PC
// without a Wi-Fi printer) stays as it is.
class Store {
  constructor(file) {
    this.file = file;
    this.list = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      this.list = (Array.isArray(raw) ? raw : []).map(clean).filter(Boolean);
    } catch (e) {
      if (e.code !== "ENOENT") this.error = e.message;
    }
  }
  get(id) { return this.list.find((p) => p.id === id) || null; }
  save(list) {
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2));
    this.list = list;
  }
  add(raw) {
    const p = clean(raw);
    if (!p) throw new Error("Enter a name for the printer.");
    if (this.get(p.id)) throw new Error("This printer has already been added.");
    this.save([...this.list, p]);
    return p;
  }
  remove(id) { this.save(this.list.filter((p) => p.id !== id)); }
}

module.exports = { PORT, hostsToScan, scan, send, guessType, clean, isIPv4, Store };
