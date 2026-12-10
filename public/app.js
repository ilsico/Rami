// Rami — compteur de points partagé (PWA + Firebase Realtime Database)
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getDatabase, ref, onValue, set, update, push, remove, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const firebaseConfig = {
  apiKey: "AIzaSyCC2Fq3MvvlCh23F8wX0RYXb-MMwjNzU2w",
  authDomain: "rami-6968b.firebaseapp.com",
  databaseURL: "https://rami-6968b-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "rami-6968b",
  storageBucket: "rami-6968b.firebasestorage.app",
  messagingSenderId: "945769995084",
  appId: "1:945769995084:web:24b16a3f74b18b94b10de9",
};

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getDatabase(fbApp);

// Barème des cartes (modifiable ici)
const CARDS = [
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ k: String(n), label: String(n), v: n })),
  { k: "V", label: "V", v: 10 },
  { k: "D", label: "D", v: 10 },
  { k: "R", label: "R", v: 10 },
  { k: "A", label: "As", v: 11 },
  { k: "J", label: "Joker", v: 20 },
];
const CARD = Object.fromEntries(CARDS.map((c) => [c.k, c]));
const COLORS = ["#C8412F", "#2F5DA8", "#D9A441", "#7A4FA0", "#2A8C8C", "#E07A3F", "#5B6B2F"];
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const NIGHT_SHIFT_H = 6; // une soirée va de 6h à 6h le lendemain
const LS_KEY = "rami.code";

const storage = {
  get() { try { return localStorage.getItem(LS_KEY); } catch { return null; } },
  set(v) { try { v ? localStorage.setItem(LS_KEY, v) : localStorage.removeItem(LS_KEY); } catch {} },
};

