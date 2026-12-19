// Essai de la passerelle Foxglove, contre une simulation deja lancee.
//
//   .\scripts\sim.ps1
//   node scripts/foxglove-smoke-test.mjs
//
// Parle le protocole WebSocket de Foxglove comme le ferait l'application : lit les
// donnees affichees, verifie qu'on ne peut pas ecrire sur la sortie de robot-safety, puis
// envoie un but de navigation et attend que le robot y arrive.

import { createRequire } from "node:module";
const WebSocket = createRequire(new URL("../api/package.json", import.meta.url))("ws");

const URL_ = process.env.FOXGLOVE_URL ?? "ws://127.0.0.1:8765";
const GOAL = { x: Number(process.argv[2] ?? 1.5), y: Number(process.argv[3] ?? -1.0) };
const TOLERANCE = 0.45;
const FORBIDDEN = "/robot_core/cmd_vel_safe";
const DISPLAYED = ["/map", "/scan", "/tf", "/odom", "/robot_description", "/camera/image_raw",
  "/robot_core/state"];
const SERVICES = ["emergency_stop", "clear_emergency_stop", "clear_safe_stop"].map((s) => `/robot_core/${s}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log(`  OK  ${m}`);
const fail = (m) => { console.error(`ECHEC : ${m}`); process.exit(1); };
async function until(test, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (test()) return; await sleep(100); }
  fail(what());
}

const channels = new Map(), services = new Set(), subs = new Map(), received = new Set();
let odom = null;

// CDR petit-boutiste ; les alignements se comptent apres l'en-tete de 4 octets.
function readOdom(b) {
  let o = 8;
  for (let i = 0; i < 2; i++) { o = (o + 3) & ~3; o += 4 + b.readUInt32LE(4 + o); }
  o = (o + 7) & ~7;
  return { x: b.readDoubleLE(4 + o), y: b.readDoubleLE(12 + o) };
}
function cdrGoal({ x, y }) {
  const b = Buffer.alloc(4 + 16 + 56);
  b[1] = 1;
  b.writeUInt32LE(4, 12); b.write("map\0", 16, "latin1");
  b.writeDoubleLE(x, 20); b.writeDoubleLE(y, 28); b.writeDoubleLE(1, 68);
  return b;
}
function cdrTwist(v) { const b = Buffer.alloc(52); b[1] = 1; b.writeDoubleLE(v, 4); return b; }

const ws = new WebSocket(URL_, ["foxglove.sdk.v1", "foxglove.websocket.v1"]);
ws.on("error", (e) => fail(`connexion a ${URL_} : ${e.message}`));
ws.on("message", (data, binary) => {
  if (binary) {
    if (data[0] !== 1) return;
    const topic = subs.get(data.readUInt32LE(1));
    received.add(topic);
    if (topic === "/odom") odom = readOdom(data.subarray(13));
    return;
  }
  const m = JSON.parse(data.toString());
  if (m.op === "advertise") for (const c of m.channels) channels.set(c.topic, c);
  if (m.op === "advertiseServices") for (const s of m.services) services.add(s.name);
});
const send = (id, payload) => {
  const head = Buffer.alloc(5); head[0] = 1; head.writeUInt32LE(id, 1);
  ws.send(Buffer.concat([head, payload]));
};
const advertise = (id, topic, schemaName) =>
  ws.send(JSON.stringify({ op: "advertise", channels: [{ id, topic, encoding: "cdr", schemaName }] }));

console.log("== 1. Foxglove recoit tout ce que l'affichage montre ==");
await until(() => DISPLAYED.every((t) => channels.has(t)) && SERVICES.every((s) => services.has(s)), 20000,
  () => `absents : ${[...DISPLAYED.filter((t) => !channels.has(t)), ...SERVICES.filter((s) => !services.has(s))]}`);
DISPLAYED.forEach((t, i) => subs.set(i + 1, t));
ws.send(JSON.stringify({ op: "subscribe",
  subscriptions: DISPLAYED.map((t, i) => ({ id: i + 1, channelId: channels.get(t).id })) }));
await until(() => DISPLAYED.every((t) => received.has(t)), 30000,
  () => `aucune donnee sur : ${DISPLAYED.filter((t) => !received.has(t))}`);
ok(`${DISPLAYED.length} flux recus, boutons d'arret disponibles`);

console.log("== 2. Impossible de contourner robot-safety ==");
const before = { ...odom };
advertise(1, FORBIDDEN, "geometry_msgs/msg/Twist");
for (let i = 0; i < 40; i++) { send(1, cdrTwist(0.3)); await sleep(50); }
const drift = Math.hypot(odom.x - before.x, odom.y - before.y);
if (drift > 0.03) fail(`le robot a bouge de ${drift.toFixed(3)} m par ${FORBIDDEN}`);
ok(`ecriture sur ${FORBIDDEN} sans effet, robot immobile`);

console.log(`== 3. Un but pose sur la carte est atteint (${GOAL.x}, ${GOAL.y}) ==`);
const distance = () => Math.hypot(odom.x - GOAL.x, odom.y - GOAL.y);
if (distance() < 2 * TOLERANCE) fail("le robot est deja sur le but : donne un autre point en argument");
advertise(2, "/goal_pose", "geometry_msgs/msg/PoseStamped");
await sleep(2000); // laisse a DDS le temps de relier l'editeur a bt_navigator
send(2, cdrGoal(GOAL));
const start = Date.now();
await until(() => distance() <= TOLERANCE, 90000,
  () => `encore a ${distance().toFixed(2)} m du but apres 90 s`);
ok(`arrive a ${distance().toFixed(2)} m du but en ${((Date.now() - start) / 1000).toFixed(0)} s`);
ws.close();
