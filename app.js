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
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// Hors ligne
// • Le dernier état du compteur est gardé sur le téléphone : l'appli s'ouvre même sans réseau.
// • Chaque modification passe par une « boîte d'envoi » enregistrée sur le téléphone. Si l'appli
//   est fermée avant le retour du réseau, les modifications sont renvoyées à la prochaine ouverture.
const CACHE_KEY = (code) => `rami.cache.${code}`;
const OUTBOX_KEY = "rami.outbox";
let OUTBOX = lsGet(OUTBOX_KEY) || [];
const saveOutbox = () => lsSet(OUTBOX_KEY, OUTBOX.length ? OUTBOX : null);

// Applique des écritures { "chemin/relatif": valeur } sur une copie locale du groupe
function applyOps(g, ops) {
  for (const [path, val] of Object.entries(ops)) {
    const parts = path.split("/");
    let o = g;
    for (const k of parts.slice(0, -1)) o = o[k] && typeof o[k] === "object" ? o[k] : (o[k] = {});
    const last = parts[parts.length - 1];
    if (val === null) delete o[last];
    else o[last] = JSON.parse(JSON.stringify(val));
  }
  return g;
}

// ---------------------------------------------------------------------------
// État
// ---------------------------------------------------------------------------
const S = {
  uid: null,
  code: storage.get(),
  group: null,
  loading: true,
  recap: null,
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
// Ouverture instantanée depuis la copie locale
if (S.code) {
  const cached = lsGet(CACHE_KEY(S.code));
  if (cached) {
    S.group = cached;
    OUTBOX.filter((x) => x.code === S.code).forEach((x) => applyOps(S.group, x.ops));
    S.loading = false;
  }
}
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
const HAPTIC_ACTIONS = new Set(["end-night", "card", "digit", "sign", "back", "clear", "finish", "special", "save", "next", "new-round", "mode", "sel"]);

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
  const lose = {}, deficit = {};
  players.forEach((p) => {
    totals[p.id] = p.start || 0; roundWins[p.id] = 0; nightWins[p.id] = 0;
    streak[p.id] = 0; best[p.id] = 0; secs[p.id] = 0; mols[p.id] = 0; ramis[p.id] = 0;
    lose[p.id] = 0; deficit[p.id] = 0;
  });
  const startTotals = { ...totals };
  // Meneur unique (plus petit total) parmi des joueurs donnés
  const leaderOf = (pids) => {
    if (!pids.length) return null;
    const m = Math.min(...pids.map((pid) => totals[pid]));
    const l = pids.filter((pid) => totals[pid] === m);
    return l.length === 1 ? l[0] : null;
  };
  let lastLeader = null;

  rounds.forEach((r, i) => {
    r.n = i + 1;
    const vals = Object.entries(r.scores).filter(([pid]) => byId[pid]);
    const pids = vals.map(([pid]) => pid);
    const min = Math.min(...vals.map(([, v]) => v));
    r.winners = vals.filter(([, v]) => v === min).map(([pid]) => pid);

    // Retard maximal de chacun sur le meneur, avant la manche
    const lb = leaderOf(pids);
    if (lb) {
      lastLeader = lb;
      pids.forEach((pid) => { deficit[pid] = pid === lb ? 0 : Math.max(deficit[pid], totals[pid] - totals[lb]); });
    }
    const before = { ...totals };
    vals.forEach(([pid, v]) => { totals[pid] += v; });
    r.totals = { ...totals };

    // Remontada : passe en tête après avoir eu au moins 100 points de retard
    const la = leaderOf(pids);
    r.remontada = null;
    if (la && lastLeader && la !== lastLeader && deficit[la] >= 100) {
      r.remontada = { pid: la, over: lastLeader, n: deficit[la] };
    }
    if (la) {
      lastLeader = la;
      pids.forEach((pid) => { deficit[pid] = pid === la ? 0 : Math.max(deficit[pid], totals[pid] - totals[la]); });
    }
    // Paliers de 500 points franchis (le plus petit total gagne : c'est une honte)
    r.miles = pids
      .filter((pid) => Math.floor(totals[pid] / 500) > Math.floor(before[pid] / 500))
      .map((pid) => ({ pid, n: Math.floor(totals[pid] / 500) * 500 }));
    // Malédiction : 5 défaites d'affilée (puis 10, 15…)
    r.cursed = [];
    pids.forEach((pid) => {
      lose[pid] = r.winners.includes(pid) ? 0 : lose[pid] + 1;
      if (lose[pid] >= 5 && lose[pid] % 5 === 0) r.cursed.push({ pid, n: lose[pid] });
    });
    r.winners.forEach((pid) => roundWins[pid]++);
    // Rami sec : les autres prennent 200. Rami molle : leurs points sont doublés.
    // (Anciennes manches : « sec » sans « np » correspond à un rami molle.)
    // Rami : les autres (qui n'ont rien posé) prennent 100.
    // Rami sec reconnaissable aussi aux 200 points d'office de tous les autres
    const all200 = r.sec && vals.every(([pid, v]) => pid === r.sec || v === 200);
    r.kind = r.rami ? "rami" : r.mol ? "mol" : r.sec ? (r.np || all200 ? "sec" : "mol") : null;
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
  return { players, byId, active, rounds, totals, startTotals, roundWins, nightWins, nights, ranking, streak, best, secs, mols, ramis, lose };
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
  win: [
    "{w} gagne la manche. {l}, tu comptes tes points ou tu les collectionnes ?",
    "Manche pour {w}. {l} prend {n}, c'est cadeau.",
    "{w} termine. {l} reste avec {n} points dans les mains et l'air surpris.",
    "Encore une pour {w}. {l}, la défausse c'est pas une décoration.",
    "{w} pose, jette, gagne. {l} regarde. {n} points.",
    "{l} prend {n}. {w} prend la confiance.",
    "Manche pliée par {w}. {l}, c'était presque bien. Presque.",
    "{w} sort. {l} cherche encore sa tierce franche.",
    "{n} points pour {l}. {w} remercie pour la générosité.",
    "{w} gagne, {l} paie. L'ordre naturel des choses.",
  ],
  big: [
    "{n} points pour {l}. Tu gardais toute la pioche en main ?",
    "Aïe. {l} prend {n} points d'un coup. {w} n'a même pas eu besoin de forcer.",
    "{l} encaisse {n}. On aurait dû poser un peu, non ?",
    "{n} points ! {l} jouait au rami ou au Monopoly ?",
    "Gros carton : {l} prend {n}. {w} applaudit.",
    "{l} finit avec {n} points en main. Les jokers, c'est pas pour décorer.",
    "{n} points pour {l}. Ça, c'est une manche qui se raconte.",
    "{w} sort et {l} prend {n}. Fallait poser, fallait poser, fallait poser.",
    "{l} : {n} points. Même en le faisant exprès c'était dur.",
    "Facture salée pour {l} : {n} points. {w} offre le dessert ?",
  ],
  close: [
    "{w} gagne de justesse. {l} prend seulement {n}, mais ça compte quand même.",
    "Serré ! {l} n'avait plus que {n} points. Plus que.",
    "{l} était à une carte de gagner. {w} s'en fiche, {w} a gagné.",
    "{n} petits points pour {l}. Si près, et pourtant si loin.",
    "{w} sort juste avant {l}. Le rami, c'est une question de timing.",
    "Photo finish : {w} devant, {l} avec {n} points. Ça rage.",
    "{l} avait presque tout posé. Presque, c'est le mot préféré de {w}.",
    "{n} points pour {l}. Une manche perdue d'un cheveu, ça fait le plus mal.",
    "{w} coiffe {l} au poteau. {n} points, frustration maximale.",
    "{l} à {n} points de rien. {w} : merci, au revoir.",
  ],
  rami: [
    "Rami de {w}. {l} n'a rien posé : 100 points, merci pour la participation.",
    "{w} fait rami pendant que {l} admire ses cartes. 100 points.",
    "{l} n'a rien posé. {w} ramasse, {l} prend 100.",
    "100 points pour {l}. Poser, c'est pas interdit, tu sais.",
    "{l} gardait tout pour la fin. La fin est arrivée : 100 points.",
    "{w} pose en plusieurs fois, {l} pas une seule. 100 points, bien mérités.",
    "Rami ! {l} n'a rien sorti de la manche. Les cartes, ça se pose.",
    "{l} prend 100 d'office. La timidité, ça coûte cher au rami.",
    "{w} finit, {l} n'a même pas commencé. 100 points.",
    "100 points pour {l}. Il fallait poser avant de rêver.",
  ],
  sec: [
    "{w} pose tout d'un coup. 200 points dans la vue pour {l}.",
    "Rami sec de {w}. {l} prend 200 points et une leçon gratuite.",
    "{w} sort sec. {l} encaisse 200 points. Ça fait mal.",
    "200 points pour {l}. Rien vu venir, hein ?",
    "Rami sec ! {w} étale tout, {l} étale sa tristesse. 200 points.",
    "{w} pose 14 cartes d'un coup. {l} n'a rien vu, {l} prend 200.",
    "Sec, net, sans bavure : {w} sort, {l} prend 200.",
    "{l} attendait le bon moment. {w} ne l'a pas attendu. 200 points.",
    "200 points d'office pour {l}. {w} ne s'excusera pas.",
    "{w} sort sec. {l}, c'est le moment de faire semblant d'être fair-play.",
  ],
  mol: [
    "Rami molle de {w} ! Les points de {l} sont doublés. Ça pique.",
    "{w} sort en rami molle. {l} paie le double, tarif spécial.",
    "Rami molle et sans pitié : {w} double l'addition de {l}.",
    "{w} fait un rami molle. {l} prend le double, merci au revoir.",
    "{l} avait commencé à poser. Dommage, {w} a tout sorti d'un coup. Double peine.",
    "Rami molle : {l} pensait avancer, {w} double la note.",
    "{w} sort tout d'un coup. Les cartes de {l} comptent double, c'est la vie.",
    "{l} posait tranquillement. {w}, lui, posait tout. Points doublés.",
    "Double ration de points pour {l}. Rami molle de {w}, servi chaud.",
    "{w} ne laisse rien. {l} paie le double de ce qui lui reste.",
  ],
  rem: [
    "Remontada ! {w} avait {n} points de retard et passe devant {l}. Ça sent le roussi.",
    "{w} revient de {n} points derrière et double {l}. On appelle ça une remontada.",
    "{l} avait {n} points d'avance. Avait. {w} est devant.",
    "Remontada de {w} ! {n} points rattrapés. {l}, il fallait finir le travail.",
  ],
  cur: [
    "{l} : {n} défaites d'affilée. Ce n'est plus de la malchance, c'est une malédiction.",
    "{n} manches perdues de suite pour {l}. Quelqu'un a cassé un miroir ?",
    "Malédiction confirmée : {l} perd sa {n}e manche d'affilée. Change de chaise, peut-être.",
    "{l} enchaîne {n} défaites. Les cartes t'en veulent personnellement.",
  ],
  pal: [
    "{l} franchit la barre des {n} points. Pas de quoi s'en vanter.",
    "{n} points pour {l}. Un palier, mais dans le mauvais sens.",
    "Bienvenue dans le club des {n}, {l}. Le moins sélect du jeu.",
    "{l} passe les {n} points. On encadre le score ?",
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

// Tous les événements d'une manche, du plus important au moins important
function eventsFor(c, r) {
  const names = (ids) => ids.map((id) => c.byId[id]?.name || "?").join(" et ");
  const players = Object.keys(r.scores).filter((pid) => c.byId[pid]);
  const out = [];
  const add = (title, list, seed, o) => out.push({ title, text: fill(pick(list, r.id + seed), o) });
  let streakSaid = false;
  if (r.kind && c.byId[r.special]) {
    const others = players.filter((pid) => pid !== r.special);
    let text = fill(pick(TAUNTS[r.kind], r.id), { w: names([r.special]), l: names(others) });
    const n = r.streak[r.special];
    if (n >= 3) { text += ` Et ça fait ${n} d'affilée.`; streakSaid = true; }
    out.push({ title: SP_LABEL[r.kind], text });
  }
  if (r.remontada) {
    const m = r.remontada;
    add("Remontada", TAUNTS.rem, "r", { w: names([m.pid]), l: names([m.over]), n: fmt(m.n) });
  }
  let base = null;
  if (!r.kind && r.winners.length === 1) {
    const w = r.winners[0];
    const losers = players.filter((pid) => pid !== w);
    const pts = losers.map((pid) => Number(r.scores[pid]) || 0);
    if (pts.length) {
      const max = Math.max(...pts), min = Math.min(...pts);
      const big = max >= 80, close = !big && min <= 10;
      const who = big ? losers[pts.indexOf(max)] : close ? losers[pts.indexOf(min)] : null;
      const list = big ? TAUNTS.big : close ? TAUNTS.close : TAUNTS.win;
      const title = big ? "Grosse manche" : close ? "De justesse" : "Fin de manche";
      base = { title, text: fill(pick(list, r.id + "m"), { w: names([w]), l: names(who ? [who] : losers), n: fmt(who ? (big ? max : min) : pts.reduce((a, b) => a + b, 0)) }) });
    }
  }
  r.cursed.forEach((x) => add("Malédiction", TAUNTS.cur, x.pid, { l: names([x.pid]), n: x.n }));
  if (!streakSaid && r.winners.length === 1) {
    const w = r.winners[0];
    const n = r.streak[w];
    if (n >= 3) {
      const list = n === 3 ? TAUNTS.s3 : n === 4 ? TAUNTS.s4 : TAUNTS.s5;
      const losers = players.filter((pid) => pid !== w);
      add(`${n} d'affilée`, list, "s", { w: names([w]), l: names(losers), n });
    }
  }
  if (r.broken.length) {
    const b = [...r.broken].sort((x, y) => y.n - x.n)[0];
    add("Fin de série", TAUNTS.broken, "b", { w: names([b.pid]), b: names(r.winners), n: b.n });
  }
  r.miles.forEach((x) => add("Palier", TAUNTS.pal, x.pid, { l: names([x.pid]), n: fmt(x.n) }));
  if (base) out.push(base);
  return out;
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
  const evs = eventsFor(c, last);
  if (evs.length) S.taunt = { title: evs[0].title, texts: evs.map((e) => e.text), fresh: true };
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
  const hasCache = returning && S.group && S.code === code;
  if (!hasCache) S.loading = true;
  S.error = "";
  render();

  if (!created) {
    // S'ajoute (ou se ré-ajoute) comme membre du groupe
    const write = set(ref(db, `groups/${code}/members/${S.uid}`), true);
    if (returning) {
      write.catch(() => {});
      if (!hasCache) await Promise.race([write, sleep(4000)]);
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
  OUTBOX.filter((x) => x.code === code).forEach(send);
  unsub = onValue(
    ref(db, `groups/${code}`),
    (snap) => {
      if (!snap.exists()) return leave("Ce compteur n'existe plus.");
      S.group = snap.val();
      lsSet(CACHE_KEY(code), S.group);
      S.loading = false;
      checkEvents(compute(S.group));
      render();
    },
    (err) => { console.error(err); leave("Accès refusé à ce compteur. Entre à nouveau le code."); },
  );
}

function leave(msg = "") {
  if (S.code) {
    lsSet(CACHE_KEY(S.code), null);
    OUTBOX = OUTBOX.filter((x) => x.code !== S.code);
    saveOutbox();
  }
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

// Toutes les modifications du compteur passent par ici
const inflight = new Set();
function write(ops) {
  const item = { id: newId(), code: S.code, ops };
  OUTBOX.push(item);
  saveOutbox();
  send(item);
}
function send(item) {
  if (!S.uid || inflight.has(item.id)) return; // pas encore connecté : envoyé à l'ouverture du groupe
  inflight.add(item.id);
  const done = () => {
    inflight.delete(item.id);
    OUTBOX = OUTBOX.filter((x) => x.id !== item.id);
    saveOutbox();
    render();
  };
  update(ref(db, `groups/${item.code}`), item.ops).then(done, (e) => { done(); writeErr(e); });
}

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
  if (sh.roundId) write({ [`rounds/${sh.roundId}/scores`]: scores });
  else {
    // Heure du téléphone : la manche garde sa vraie heure même si elle part plus tard (hors ligne)
    const round = { ts: Date.now(), scores, by: S.uid || "hors-ligne" };
    if (sh.sp) round[sh.sp.type] = sh.sp.pid;
    // « np » marque un vrai rami sec (sans lui, les anciennes manches « sec » étaient des molles)
    if (sh.sp?.type === "sec") round.np = Object.fromEntries(sh.order.filter((pid) => pid !== sh.sp.pid).map((pid) => [pid, true]));
    write({ [`rounds/${newId()}`]: round });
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
  "end-night"(b) { S.recap = { key: b.dataset.key, fresh: true }; render(); confetti(); },
  "close-recap"() { S.recap = null; render(); },
  "toggle-rules"() { S.rulesOpen = !S.rulesOpen; render(); },
  save() { saveRound(); },
  "delete-round"() {
    const sh = S.sheet;
    if (!confirm(`Supprimer la manche ${sh.n} ? Les totaux seront recalculés.`)) return;
    write({ [`rounds/${sh.roundId}`]: null });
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
    write({ [`players/${pid}/color`]: next });
  },
  hide(b) {
    const p = S.group.players[b.dataset.pid];
    if (!confirm(`Retirer ${p.name} du tableau ?\nSon historique est conservé et tu pourras le remettre.`)) return;
    write({ [`players/${b.dataset.pid}/hidden`]: true });
  },
  unhide(b) { write({ [`players/${b.dataset.pid}/hidden`]: null }); },
  "add-player"() {
    const name = S.newPlayer.trim().slice(0, 30);
    if (!name) return toast("Entre un prénom");
    const c = compute(S.group);
    const start = c.active.length ? Math.max(...c.active.map((p) => c.totals[p.id])) : 0;
    const order = Math.max(-1, ...c.players.map((p) => p.order ?? 0)) + 1;
    const color = COLORS[c.players.length % COLORS.length];
    write({ [`players/${newId()}`]: { name, color, order, start } });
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
      write({ [`players/${pid}/start`]: v });
      toast("Points de départ modifiés");
    } else render();
    return;
  }
  if (!t.dataset.rename) return;
  const pid = t.dataset.rename;
  const name = t.value.trim().slice(0, 30);
  delete S.drafts[pid];
  if (name && name !== S.group.players[pid]?.name) write({ [`players/${pid}/name`]: name });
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
  stats: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8M15 7h6v6"/></svg>`,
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
  if (S.recap) S.recap.fresh = false;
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
  const body = S.view === "history" ? historyView(c) : S.view === "settings" ? settingsView(c) : S.view === "stats" ? statsView(c) : boardView(c);
  const fab = S.view !== "settings"
    ? `<button class="fab" data-action="new-round">${I.plus}Nouvelle manche</button>` : "";
  const taunt = S.taunt && !S.sheet ? `<div class="taunt ${S.taunt.fresh !== false ? "enter" : ""}" data-action="close-taunt">
      <div class="taunt-card">
        <div class="taunt-title">${esc(S.taunt.title)}</div>
        ${S.taunt.texts.map((t, i) => `<div class="taunt-text ${i ? "more" : ""}">${esc(t)}</div>`).join("")}
        <button class="btn primary full" data-action="close-taunt">Bien reçu</button>
      </div>
    </div>` : "";
  return `${header()}<main class="main">${body}</main>${fab}${tabbar()}${S.sheet ? sheetView(c) : ""}${taunt}${S.recap ? recapView(c) : ""}`;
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
    ${syncBadge()}
    <button class="code-chip" data-action="share" aria-label="Partager le compteur">${esc(S.code)}${I.share}</button>
  </header>`;
}

function syncBadge() {
  const n = OUTBOX.filter((x) => x.code === S.code).length;
  if (!S.online) return `<span class="offline">Hors ligne${n ? ` · ${n} à envoyer` : ""}</span>`;
  if (n) return `<span class="offline pending">Envoi…</span>`;
  return "";
}

function tabbar() {
  const t = (v, icon, label) =>
    `<button class="tab ${S.view === v ? "on" : ""}" data-action="tab" data-view="${v}">${icon}<span>${label}</span></button>`;
  return `<nav class="tabbar">${t("board", I.board, "Tableau")}${t("stats", I.stats, "Stats")}${t("history", I.history, "Historique")}${t("settings", I.settings, "Joueurs")}</nav>`;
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
        <div class="box">${chips(c, night.sums, night.winners)}
          <button class="btn ghost full end-night" data-action="end-night" data-key="${night.key}">Fin de soirée</button>
        </div>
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
      <div class="sec-h">Règles du jeu</div>
      <div class="box rules ${S.rulesOpen ? "open" : ""}">
        <button class="rules-head" data-action="toggle-rules"><span>${S.rulesOpen ? "Masquer les règles" : "Voir les règles"}</span><span class="chev">${I.chev}</span></button>
        ${S.rulesOpen ? rulesHTML() : ""}
      </div>
    </div>

    <div class="sec">
      <button class="btn danger full" data-action="leave">Quitter ce compteur sur ce téléphone</button>
    </div>`;
}

function rulesHTML() {
  return `<div class="rules-body">
    <h3>Mise en place</h3>
    <ul>
      <li>2 jeux de 52 cartes + les jokers.</li>
      <li>14 cartes chacun. Le donneur en reçoit 15 et commence en jetant une carte.</li>
    </ul>
    <h3>À chaque tour</h3>
    <ul>
      <li>Prends la carte jetée par l'autre <b>ou</b> pioche, dès le premier tour.</li>
      <li>Termine en jetant une carte.</li>
    </ul>
    <h3>Combinaisons</h3>
    <ul>
      <li><b>Suite</b> : au moins 3 cartes qui se suivent, de la même couleur (♥ ♦ ♣ ♠).</li>
      <li><b>Brelan / carré</b> : 3 ou 4 cartes de même valeur.</li>
      <li>L'<b>As</b> se place avant le 2 (A-2-3) ou après le Roi (D-R-A).</li>
    </ul>
    <h3>Première pose</h3>
    <ul>
      <li>Au moins <b>51 points</b> <b>et</b> une <b>tierce franche</b> (suite de 3 sans joker).</li>
    </ul>
    <h3>Joker</h3>
    <ul>
      <li>Remplace n'importe quelle carte.</li>
      <li>On peut le récupérer en posant la vraie carte qu'il remplace.</li>
    </ul>
    <h3>Finir</h3>
    <ul>
      <li>Il faut <b>jeter une dernière carte</b> pour finir : on ne finit pas en posant tout.</li>
      <li>Les autres comptent les cartes qui leur restent en main.</li>
    </ul>
    <h3>Fins spéciales</h3>
    <ul>
      <li><b>Rami sec</b> : tout posé d'un coup, et l'autre n'a rien posé. Il prend 200.</li>
      <li><b>Rami</b> : posé en plusieurs fois, et l'autre n'a rien posé. Il prend 100.</li>
      <li><b>Rami molle</b> : tout posé d'un coup comme un rami sec, mais l'autre a déjà posé une partie de ses cartes. Les points qui lui restent en main sont doublés.</li>
    </ul>
    <h3>Décompte</h3>
    <div class="bareme">${CARDS.map((k) => `<span><b>${k.label}</b> ${k.v}</span>`).join("")}</div>
    <p class="hint">Le plus petit total mène. Le compteur ne s'arrête jamais.</p>
  </div>`;
}

// ---------------------------------------------------------------------------
// Fin de soirée : récap + confettis
// ---------------------------------------------------------------------------
function confetti() {
  const box = document.createElement("div");
  box.className = "confetti";
  const colors = ["#C8412F", "#D9A441", "#1E5A45", "#2F5DA8", "#FFFDF8", "#7A4FA0"];
  let html = "";
  for (let i = 0; i < 110; i++) {
    const w = 6 + Math.random() * 6;
    html += `<i style="left:${Math.random() * 100}%;width:${w}px;height:${w * (1.4 + Math.random())}px;background:${colors[i % colors.length]};animation-delay:${Math.random() * 0.8}s;animation-duration:${2.4 + Math.random() * 1.8}s;--x:${(Math.random() - 0.5) * 160}px;--r:${(Math.random() - 0.5) * 1440}deg"></i>`;
  }
  box.innerHTML = html;
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 5000);
}

function recapView(c) {
  const n = c.nights.find((x) => x.key === S.recap.key);
  if (!n) return "";
  const name = (pid) => esc(c.byId[pid]?.name || "?");
  const date = nightDate(n.ts).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  const wins = {};
  let big = null, sp = 0;
  n.rounds.forEach((r) => {
    r.winners.forEach((pid) => (wins[pid] = (wins[pid] || 0) + 1));
    Object.entries(r.scores).forEach(([pid, v]) => { if (c.byId[pid] && (!big || v > big.v)) big = { pid, v, n: r.n }; });
    if (r.kind) sp++;
  });
  const ranked = Object.keys(n.sums).sort((a, b) => n.sums[a] - n.sums[b]);
  const rows = ranked.map((pid) => `<div class="recap-row ${n.winners.includes(pid) ? "win" : ""}" style="--pc:${c.byId[pid]?.color}">
      <span class="dot-s"></span><span class="pn">${name(pid)}</span>
      <span class="rw">${pl(wins[pid] || 0, "manche", "manches")}</span>
      <b>${fmt(n.sums[pid])}</b>
    </div>`).join("");
  return `<div class="taunt recap ${S.recap.fresh ? "enter" : ""}">
    <div class="taunt-card">
      <div class="recap-date">${date}</div>
      <div class="recap-crown">${I.crown}</div>
      <div class="recap-win">${n.winners.map(name).join(" & ")}</div>
      <div class="recap-sub">${n.winners.length > 1 ? "gagnent" : "gagne"} la soirée</div>
      <div class="recap-list">${rows}</div>
      <div class="recap-facts">
        <span>${pl(n.rounds.length, "manche", "manches")}</span>
        ${big ? `<span>Plus grosse prise : ${name(big.pid)}, ${fmt(big.v)} (manche ${big.n})</span>` : ""}
        ${sp ? `<span>${pl(sp, "fin spéciale", "fins spéciales")}</span>` : ""}
      </div>
      <button class="btn primary full" data-action="close-recap">Bonne nuit</button>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Stats : courbes et manches par mois
// ---------------------------------------------------------------------------
function lineChart(series, { zero = false, labels = ["", ""], bands = null } = {}) {
  const W = 340, H = 170, L = 38, R = 8, T = 10, B = 22;
  const len = Math.max(...series.map((s) => s.pts.length));
  if (len < 2) return `<p class="hint center">Il faut au moins une manche.</p>`;
  let lo = Math.min(...series.flatMap((s) => s.pts)), hi = Math.max(...series.flatMap((s) => s.pts));
  if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (hi === lo) { hi += 10; lo -= 10; }
  const pad = (hi - lo) * 0.08; hi += pad; lo -= zero && lo === 0 ? 0 : pad;
  const x = (i) => L + (i / (len - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const step = niceStep((hi - lo) / 4);
  let grid = "";
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    grid += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="${v === 0 && zero ? "g0" : "g"}"/><text x="${L - 6}" y="${y(v) + 3.5}" class="yl">${fmt(Math.round(v))}</text>`;
  }
  const path = (pts) => pts.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  let areas = "";
  if (bands) {
    // Zone colorée au-dessus / au-dessous de zéro selon qui mène
    const pts = series[0].pts;
    const area = `${path(pts)}L${x(pts.length - 1)},${y(0)}L${x(0)},${y(0)}Z`;
    areas = `<defs><clipPath id="cu"><rect x="0" y="0" width="${W}" height="${y(0)}"/></clipPath><clipPath id="cd"><rect x="0" y="${y(0)}" width="${W}" height="${H}"/></clipPath></defs>
      <path d="${area}" fill="${bands.up}" opacity=".22" clip-path="url(#cu)"/>
      <path d="${area}" fill="${bands.down}" opacity=".22" clip-path="url(#cd)"/>
      <text x="${L + 6}" y="${T + 12}" class="bl" fill="${bands.up}">${esc(bands.upLabel)}</text>
      <text x="${L + 6}" y="${H - B - 6}" class="bl" fill="${bands.down}">${esc(bands.downLabel)}</text>`;
  }
  const lines = series.map((s) => `<path d="${path(s.pts)}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(s.pts.length - 1)}" cy="${y(s.pts[s.pts.length - 1])}" r="3.6" fill="${s.color}"/>`).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">${grid}${areas}${lines}
    <text x="${L}" y="${H - 6}" class="xl">${esc(labels[0])}</text><text x="${W - R}" y="${H - 6}" class="xl end">${esc(labels[1])}</text></svg>`;
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

function statsView(c) {
  if (!c.rounds.length) return `<div class="empty-state">Les stats apparaîtront dès la première manche.</div>`;
  const ps = c.active;
  // Totaux après chaque manche (le point 0 = points de départ)
  const series = ps.map((p) => {
    const pts = [c.startTotals[p.id]];
    c.rounds.forEach((r) => pts.push(r.totals[p.id] ?? pts[pts.length - 1]));
    return { color: p.color, pts, id: p.id };
  });
  const labels = ["Départ", `Manche ${c.rounds.length}`];
  const legend = `<div class="legend">${ps.map((p) => `<span style="--pc:${p.color}"><i class="dot-s"></i>${esc(p.name)}</span>`).join("")}</div>`;

  let gapBlock;
  if (ps.length === 2) {
    const [a, b] = series;
    const diff = a.pts.map((v, i) => v - b.pts[i]); // > 0 : b mène
    const [pa, pb] = ps;
    const cur = diff[diff.length - 1];
    const head = cur === 0 ? "À égalité" : `${esc((cur > 0 ? pb : pa).name)} mène de ${fmt(Math.abs(cur))}`;
    const maxB = Math.max(0, ...diff), maxA = Math.max(0, ...diff.map((v) => -v));
    gapBlock = `<div class="chart-head"><b>${head}</b></div>
      ${lineChart([{ color: "#1D2621", pts: diff }], { zero: true, labels, bands: { up: pb.color, down: pa.color, upLabel: `${pb.name} devant`, downLabel: `${pa.name} devant` } })}
      <p class="hint">Plus grosse avance : ${esc(pb.name)} ${fmt(maxB)} · ${esc(pa.name)} ${fmt(maxA)}</p>`;
  } else {
    const gaps = series.map((s) => ({ color: s.color, pts: s.pts.map((v, i) => v - Math.min(...series.map((o) => o.pts[i]))) }));
    gapBlock = `${lineChart(gaps, { labels })}${legend}<p class="hint">Retard de chacun sur le premier. À 0, on est en tête.</p>`;
  }

  // Manches par mois (12 derniers mois)
  const now = new Date();
  const months = [];
  for (let k = 11; k >= 0; k--) {
    const d = new Date(now.getFullYear(), now.getMonth() - k, 1);
    months.push({ y: d.getFullYear(), m: d.getMonth(), n: 0, label: d.toLocaleDateString("fr-FR", { month: "narrow" }) });
  }
  c.rounds.forEach((r) => {
    const d = nightDate(r.ts);
    const mo = months.find((x) => x.y === d.getFullYear() && x.m === d.getMonth());
    if (mo) mo.n++;
  });
  const first = months.findIndex((x) => x.n);
  const shown = months.slice(Math.max(0, Math.min(first, 6)));
  const maxN = Math.max(1, ...shown.map((x) => x.n));
  const bars = `<div class="bars">${shown.map((x) => `<div class="bar"><span class="bv">${x.n || ""}</span><i style="height:${(x.n / maxN) * 100}%"></i><span class="bm">${x.label}</span></div>`).join("")}</div>`;
  const thisMonth = months[months.length - 1].n;

  return `
    <div class="sec first">
      <div class="sec-h">Écart</div>
      <div class="box">${gapBlock}</div>
    </div>
    <div class="sec">
      <div class="sec-h">Total cumulé</div>
      <div class="box">${lineChart(series, { labels })}${legend}</div>
    </div>
    <div class="sec">
      <div class="sec-h">Manches jouées</div>
      <div class="stats">
        <div class="stat"><b>${fmt(c.rounds.length)}</b><span>au total</span></div>
        <div class="stat"><b>${fmt(thisMonth)}</b><span>ce mois-ci</span></div>
        <div class="stat"><b>${(c.rounds.length / Math.max(1, c.nights.length)).toFixed(1).replace(".", ",")}</b><span>par soirée</span></div>
      </div>
      <div class="box" style="margin-top:8px">${bars}</div>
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
      ${sh.roundId ? "" : `<div class="pad-row">${["sec", "rami", "mol"].map((t) =>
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