// ---------------------------------------------------------------------------
// État
// ---------------------------------------------------------------------------
const S = {
  uid: null,
  code: storage.get(),
  group: null,
  loading: true,
  online: true,
  error: "",
  view: "board",
  sheet: null,
  toggled: new Set(),
  drafts: {},
  newPlayer: "",
  start: {
    names: ["", ""],
    starts: ["", ""],
    join: (new URLSearchParams(location.search).get("g") || "").toUpperCase().slice(0, 6),
  },
};
let unsub = null;
const $app = document.getElementById("app");
const $toast = document.getElementById("toast");

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => Number(n).toLocaleString("fr-FR");
const pl = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => push(ref(db, "_ids")).key; // génère un id sans rien écrire
const randCode = () => Array.from(crypto.getRandomValues(new Uint32Array(6)), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const initial = (name) => (String(name || "?").trim()[0] || "?").toUpperCase();
const timeOf = (ts) => new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const nightDate = (ts) => new Date(ts - NIGHT_SHIFT_H * 3600e3);
const nightKey = (ts) => { const d = nightDate(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

// Vibration
// • Android : navigator.vibrate, appelable depuis le code.
// • iPhone : le seul retour haptique offert au web est celui d'un <input type="checkbox" switch>.
//   Depuis juin 2026, iOS ne le joue plus pour un clic simulé (label.click()) : il faut un vrai
//   toucher. On pose donc un label invisible sur chaque bouton, qui transmet le toucher à
//   l'interrupteur (même technique que Mooderia, paquet « ios-haptics »).
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const HAPTIC_TARGETS = ".key, .pad-row .btn, .seg button, .erow, .fab";
function haptic() {
  if (!navigator.vibrate) return;
  try { navigator.vibrate(10); } catch {}
}
function addHapticTargets() {
  if (!IS_IOS) return;
  $app.querySelectorAll(HAPTIC_TARGETS).forEach((el) => {
    if (el.querySelector(":scope > .haptic-hit")) return;
    const label = document.createElement("label");
    label.className = "haptic-hit";
    label.setAttribute("aria-hidden", "true");
    const sw = document.createElement("input");
    sw.type = "checkbox";
    sw.setAttribute("switch", "");
    sw.tabIndex = -1;
    // Le clic renvoyé par le label à l'interrupteur ne doit pas déclencher l'action une 2e fois
    sw.addEventListener("click", (e) => e.stopPropagation());
    label.appendChild(sw);
    el.appendChild(label);
  });
}
const HAPTIC_ACTIONS = new Set(["card", "digit", "sign", "back", "clear", "finish", "special", "save", "next", "new-round", "mode", "sel"]);

let toastTimer;
function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove("show"), 2200);
}

function entryValue(e) {
  if (!e) return null;
  if (e.text !== "" && e.text !== "-") return parseInt(e.text, 10);
  if (e.cards.length) return e.cards.reduce((s, k) => s + CARD[k].v, 0);
  return null;
}

// ---------------------------------------------------------------------------
// Calculs (totaux, manches, soirées, stats)
// ---------------------------------------------------------------------------
function compute(g) {
  const players = Object.entries(g.players || {})
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const byId = Object.fromEntries(players.map((p) => [p.id, p]));
  const rounds = Object.entries(g.rounds || {})
    .map(([id, r]) => ({ id, ...r, ts: typeof r.ts === "number" ? r.ts : Date.now(), scores: r.scores || {} }))
    .sort((a, b) => a.ts - b.ts);

  const totals = {}, roundWins = {}, nightWins = {}, streak = {}, best = {}, secs = {}, mols = {}, ramis = {};
  players.forEach((p) => {
    totals[p.id] = p.start || 0; roundWins[p.id] = 0; nightWins[p.id] = 0;
    streak[p.id] = 0; best[p.id] = 0; secs[p.id] = 0; mols[p.id] = 0; ramis[p.id] = 0;
  });

  rounds.forEach((r, i) => {
    r.n = i + 1;
    const vals = Object.entries(r.scores).filter(([pid]) => byId[pid]);
    const min = Math.min(...vals.map(([, v]) => v));
    r.winners = vals.filter(([, v]) => v === min).map(([pid]) => pid);
    vals.forEach(([pid, v]) => { totals[pid] += v; });
    r.winners.forEach((pid) => roundWins[pid]++);
    // Rami sec : les autres prennent 200. Rami molle : leurs points sont doublés.
    // (Anciennes manches : « sec » sans « np » correspond à un rami molle.)
    // Rami : les autres (qui n'ont rien posé) prennent 100.
    r.kind = r.rami ? "rami" : r.mol ? "mol" : r.sec ? (r.np ? "sec" : "mol") : null;
    r.special = r.rami || r.mol || r.sec || null;
    if (r.kind && byId[r.special]) ({ rami: ramis, sec: secs, mol: mols })[r.kind][r.special]++;
    // Séries de manches gagnées d'affilée
    r.broken = [];
    vals.forEach(([pid]) => {
      if (r.winners.includes(pid)) streak[pid]++;
      else {
        if (streak[pid] >= 3) r.broken.push({ pid, n: streak[pid] });
        streak[pid] = 0;
      }
      best[pid] = Math.max(best[pid], streak[pid]);
    });
    r.streak = { ...streak };
  });

  // Soirées
  const nights = [];
  const map = new Map();
  rounds.forEach((r) => {
    const key = nightKey(r.ts);
    if (!map.has(key)) {
      const n = { key, ts: r.ts, rounds: [], sums: {}, played: {} };
      map.set(key, n);
      nights.push(n);
    }
    const n = map.get(key);
    n.rounds.push(r);
    Object.entries(r.scores).forEach(([pid, v]) => {
      if (!byId[pid]) return;
      n.sums[pid] = (n.sums[pid] || 0) + v;
      n.played[pid] = (n.played[pid] || 0) + 1;
    });
  });
  nights.forEach((n) => {
    // Seuls ceux qui ont joué toutes les manches de la soirée peuvent la gagner
    let eligible = Object.keys(n.sums).filter((pid) => n.played[pid] === n.rounds.length);
    if (!eligible.length) eligible = Object.keys(n.sums);
    const min = Math.min(...eligible.map((pid) => n.sums[pid]));
    n.winners = eligible.filter((pid) => n.sums[pid] === min);
    n.winners.forEach((pid) => nightWins[pid]++);
  });
  nights.reverse();

  const active = players.filter((p) => !p.hidden);
  const ranking = [...active].sort((a, b) => totals[a.id] - totals[b.id]);
  return { players, byId, active, rounds, totals, roundWins, nightWins, nights, ranking, streak, best, secs, mols, ramis };
}

// ---------------------------------------------------------------------------
// Messages narguants
// ---------------------------------------------------------------------------
const TAUNTS = {
  s3: [
    "{w} enchaîne 3 manches. {l}, tu joues ou tu décores la table ?",
    "3 d'affilée pour {w}. {l} commence à ressembler à un sponsor.",
    "Triplé de {w}. {l}, les cartes se tiennent dans l'autre sens.",
    "{w} : 3 manches. {l} : toujours à l'échauffement.",
    "3 de suite. {l}, c'est pas grave, l'important c'est de participer. Paraît-il.",
  ],
  s4: [
    "4 manches de suite. {l}, on peut passer aux petits chevaux si tu préfères.",
    "{w} en est à 4. {l} mélange bien, c'est déjà ça.",
    "4 d'affilée. À ce stade, {l} ne joue plus, {l} fait des dons.",
    "4 sur 4. {l} devrait relire les règles. Ou les lire, tout court.",
  ],
  s5: [
    "{n} manches d'affilée. {w} ne joue plus contre {l}, {w} s'entraîne.",
    "{n} de suite pour {w}. {l}, on appelle quelqu'un ?",
    "Série de {n}. {l} devrait sérieusement envisager le solitaire.",
    "{w} : {n} victoires d'affilée. {l} : {n} bonnes raisons de changer de jeu.",
    "{n} d'affilée. Il faudrait peut-être prévenir {l} que la partie a commencé.",
  ],
  rami: [
    "Rami de {w}. {l} n'a rien posé : 100 points, merci pour la participation.",
    "{w} fait rami pendant que {l} admire ses cartes. 100 points.",
    "{l} n'a rien posé. {w} ramasse, {l} prend 100.",
    "100 points pour {l}. Poser, c'est pas interdit, tu sais.",
  ],
  sec: [
    "{w} pose tout d'un coup. 200 points dans la vue pour {l}.",
    "Rami sec de {w}. {l} prend 200 points et une leçon gratuite.",
    "{w} sort sec. {l} encaisse 200 points. Ça fait mal.",
    "200 points pour {l}. Rien vu venir, hein ?",
  ],
  mol: [
    "Rami molle de {w} ! Les points de {l} sont doublés. Ça pique.",
    "{w} sort en rami molle. {l} paie le double, tarif spécial.",
    "Rami molle et sans pitié : {w} double l'addition de {l}.",
    "{w} fait un rami molle. {l} prend le double, merci au revoir.",
  ],
  broken: [
    "{b} casse la série de {n} de {w}. Il était temps.",
    "Fin de la série de {w} ({n} d'affilée). {b} se réveille enfin.",
    "{b} arrête le massacre : la série de {n} de {w}, c'est fini.",
  ],
};
const SP_LABEL = { rami: "Rami", mol: "Rami molle", sec: "Rami sec" };
const SP_POINTS = { rami: 100, sec: 200 }; // points d'office pour les autres (molle : doublés)
const hashStr = (str) => [...str].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);
const pick = (list, seed) => list[hashStr(seed) % list.length];
const fill = (t, o) => t.replace(/\{(\w)\}/g, (_, k) => o[k] ?? "");

function eventFor(c, r) {
  const names = (ids) => ids.map((id) => c.byId[id]?.name || "?").join(" et ");
  const players = Object.keys(r.scores).filter((pid) => c.byId[pid]);
  if (r.kind && c.byId[r.special]) {
    const others = players.filter((pid) => pid !== r.special);
    let text = fill(pick(TAUNTS[r.kind], r.id), { w: names([r.special]), l: names(others) });
    const n = r.streak[r.special];
    if (n >= 3) text += ` Et ça fait ${n} d'affilée.`;
    return { title: SP_LABEL[r.kind], text };
  }
  if (r.winners.length === 1) {
    const w = r.winners[0];
    const n = r.streak[w];
    if (n >= 3) {
      const list = n === 3 ? TAUNTS.s3 : n === 4 ? TAUNTS.s4 : TAUNTS.s5;
      const losers = players.filter((pid) => pid !== w);
      return { title: `${n} d'affilée`, text: fill(pick(list, r.id), { w: names([w]), l: names(losers), n }) };
    }
  }
  if (r.broken.length) {
    const b = r.broken.sort((x, y) => y.n - x.n)[0];
    return {
      title: "Fin de série",
      text: fill(pick(TAUNTS.broken, r.id), { w: names([b.pid]), b: names(r.winners), n: b.n }),
    };
  }
  return null;
}

// Affiche le message de la dernière manche si elle est nouvelle pour ce téléphone
function checkEvents(c) {
  if (!c.rounds.length || !S.code) return;
  const last = c.rounds[c.rounds.length - 1];
  const key = `rami.seen.${S.code}`;
  let seen = null;
  try { seen = JSON.parse(localStorage.getItem(key) || "null"); } catch {}
  const save = (v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} };
  if (!seen) return save({ id: last.id, ts: last.ts });
  if (seen.id === last.id || last.ts <= seen.ts) return;
  save({ id: last.id, ts: last.ts });
  const ev = eventFor(c, last);
  if (ev) S.taunt = ev;
}

// ---------------------------------------------------------------------------
// Firebase : auth, groupe, écritures
// ---------------------------------------------------------------------------
function fail(msg, err) {
  if (err) console.error(err);
  S.error = msg;
  S.loading = false;
  render();
}

onAuthStateChanged(auth, (user) => {
  if (!user) {
    signInAnonymously(auth).catch((e) => fail("Connexion impossible. Vérifie ta connexion internet puis relance l'appli.", e));
    return;
  }
  S.uid = user.uid;
  if (S.code) openGroup(S.code, { returning: true });
  else { S.loading = false; render(); }
});

let offTimer;
onValue(ref(db, ".info/connected"), (snap) => {
  clearTimeout(offTimer);
  if (snap.val()) { if (!S.online) { S.online = true; render(); } }
  else offTimer = setTimeout(() => { S.online = false; render(); }, 3000);
});

async function openGroup(code, { returning = false, created = false } = {}) {
  code = code.toUpperCase().trim();
  S.loading = true;
  S.error = "";
  render();

  if (!created) {
    // S'ajoute (ou se ré-ajoute) comme membre du groupe
    const write = set(ref(db, `groups/${code}/members/${S.uid}`), true);
    if (returning) {
      write.catch(() => {});
      await Promise.race([write, sleep(4000)]);
    } else {
      try { await write; }
      catch (e) {
        S.loading = false;
        S.error = "Code introuvable. Vérifie les 6 caractères.";
        render();
        return;
      }
    }
  }

  S.code = code;
  storage.set(code);
  unsub?.();
  unsub = onValue(
    ref(db, `groups/${code}`),
    (snap) => {
      if (!snap.exists()) return leave("Ce compteur n'existe plus.");
      S.group = snap.val();
      S.loading = false;
      checkEvents(compute(S.group));
      render();
    },
    (err) => { console.error(err); leave("Accès refusé à ce compteur. Entre à nouveau le code."); },
  );
}

function leave(msg = "") {
  unsub?.();
  unsub = null;
  S.code = null;
  S.group = null;
  S.sheet = null;
  S.view = "board";
  S.loading = false;
  S.error = msg;
  storage.set(null);
  render();
}

async function createGroup() {
  const list = S.start.names
    .map((n, i) => ({ name: n.trim().slice(0, 30), start: parseInt(S.start.starts[i], 10) || 0 }))
    .filter((p) => p.name);
  if (list.length < 2) return toast("Il faut au moins 2 joueurs");
  const players = {};
  list.forEach((p, i) => {
    players[newId()] = { name: p.name, color: COLORS[i % COLORS.length], order: i, start: p.start };
  });
  S.loading = true;
  render();
  for (let i = 0; i < 5; i++) {
    const code = randCode();
    try {
      await set(ref(db, `groups/${code}`), {
        createdAt: serverTimestamp(),
        members: { [S.uid]: true },
        players,
      });
      return openGroup(code, { created: true });
    } catch (e) {
      console.warn("Code déjà pris ou erreur", e);
    }
  }
  fail("Impossible de créer le compteur. Vérifie que les règles de la base sont bien déployées.");
}

const groupRef = (path = "") => ref(db, `groups/${S.code}${path ? "/" + path : ""}`);
const writeErr = (e) => { console.error(e); toast("Erreur d'enregistrement"); };

// ---------------------------------------------------------------------------
// Saisie d'une manche
// ---------------------------------------------------------------------------
function openSheet(roundId = null) {
  const c = compute(S.group);
  const entries = {};
  if (roundId) {
    const r = c.rounds.find((x) => x.id === roundId);
    if (!r) return;
    const order = c.players.filter((p) => p.id in r.scores).map((p) => p.id);
    order.forEach((pid) => (entries[pid] = { cards: [], text: String(r.scores[pid]) }));
    S.sheet = { roundId, n: r.n, ts: r.ts, order, entries, sel: order[0], mode: "digits", sp: null, wasKind: r.kind, fresh: true };
  } else {
    if (c.active.length < 2) return toast("Ajoute au moins 2 joueurs dans Réglages");
    const order = c.active.map((p) => p.id);
    order.forEach((pid) => (entries[pid] = { cards: [], text: "" }));
    S.sheet = { roundId: null, n: c.rounds.length + 1, order, entries, sel: order[0], mode: "cards", sp: null, fresh: true };
  }
  render();
}

// Score final d'un joueur dans la saisie
// Rami sec : les autres prennent 200 d'office. Rami molle : leurs points restants sont doublés.
function finalValue(sh, pid) {
  if (sh.sp && pid !== sh.sp.pid) {
    if (SP_POINTS[sh.sp.type]) return SP_POINTS[sh.sp.type];
    const v = entryValue(sh.entries[pid]);
    return v === null ? null : v * 2;
  }
  return entryValue(sh.entries[pid]);
}

function selectNextEmpty() {
  const sh = S.sheet;
  const i = sh.order.indexOf(sh.sel);
  const rest = [...sh.order.slice(i + 1), ...sh.order.slice(0, i)];
  const next = rest.find((pid) => finalValue(sh, pid) === null);
  if (next) sh.sel = next;
}

function saveRound() {
  const sh = S.sheet;
  const scores = {};
  for (const pid of sh.order) {
    const v = finalValue(sh, pid);
    if (v === null || Number.isNaN(v)) {
      sh.sel = pid;
      render();
      return toast(`Il manque le score de ${S.group.players[pid]?.name || "un joueur"}`);
    }
    scores[pid] = v;
  }
  if (sh.roundId) update(groupRef(`rounds/${sh.roundId}`), { scores }).catch(writeErr);
  else {
    const round = { ts: serverTimestamp(), scores, by: S.uid };
    if (sh.sp) round[sh.sp.type] = sh.sp.pid;
    push(groupRef("rounds"), round).catch(writeErr);
  }
  const edited = !!sh.roundId;
  S.sheet = null;
  render();
  toast(edited ? "Manche modifiée" : `Manche ${sh.n} enregistrée`);
}

// ---------------------------------------------------------------------------
// Actions (clics)
// ---------------------------------------------------------------------------
const A = {
  tab(b) { S.view = b.dataset.view; render(); window.scrollTo(0, 0); },
  "new-round"() { openSheet(null); },
  "edit-round"(b) { openSheet(b.dataset.id); },
  "close-sheet"() { S.sheet = null; render(); },
  sel(b) { S.sheet.sel = b.dataset.pid; render(); },
  mode(b) { S.sheet.mode = b.dataset.mode; render(); },
  card(b) {
    const e = S.sheet.entries[S.sheet.sel];
    e.text = "";
    e.cards.push(b.dataset.k);
    render();
  },
  digit(b) {
    const e = S.sheet.entries[S.sheet.sel];
    if (e.cards.length) e.cards = [];
    const neg = e.text.startsWith("-");
    let digits = e.text.replace("-", "");
    if (digits === "0") digits = "";
    if (digits.length >= 4) return;
    digits += b.dataset.d;
    e.text = (neg ? "-" : "") + digits;
    render();
  },
  sign() {
    const e = S.sheet.entries[S.sheet.sel];
    if (e.cards.length) { e.text = String(entryValue(e)); e.cards = []; }
    e.text = e.text.startsWith("-") ? e.text.slice(1) : "-" + e.text;
    render();
  },
  back() {
    const e = S.sheet.entries[S.sheet.sel];
    if (e.text) e.text = e.text.slice(0, -1);
    else e.cards.pop();
    render();
  },
  clear() {
    const e = S.sheet.entries[S.sheet.sel];
    e.text = ""; e.cards = [];
    render();
  },
  finish() {
    const e = S.sheet.entries[S.sheet.sel];
    if (S.sheet.sp && S.sheet.sp.pid === S.sheet.sel) S.sheet.sp = null;
    e.text = "0"; e.cards = [];
    selectNextEmpty();
    render();
  },
  next() { selectNextEmpty(); render(); },
  // Rami sec / Rami molle : le joueur sélectionné est celui qui l'a fait
  special(b) {
    const sh = S.sheet;
    const type = b.dataset.type;
    if (sh.sp && sh.sp.type === type && sh.sp.pid === sh.sel) { sh.sp = null; render(); return; }
    sh.sp = { type, pid: sh.sel };
    const e = sh.entries[sh.sel];
    e.text = "0"; e.cards = [];
    selectNextEmpty();
    render();
  },
  "close-taunt"() { S.taunt = null; render(); },
  save() { saveRound(); },
  "delete-round"() {
    const sh = S.sheet;
    if (!confirm(`Supprimer la manche ${sh.n} ? Les totaux seront recalculés.`)) return;
    remove(groupRef(`rounds/${sh.roundId}`)).catch(writeErr);
    S.sheet = null;
    render();
    toast("Manche supprimée");
  },
  "toggle-night"(b) {
    const k = b.dataset.key;
    S.toggled.has(k) ? S.toggled.delete(k) : S.toggled.add(k);
    render();
  },
  async share() {
    const url = `${location.origin}${location.pathname}?g=${S.code}`;
    const text = `On compte les points du rami ici : ${url}\nCode du compteur : ${S.code}`;
    if (navigator.share) {
      try { await navigator.share({ title: "Rami", text }); } catch {}
    } else {
      try { await navigator.clipboard.writeText(text); toast("Lien copié"); }
      catch { prompt("Code du compteur", S.code); }
    }
  },
  "copy-code"() {
    navigator.clipboard?.writeText(S.code).then(() => toast("Code copié"), () => {});
  },
  leave() {
    if (!confirm("Quitter ce compteur sur ce téléphone ?\nLes scores restent enregistrés : tu pourras revenir avec le code.")) return;
    leave();
  },
  color(b) {
    const pid = b.dataset.pid;
    const cur = S.group.players[pid]?.color;
    const next = COLORS[(COLORS.indexOf(cur) + 1) % COLORS.length];
    update(groupRef(`players/${pid}`), { color: next }).catch(writeErr);
  },
  hide(b) {
    const p = S.group.players[b.dataset.pid];
    if (!confirm(`Retirer ${p.name} du tableau ?\nSon historique est conservé et tu pourras le remettre.`)) return;
    update(groupRef(`players/${b.dataset.pid}`), { hidden: true }).catch(writeErr);
  },
  unhide(b) { update(groupRef(`players/${b.dataset.pid}`), { hidden: null }).catch(writeErr); },
  "add-player"() {
    const name = S.newPlayer.trim().slice(0, 30);
    if (!name) return toast("Entre un prénom");
    const c = compute(S.group);
    const start = c.active.length ? Math.max(...c.active.map((p) => c.totals[p.id])) : 0;
    const order = Math.max(-1, ...c.players.map((p) => p.order ?? 0)) + 1;
    const color = COLORS[c.players.length % COLORS.length];
    set(groupRef(`players/${newId()}`), { name, color, order, start }).catch(writeErr);
    S.newPlayer = "";
    render();
    toast(`${name} ajouté avec ${fmt(start)} pts`);
  },
  "start-add"() { if (S.start.names.length < 8) { S.start.names.push(""); S.start.starts.push(""); } render(); },
  "start-remove"(b) { S.start.names.splice(+b.dataset.i, 1); S.start.starts.splice(+b.dataset.i, 1); render(); },
  create() { createGroup(); },
  join() {
    const code = S.start.join.trim().toUpperCase();
    if (code.length !== 6) return toast("Le code fait 6 caractères");
    openGroup(code);
  },
  reload() { location.reload(); },
};

$app.addEventListener("click", (e) => {
  const b = e.target.closest("[data-action]");
  if (!b || b.disabled) return;
  const action = b.dataset.action;
  if (HAPTIC_ACTIONS.has(action)) haptic();
  // Sélecteur pour retrouver le même bouton après le rendu et l'animer
  let sel = `[data-action="${action}"]`;
  for (const k of ["k", "d", "pid", "mode", "type"]) if (b.dataset[k] !== undefined) sel += `[data-${k}="${b.dataset[k]}"]`;
  A[action]?.(b, e);
  const nb = $app.querySelector(sel);
  if (nb && nb.matches(".key, .pad-row .btn, .seg button")) {
    nb.classList.remove("tap");
    void nb.offsetWidth;
    nb.classList.add("tap");
  }
});

$app.addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.startName !== undefined) S.start.names[+t.dataset.startName] = t.value;
  else if (t.dataset.startPts !== undefined) {
    t.value = t.value.replace(/[^0-9-]/g, "").slice(0, 6);
    S.start.starts[+t.dataset.startPts] = t.value;
  } else if (t.dataset.editStart) {
    t.value = t.value.replace(/[^0-9-]/g, "").slice(0, 6);
    S.drafts["start-" + t.dataset.editStart] = t.value;
  }
  else if (t.dataset.fid === "join") {
    t.value = t.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    S.start.join = t.value;
  } else if (t.dataset.fid === "newp") S.newPlayer = t.value;
  else if (t.dataset.rename) S.drafts[t.dataset.rename] = t.value;
});

$app.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.editStart) {
    const pid = t.dataset.editStart;
    delete S.drafts["start-" + pid];
    const v = parseInt(t.value, 10) || 0;
    if (v !== (S.group.players[pid]?.start || 0)) {
      update(groupRef(`players/${pid}`), { start: v }).catch(writeErr);
      toast("Points de départ modifiés");
    } else render();
    return;
  }
  if (!t.dataset.rename) return;
  const pid = t.dataset.rename;
  const name = t.value.trim().slice(0, 30);
  delete S.drafts[pid];
  if (name && name !== S.group.players[pid]?.name) update(groupRef(`players/${pid}`), { name }).catch(writeErr);
  else render();
});

$app.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const t = e.target;
  if (t.dataset.fid === "join") A.join();
  else if (t.dataset.fid === "newp") A["add-player"]();
  else if (t.dataset.rename || t.dataset.editStart) t.blur();
});

// ---------------------------------------------------------------------------
// Icônes
// ---------------------------------------------------------------------------
const I = {
  crown: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 7.5l4.5 3.5L12 4.5l4.5 6.5L21 7.5 19.5 18h-15L3 7.5zM5 19.5h14V21H5z"/></svg>`,
  board: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>`,
  history: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="7" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M17 4.5a3 3 0 010 5.6M21 20c0-2.6-1.6-4.8-4-5.6"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3M7.5 7.5L12 3l4.5 4.5M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  chev: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
  back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11v12H9l-6-6 6-6zM12.5 9.5l5 5M17.5 9.5l-5 5"/></svg>`,
  flame: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c1 3.5-1.5 5-1.5 8 0 1.4 1 2.5 2.3 2.5 1.5 0 2.4-1.2 2.2-3 2.3 1.6 4 4.3 4 7.1C19 20.4 15.9 23 12 23s-7-2.6-7-6.4C5 11.2 10.6 8.4 12 2z"/></svg>`,
  logo: `<svg viewBox="0 0 100 100"><rect x="18" y="14" width="46" height="64" rx="8" fill="#1E5A45" transform="rotate(-12 41 46)"/><rect x="36" y="20" width="46" height="64" rx="8" fill="#FFFDF8" stroke="#E4DDCF" stroke-width="2" transform="rotate(10 59 52)"/><path d="M59 64c-9-6-14-10.5-14-16a6.5 6.5 0 0114-2 6.5 6.5 0 0114 2c0 5.5-5 10-14 16z" fill="#C8412F" transform="rotate(10 59 52)"/></svg>`,
};

// ---------------------------------------------------------------------------
// Rendu
// ---------------------------------------------------------------------------
function render() {
  const a = document.activeElement;
  const fid = a?.dataset?.fid;
  let sel = null;
  try { sel = fid ? [a.selectionStart, a.selectionEnd] : null; } catch {}

  $app.innerHTML = view();
  addHapticTargets();
  if (S.sheet) S.sheet.fresh = false;
  if (S.taunt && !S.sheet) S.taunt.fresh = false;
  document.documentElement.classList.toggle("lock", !!S.sheet);

  if (fid) {
    const el = $app.querySelector(`[data-fid="${fid}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      try { if (sel) el.setSelectionRange(sel[0], sel[1]); } catch {}
    }
  }
}

function view() {
  if (S.loading) return loadingView();
  if (!S.code || !S.group) return startView();
  const c = compute(S.group);
  const body = S.view === "history" ? historyView(c) : S.view === "settings" ? settingsView(c) : boardView(c);
  const fab = S.view !== "settings"
    ? `<button class="fab" data-action="new-round">${I.plus}Nouvelle manche</button>` : "";
  const taunt = S.taunt && !S.sheet ? `<div class="taunt ${S.taunt.fresh !== false ? "enter" : ""}" data-action="close-taunt">
      <div class="taunt-card">
        <div class="taunt-title">${esc(S.taunt.title)}</div>
        <div class="taunt-text">${esc(S.taunt.text)}</div>
        <button class="btn primary full" data-action="close-taunt">Bien reçu</button>
      </div>
    </div>` : "";
  return `${header()}<main class="main">${body}</main>${fab}${tabbar()}${S.sheet ? sheetView(c) : ""}${taunt}`;
}

function loadingView() {
  return `<div class="splash">
    <div class="splash-logo">${I.logo}</div>
    <div class="splash-txt">${S.online ? "Connexion…" : "En attente de réseau…"}</div>
  </div>`;
}

function header() {
  return `<header class="top">
    <div class="brand">Rami</div>
    ${S.online ? "" : `<span class="offline">Hors ligne</span>`}
    <button class="code-chip" data-action="share" aria-label="Partager le compteur">${esc(S.code)}${I.share}</button>
  </header>`;
}

function tabbar() {
  const t = (v, icon, label) =>
    `<button class="tab ${S.view === v ? "on" : ""}" data-action="tab" data-view="${v}">${icon}<span>${label}</span></button>`;
  return `<nav class="tabbar">${t("board", I.board, "Tableau")}${t("history", I.history, "Historique")}${t("settings", I.settings, "Joueurs")}</nav>`;
}

function chips(c, scores, winners = []) {
  return `<span class="chips">${c.players
    .filter((p) => p.id in scores)
    .map((p) => `<span class="chip ${winners.includes(p.id) ? "win" : ""}" style="--pc:${p.color}"><i>${esc(initial(p.name))}</i>${fmt(scores[p.id])}</span>`)
    .join("")}</span>`;
}

function boardView(c) {
  if (!c.active.length) return `<div class="empty-state">Aucun joueur. Ajoute-en dans l'onglet Joueurs.</div>`;
  const leadT = c.totals[c.ranking[0].id];
  const cards = c.ranking.map((p, i) => {
    const t = c.totals[p.id];
    const isLead = t === leadT;
    const gap = isLead
      ? (i === 0 ? (c.ranking.length > 1 && c.totals[c.ranking[1].id] === t ? "à égalité" : "en tête") : "à égalité")
      : `+${fmt(t - leadT)}`;
    return `<div class="pcard ${i === 0 ? "lead" : ""}" style="--pc:${p.color}">
      <div class="rank">${isLead ? I.crown : i + 1}</div>
      <div class="pinfo">
        <div class="pname">${esc(p.name)}</div>
        <div class="pmeta">${pl(c.roundWins[p.id], "manche gagnée", "manches gagnées")} · ${pl(c.nightWins[p.id], "soirée", "soirées")}</div>
        ${c.streak[p.id] >= 2 ? `<div class="streak ${c.streak[p.id] >= 3 ? "hot" : ""}">${I.flame}${c.streak[p.id]} d'affilée</div>` : ""}
      </div>
      <div class="ptotal"><div class="num">${fmt(t)}</div><div class="gap">${gap}</div></div>
    </div>`;
  }).join("");

  let extra = "";
  if (!c.rounds.length) {
    extra = `<div class="empty-state">Aucune manche pour l'instant.<br>Après votre première main, appuie sur <b>Nouvelle manche</b>.</div>`;
  } else {
    const last = c.rounds[c.rounds.length - 1];
    const night = c.nights[0];
    const tonight = night.key === nightKey(Date.now());
    extra = `
      <div class="sec">
        <div class="sec-h">Dernière manche</div>
        <button class="box row-btn" data-action="edit-round" data-id="${last.id}">
          <span class="rn">#${last.n}</span><span class="rt">${timeOf(last.ts)}</span>${chips(c, last.scores, last.winners)}
        </button>
      </div>
      <div class="sec">
        <div class="sec-h">${tonight ? "Ce soir" : "Dernière soirée"} · ${pl(night.rounds.length, "manche", "manches")}</div>
        <div class="box">${chips(c, night.sums, night.winners)}</div>
      </div>
      <div class="sec">
        <div class="sec-h">Séries</div>
        <div class="box series">
          <div class="series-head"><span></span><span>Série</span><span>Record</span><span>Rami</span><span>Sec</span><span>Molle</span></div>
          ${c.ranking.map((p) => `<div class="series-row" style="--pc:${p.color}">
            <span class="pn"><i class="dot-s"></i>${esc(p.name)}</span>
            <span class="${c.streak[p.id] >= 3 ? "hot" : ""}">${c.streak[p.id] >= 2 ? I.flame : ""}${c.streak[p.id]}</span>
            <span>${c.best[p.id]}</span>
            <span>${c.ramis[p.id]}</span>
            <span>${c.secs[p.id]}</span>
            <span>${c.mols[p.id]}</span>
          </div>`).join("")}
        </div>
      </div>
      <div class="sec">
        <div class="sec-h">Depuis le début</div>
        <div class="stats">
          <div class="stat"><b>${fmt(c.rounds.length)}</b><span>manches</span></div>
          <div class="stat"><b>${fmt(c.nights.length)}</b><span>soirées</span></div>
          <div class="stat"><b>${fmt(Math.round(c.rounds.reduce((s, r) => s + Object.values(r.scores).reduce((a, b) => a + b, 0), 0) / Math.max(1, c.rounds.length)))}</b><span>pts / manche</span></div>
        </div>
      </div>`;
  }
  return `<div class="plist">${cards}</div>${extra}`;
}

function historyView(c) {
  if (!c.rounds.length) return `<div class="empty-state">L'historique apparaîtra ici dès la première manche.</div>`;
  return c.nights.map((n, idx) => {
    const open = idx === 0 ? !S.toggled.has(n.key) : S.toggled.has(n.key);
    const date = nightDate(n.ts).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const winners = n.winners.map((pid) => esc(c.byId[pid]?.name)).join(" & ");
    const rounds = open
      ? `<ul class="rounds">${[...n.rounds].reverse().map((r) => `<li>
          <button class="round" data-action="edit-round" data-id="${r.id}">
            <span class="rn">#${r.n}</span><span class="rt">${timeOf(r.ts)}</span>${r.kind ? `<span class="badge-sec ${r.kind}">${({ rami: "RAMI", sec: "SEC", mol: "MOLLE" })[r.kind]}</span>` : ""}${chips(c, r.scores, r.winners)}
          </button></li>`).join("")}</ul>`
      : "";
    return `<section class="night ${open ? "open" : ""}">
      <button class="night-head" data-action="toggle-night" data-key="${n.key}">
        <div class="night-top">
          <div>
            <div class="night-date">${date}</div>
            <div class="night-sub">${pl(n.rounds.length, "manche", "manches")} · <span class="crown-s">${I.crown}</span>${winners}</div>
          </div>
          <span class="chev">${I.chev}</span>
        </div>
        ${chips(c, n.sums, n.winners)}
      </button>
      ${rounds}
    </section>`;
  }).join("") + `<p class="hint center">Touche une manche pour la corriger ou la supprimer.</p>`;
}

function settingsView(c) {
  const start = c.active.length ? Math.max(...c.active.map((p) => c.totals[p.id])) : 0;
  const rows = c.players.map((p) => `
    <div class="prow ${p.hidden ? "hidden" : ""}" style="--pc:${p.color}">
      <button class="swatch" data-action="color" data-pid="${p.id}" aria-label="Changer la couleur"></button>
      <input class="field" data-fid="name-${p.id}" data-rename="${p.id}" value="${esc(S.drafts[p.id] ?? p.name)}" maxlength="30" autocomplete="off">
      <span class="tot">${fmt(c.totals[p.id])}</span>
      ${p.hidden
        ? `<button class="link" data-action="unhide" data-pid="${p.id}">Remettre</button>`
        : `<button class="link" data-action="hide" data-pid="${p.id}">Retirer</button>`}
    </div>`).join("");

  const install = isStandalone() ? "" : `
    <div class="sec">
      <div class="sec-h">Installer sur l'iPhone</div>
      <div class="box hint">Dans Safari : bouton <b>Partager</b> → <b>Sur l'écran d'accueil</b>. Ouvre ensuite l'appli depuis l'icône et entre le code <b>${esc(S.code)}</b>.</div>
    </div>`;

  return `
    <div class="sec first">
      <div class="sec-h">Joueurs</div>
      <div class="box">${rows}
        <div class="addrow">
          <input class="input" data-fid="newp" placeholder="Nouveau joueur" value="${esc(S.newPlayer)}" maxlength="30" autocomplete="off">
          <button class="btn primary sm" data-action="add-player">Ajouter</button>
        </div>
        <p class="hint">Un nouveau joueur démarre avec le score du dernier (${fmt(start)} pts) pour ne pas arriver premier d'office. Touche une pastille pour changer la couleur.</p>
      </div>
    </div>

    <div class="sec">
      <div class="sec-h">Points de départ</div>
      <div class="box">
        ${c.players.filter((p) => !p.hidden).map((p) => `
          <div class="prow" style="--pc:${p.color}">
            <span class="dot-s"></span>
            <span class="pn">${esc(p.name)}</span>
            <input class="input pts" data-fid="st-${p.id}" data-edit-start="${p.id}" value="${esc(S.drafts["start-" + p.id] ?? String(p.start || 0))}" inputmode="numeric" autocomplete="off" aria-label="Points de départ de ${esc(p.name)}">
          </div>`).join("")}
        <p class="hint">Les points que chacun avait avant de commencer à utiliser l'appli. Ils s'ajoutent au total.</p>
      </div>
    </div>

    <div class="sec">
      <div class="sec-h">Code du compteur</div>
      <div class="box">
        <button class="code-big" data-action="copy-code">${esc(S.code)}</button>
        <p class="hint center">Ton ami entre ce code dans l'appli pour voir et ajouter les scores en direct.</p>
        <button class="btn primary full" data-action="share">${I.share}Envoyer le code</button>
      </div>
    </div>

    ${install}

    <div class="sec">
      <div class="sec-h">Barème</div>
      <div class="box bareme">${CARDS.map((k) => `<span><b>${k.label}</b> ${k.v}</span>`).join("")}</div>
    </div>

    <div class="sec">
      <button class="btn danger full" data-action="leave">Quitter ce compteur sur ce téléphone</button>
    </div>`;
}

function sheetView(c) {
  const sh = S.sheet;
  const rows = sh.order.map((pid) => {
    const p = c.byId[pid];
    const e = sh.entries[pid];
    const raw = entryValue(e);
    const v = finalValue(sh, pid);
    const isAuthor = sh.sp && sh.sp.pid === pid;
    const victim = sh.sp && !isAuthor;
    let detail = e.cards.length ? e.cards.map((k) => CARD[k].label).join(" · ") : "";
    if (isAuthor) detail = SP_LABEL[sh.sp.type] + " !";
    else if (victim && SP_POINTS[sh.sp.type]) detail = `${SP_LABEL[sh.sp.type]} : ${SP_POINTS[sh.sp.type]} d'office`;
    else if (victim && raw !== null) detail = `${detail ? detail + " → " : ""}${fmt(raw)} ×2`;
    else if (!detail && sh.sel === pid && v === null) detail = victim ? "Rami molle : ses points seront doublés" : "Touche les cartes restantes";
    return `<button class="erow ${sh.sel === pid ? "sel" : ""} ${isAuthor ? "is-sec" : ""}" data-action="sel" data-pid="${pid}" style="--pc:${p.color}">
      <span class="dot"></span>
      <span class="ename-wrap"><span class="ename">${esc(p.name)}</span><span class="ecards">${esc(detail)}</span></span>
      <span class="eval ${v === null ? "empty" : ""}">${v === null ? "<i></i>" : fmt(v)}</span>
    </button>`;
  }).join("");

  const keys = sh.mode === "cards"
    ? `<div class="keys cards">
        ${CARDS.map((k) => `<button class="key ${["A", "V", "D", "R", "J"].includes(k.k) ? "face" : ""}" data-action="card" data-k="${k.k}">${k.label}${["A", "V", "D", "R", "J"].includes(k.k) ? `<small>${k.v}</small>` : ""}</button>`).join("")}
        <button class="key alt" data-action="back" aria-label="Effacer la dernière carte">${I.back}</button>
      </div>`
    : `<div class="keys digits">
        ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => `<button class="key" data-action="digit" data-d="${d}">${d}</button>`).join("")}
        <button class="key alt" data-action="sign">±</button>
        <button class="key" data-action="digit" data-d="0">0</button>
        <button class="key alt" data-action="back" aria-label="Effacer">${I.back}</button>
      </div>`;

  const allFilled = sh.order.every((pid) => finalValue(sh, pid) !== null);
  const when = sh.roundId ? ` · ${new Date(sh.ts).toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} ${timeOf(sh.ts)}` : "";

  return `<div class="sheet ${sh.fresh ? "enter" : ""}" role="dialog" aria-label="Saisie de la manche">
    <div class="sheet-top">
      <button class="icon-btn" data-action="close-sheet" aria-label="Fermer">${I.close}</button>
      <div class="sheet-title">${sh.roundId ? "Modifier la manche" : "Manche"} ${sh.n}<small>${when}${sh.wasKind ? ` · ${SP_LABEL[sh.wasKind].toLowerCase()}, points déjà comptés` : ""}</small></div>
      ${sh.roundId ? `<button class="icon-btn danger" data-action="delete-round">Suppr.</button>` : ""}
    </div>
    <div class="entries">${rows}</div>
    <div class="pad">
      <div class="seg">
        <button class="${sh.mode === "cards" ? "on" : ""}" data-action="mode" data-mode="cards">Cartes</button>
        <button class="${sh.mode === "digits" ? "on" : ""}" data-action="mode" data-mode="digits">Chiffres</button>
      </div>
      ${keys}
      ${sh.roundId ? "" : `<div class="pad-row">${["rami", "mol", "sec"].map((t) =>
        `<button class="btn ghost ${sh.sp && sh.sp.type === t && sh.sp.pid === sh.sel ? "sec-on" : ""}" data-action="special" data-type="${t}">${SP_LABEL[t]}</button>`).join("")}</div>`}
      <div class="pad-row">
        <button class="btn ghost" data-action="${sh.roundId ? "clear" : "finish"}">${sh.roundId ? "Effacer" : "A fini · 0"}</button>
        ${allFilled
          ? `<button class="btn primary" data-action="save">Enregistrer</button>`
          : `<button class="btn primary" data-action="next">Suivant</button>`}
      </div>
    </div>
  </div>`;
}

function startView() {
  const names = S.start.names.map((n, i) => `
    <div class="namerow">
      <input class="input" data-fid="sn-${i}" data-start-name="${i}" placeholder="Joueur ${i + 1}" value="${esc(n)}" maxlength="30" autocomplete="off">
      <input class="input pts" data-fid="sp-${i}" data-start-pts="${i}" placeholder="0" value="${esc(S.start.starts[i] ?? "")}" inputmode="numeric" autocomplete="off" aria-label="Points de départ">
      ${S.start.names.length > 2 ? `<button class="icon-btn light" data-action="start-remove" data-i="${i}" aria-label="Retirer">${I.close}</button>` : ""}
    </div>`).join("");

  const install = isStandalone() ? "" : `
    <div class="box hint install">
      <b>Sur iPhone, installe l'appli d'abord.</b> Safari → <b>Partager</b> → <b>Sur l'écran d'accueil</b>, puis ouvre-la depuis l'icône.
      L'appli installée ne partage pas sa mémoire avec Safari : si tu crées le compteur ici, il faudra retaper le code dans l'appli.
    </div>`;

  return `<div class="start">
    <div class="hero">${I.logo}<h1>Rami</h1><p>Le compteur de points partagé, en direct.</p></div>
    ${S.error ? `<div class="err">${esc(S.error)}</div>` : ""}
    ${install}
    <section class="box">
      <h2>Rejoindre un compteur</h2>
      <p class="hint">Entre le code reçu de ton ami.</p>
      <div class="addrow">
        <input class="input code-input" data-fid="join" placeholder="ABC123" value="${esc(S.start.join)}" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false">
        <button class="btn primary sm" data-action="join">Rejoindre</button>
      </div>
    </section>
    <div class="or">ou</div>
    <section class="box">
      <h2>Nouveau compteur</h2>
      <p class="hint">Si vous aviez déjà des points avant l'appli, mets-les à droite de chaque prénom.</p>
      <div class="namehead"><span>Prénom</span><span>Points de départ</span></div>
      ${names}
      <button class="link add" data-action="start-add">+ Ajouter un joueur</button>
      <button class="btn primary full" data-action="create">Créer le compteur</button>
    </section>
  </div>`;
}

render();
