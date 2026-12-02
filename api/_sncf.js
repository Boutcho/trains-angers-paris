// ============================================================
//  BRIQUE PARTAGÉE : parler à la SNCF correctement
// ------------------------------------------------------------
//  Utilisée à la fois par le tableau de bord (/api/departures)
//  et par le vérificateur d'alertes (/api/check-delays).
//
//  Nouveauté clé : au lieu de lister les "départs" bruts d'une
//  gare (qui partent dans toutes les directions), on demande les
//  TRAJETS ("journeys") d'Angers à Paris (ou l'inverse). La SNCF
//  ne renvoie alors QUE les trains qui relient vraiment les deux
//  villes. Fini les trains parasites vers Bordeaux ou Rennes.
// ============================================================

// Les gares étaient autrefois codées en dur par leur identifiant. Mais la SNCF
// change parfois les identifiants de son référentiel (migration NeTEx/SIRI du
// 24/11/2026 : les anciens codes ont cessé d'être reconnus -> erreurs 404).
// Pour ne plus dépendre d'un code figé, on RÉSOUT l'identifiant de chaque gare
// par son nom, via l'endpoint "places" de la SNCF, et on met le résultat en
// cache. Les anciens codes restent en dernier recours si la recherche échoue.
// Source TEMPS RÉEL (retards) : flux SIRI open data. Depuis la migration
// NeTEx/SIRI, api.sncf.com ne fournit plus que l'horaire théorique ; on va
// donc chercher le retard dans ce flux et on l'applique par-dessus.
const { chargerSiri } = require("./_siri");

const GARE_REQUETE = {
  angers: "Angers Saint-Laud",
  paris:  "Paris Montparnasse",
};
const GARE_FALLBACK = {
  angers: "stop_area:SNCF:87484006",  // ancien code Angers-Saint-Laud
  paris:  "stop_area:SNCF:87391003",  // ancien code Paris-Montparnasse
};
const gareCache = {};  // "angers"/"paris" -> stop_area id résolu (cache "chaud")

function authHeader(key) {
  return "Basic " + Buffer.from(key + ":").toString("base64");
}

// Cherche des gares (stop_area) par nom dans le référentiel SNCF.
async function chercherPlaces(q, key) {
  const url = `https://api.sncf.com/v1/coverage/sncf/places`
            + `?q=${encodeURIComponent(q)}&type%5B%5D=stop_area&count=5`;
  const res = await fetch(url, { headers: { "Authorization": authHeader(key) } });
  const data = await res.json().catch(() => ({}));
  const candidats = (data.places || [])
    .filter(p => p && p.embedded_type === "stop_area" && p.id)
    .map(p => ({ id: p.id, name: p.name, quality: p.quality }));
  return { status: res.status, candidats };
}

// Résout l'identifiant stop_area d'une gare ("angers" ou "paris") par son nom.
async function resoudreGare(cleGare, key) {
  if (gareCache[cleGare]) return gareCache[cleGare];
  try {
    const { candidats } = await chercherPlaces(GARE_REQUETE[cleGare], key);
    if (candidats.length) { gareCache[cleGare] = candidats[0].id; return candidats[0].id; }
  } catch (_) { /* on bascule sur le repli ci-dessous */ }
  return GARE_FALLBACK[cleGare];
}

// Transforme une date SNCF "20260708T173000" en objet Date.
function parseSncfDate(s) {
  if (!s) return null;
  return new Date(
    `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}T${s.slice(9,11)}:${s.slice(11,13)}:${s.slice(13,15)}`
  );
}

// Récupère les trajets d'Angers→Paris ou Paris→Angers.
// Renvoie une liste simplifiée : horaire prévu, horaire réel,
// retard en minutes, numéro de train, statut.
//
// Paramètres optionnels (opts) :
//   count         : nombre de trajets (défaut 20)
//   sinceMidnight : si true, part de minuit du jour courant pour
//                   inclure les trains DÉJÀ PARTIS (rattrapage de saisie).
async function getTrains(dir, key, opts = {}) {
  const from = await resoudreGare(dir === "paris-angers" ? "paris" : "angers", key);
  const to   = await resoudreGare(dir === "paris-angers" ? "angers" : "paris", key);

  const count = opts.count || 20;
  // On sur-échantillonne : comme on ne gardera que les TGV INOUI, on demande
  // plus de trajets à la SNCF pour ne pas se retrouver avec trop peu de trains
  // après filtrage. On ramènera ensuite la liste à "count".
  const apiCount = Math.min(count * 2 + 20, 100);

  // Point de départ dans le temps : soit maintenant (prochains trains),
  // soit minuit aujourd'hui (pour voir aussi les trains déjà partis).
  let datetimeParam = "";
  if (opts.sinceMidnight) {
    const now = new Date();
    const y = now.getFullYear();
    const mo = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    datetimeParam = `&datetime=${y}${mo}${d}T000000`;
  }

  const url = `https://api.sncf.com/v1/coverage/sncf/journeys`
            + `?from=${from}&to=${to}`
            + `&datetime_represents=departure${datetimeParam}`
            + `&count=${apiCount}&data_freshness=realtime`;

  const res = await fetch(url, {
    headers: { "Authorization": "Basic " + Buffer.from(key + ":").toString("base64") },
  });
  if (!res.ok) {
    const err = new Error(`SNCF ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const journeys = data.journeys || [];
  // Les perturbations sont dans un tableau à part, reliées aux trajets
  // par identifiant. On les indexe par id pour un accès rapide.
  const disruptionsById = {};
  for (const d of (data.disruptions || [])) {
    if (d.id) disruptionsById[d.id] = d;
  }
  const trains = [];
  // Instant courant en heure de Paris (les horaires SNCF sont en heure de
  // Paris ; le serveur Vercel, lui, tourne en UTC — d'où ce recalage).
  const nowP = nowParisMs();

  for (const j of journeys) {
    // On ne garde que les trajets DIRECTS : une seule section "train"
    // (public_transport). Les trajets avec correspondance en ont plusieurs
    // (ex. passage par Tours ou Le Mans) — ce ne sont pas des directs
    // Angers<->Paris réservables tels quels.
    const pts = (j.sections || []).filter(s => s.type === "public_transport");
    if (pts.length !== 1) continue;
    const section = pts[0];

    const info = section.display_informations || {};

    // --- FILTRE : on ne surveille QUE les TGV INOUI Angers<->Paris ---
    // Depuis la migration NeTEx (24/11/2026), "commercial_mode" est devenu
    // générique ("Train") et ne distingue plus les marques. En revanche le
    // champ "network" identifie l'axe commercial : les TGV INOUI Angers<->Paris
    // sont sur le réseau "Atlantique". Les OUIGO ("OUIGO"), TER ("TER Pays de
    // la Loire" / "TER Centre - Val de Loire"), Intercités ("Lignes
    // d'aménagement du territoire") et RER/métro ("RATP") ont un network
    // distinct. On ne garde donc que "Atlantique". Le numéro de train, lui,
    // est désormais dans "trip_short_name" (headsign est devenu la destination).
    if ((info.network || "") !== "Atlantique") continue;

    // --- HEURES DE DÉPART (prévue = base, réelle = amended/real) ---
    const baseDep = section.base_departure_date_time || j.departure_date_time;
    const realDep = section.departure_date_time || j.departure_date_time;

    // --- HEURES D'ARRIVÉE (prévue + réelle) ---
    // Selon les versions de l'API, le champ peut s'appeler différemment ;
    // on cherche donc à plusieurs endroits, du plus précis au plus général.
    const baseArr = section.base_arrival_date_time
                 || info.base_arrival_date_time
                 || j.arrival_date_time;
    const realArr = section.arrival_date_time
                 || info.arrival_date_time
                 || j.arrival_date_time;

    // --- Retards en minutes ---
    const delayDep = diffMinutes(baseDep, realDep);
    const delayArr = diffMinutes(baseArr, realArr);

    // --- État du train : pas parti / en route / arrivé ---
    // Comparaison en heure de Paris (voir nowP) pour éviter tout décalage.
    const arrMs = sncfToMs(realArr);
    const depMs = sncfToMs(realDep);

    let etat;
    if (!isNaN(arrMs) && arrMs <= nowP) {
      etat = "arrive";          // l'arrivée réelle est passée -> terminé
    } else if (!isNaN(depMs) && depMs <= nowP) {
      etat = "en_route";        // parti mais pas encore arrivé
    } else {
      etat = "a_venir";         // pas encore parti
    }

    // --- Retard "pertinent" selon l'état (la colonne intelligente) ---
    //   à venir  -> retard au départ (anticipation)
    //   en route -> retard d'arrivée recalculé en direct
    //   arrivé   -> retard d'arrivée définitif
    let delayPertinent, natureRetard;
    if (etat === "a_venir") {
      delayPertinent = delayDep;
      natureRetard = "depart";
    } else if (etat === "en_route") {
      delayPertinent = (delayArr !== null) ? delayArr : delayDep;
      natureRetard = "en_route";
    } else {
      delayPertinent = (delayArr !== null) ? delayArr : delayDep;
      natureRetard = "arrivee";
    }

    const status = (info.status || j.status || "").toLowerCase();
    const cancelled = status.includes("delet") || status.includes("no_service");

    // --- Cause du retard (si disponible dans les perturbations) ---
    const cause = extraireCause(j, section, disruptionsById);

    trains.push({
      // Numéro de train : depuis la migration NeTEx, il est dans
      // trip_short_name (headsign est devenu la destination).
      trainNo: info.trip_short_name || info.headsign || "—",
      // réseau commercial (ex. "Atlantique") — info indicative
      commercialMode: info.network || info.commercial_mode || null,
      physicalMode: info.physical_mode || null,
      // départ
      baseTime: baseDep,
      realTime: realDep,
      delayDep: Math.max(0, delayDep || 0),
      // arrivée
      baseArrTime: baseArr,
      realArrTime: realArr,
      delayArr: (delayArr === null) ? null : Math.max(0, delayArr),
      // cause du retard (texte lisible ou null)
      cause,
      // synthèse "colonne intelligente"
      etat,                       // a_venir | en_route | arrive
      natureRetard,               // depart | en_route | arrivee
      delayPertinent: Math.max(0, delayPertinent || 0),
      // le retard qui compte pour la G30 = retard à l'arrivée (ou départ en repli)
      delayG30: (delayArr === null) ? Math.max(0, delayDep || 0) : Math.max(0, delayArr),
      cancelled,
      // true une fois le retard temps réel appliqué (voir enrichissement ci-dessous)
      tempsReel: false,
      uid: `${dir}:${info.trip_short_name || info.headsign || "x"}:${(baseDep || "").slice(0,8)}`,
    });
  }

  // --- ENRICHISSEMENT TEMPS RÉEL (flux SIRI open data) ---
  // api.sncf.com ne donne plus que le théorique : on va chercher le retard
  // dans le flux SIRI, mais seulement s'il existe au moins un train dans la
  // fenêtre temps réel (~1 h), car ce flux ne couvre que les trains proches.
  const besoinTempsReel = trains.some(t => {
    const dep = sncfToMs(t.baseTime);
    const arr = sncfToMs(t.baseArrTime);
    return dep <= nowP + 70 * 60000 && arr >= nowP - 10 * 60000;
  });
  // Indique à l'appelant si le temps réel était disponible (pour un éventuel
  // bandeau). null = non pertinent (aucun train proche à enrichir).
  let tempsReelDispo = null;
  if (besoinTempsReel) {
    let siri = null;
    try { siri = await chargerSiri(); } catch (_) { siri = null; }
    tempsReelDispo = (siri !== null);
    if (siri) {
      for (const t of trains) {
        const e = siri[`${dir}:${t.trainNo}`];
        // On n'applique le temps réel que si l'horaire théorique du flux SIRI
        // correspond au MÊME train/jour (un même numéro revient chaque jour) :
        // on exige que le départ théorique colle à ±5 min près.
        if (e && e.aimedDep &&
            Math.abs(sncfToMs(e.aimedDep) - sncfToMs(t.baseTime)) <= 5 * 60000) {
          appliquerTempsReel(t, e);
        }
      }
    }
  }

  // On ramène la liste au nombre demandé (après le sur-échantillonnage).
  // On expose l'état du temps réel comme propriété de la liste (sans changer
  // son type : ça reste un tableau utilisable tel quel par les appelants).
  const resultat = trains.slice(0, count);
  resultat.tempsReelDispo = tempsReelDispo;
  return resultat;
}

// Applique un retard temps réel (issu du flux SIRI) à un train déjà construit
// sur l'horaire théorique, puis RECALCULE les champs dérivés exactement comme
// le fait getTrains — sans toucher au barème G30 (api/_points.js).
function appliquerTempsReel(t, e) {
  const baseDep = t.baseTime;
  const baseArr = t.baseArrTime;
  const realDep = e.realDep || (e.delayDep != null ? decalerSncf(baseDep, e.delayDep) : baseDep);
  const realArr = e.realArr || (e.delayArr != null ? decalerSncf(baseArr, e.delayArr) : baseArr);

  const delayDep = diffMinutes(baseDep, realDep);
  const delayArr = diffMinutes(baseArr, realArr);

  // Arrivée/départ évalués en heure de Paris (cohérent avec getTrains).
  const nowP = nowParisMs();
  const arrMs = sncfToMs(realArr);
  const depMs = sncfToMs(realDep);

  let etat;
  if (!isNaN(arrMs) && arrMs <= nowP) etat = "arrive";
  else if (!isNaN(depMs) && depMs <= nowP) etat = "en_route";
  else etat = "a_venir";

  let delayPertinent, natureRetard;
  if (etat === "a_venir") { delayPertinent = delayDep; natureRetard = "depart"; }
  else if (etat === "en_route") { delayPertinent = (delayArr !== null) ? delayArr : delayDep; natureRetard = "en_route"; }
  else { delayPertinent = (delayArr !== null) ? delayArr : delayDep; natureRetard = "arrivee"; }

  t.realTime = realDep;
  t.realArrTime = realArr;
  t.delayDep = Math.max(0, delayDep || 0);
  t.delayArr = (delayArr === null) ? null : Math.max(0, delayArr);
  t.etat = etat;
  t.natureRetard = natureRetard;
  t.delayPertinent = Math.max(0, delayPertinent || 0);
  t.delayG30 = (delayArr === null) ? Math.max(0, delayDep || 0) : Math.max(0, delayArr);
  t.tempsReel = true;
}

// Instant "maintenant" exprimé en heure murale de Paris (ms), pour comparer
// sans piège de fuseau avec les horaires SNCF (qui sont en heure de Paris).
function nowParisMs() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris", hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date()).map(x => [x.type, x.value])
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}

// "20261202T134400" -> ms (heure murale traitée en UTC : neutre au fuseau).
function sncfToMs(s) {
  if (!s) return NaN;
  return Date.UTC(+s.slice(0,4), +s.slice(4,6)-1, +s.slice(6,8),
                  +s.slice(9,11), +s.slice(11,13), +s.slice(13,15) || 0);
}

// Décale un horaire SNCF de N minutes (arithmétique sur l'heure murale).
function decalerSncf(s, deltaMin) {
  if (!s) return s;
  const t = sncfToMs(s) + (Number(deltaMin) || 0) * 60000;
  const d = new Date(t);
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}`
       + `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// Différence en minutes entre deux dates SNCF. null si l'une manque.
function diffMinutes(base, real) {
  const b = parseSncfDate(base), r = parseSncfDate(real);
  if (!b || !r) return null;
  return Math.round((r - b) / 60000);
}

// Extrait un texte de cause lisible pour un trajet.
// Stratégie, du plus précis au plus général :
//   1) le message rédigé par la SNCF dans la perturbation liée (vraie cause)
//   2) à défaut, le libellé de sévérité ("retard important" -> "Retard signalé")
//   3) sinon null (rien à afficher)
function extraireCause(journey, section, disruptionsById) {
  // Rassembler les liens de perturbation présents sur le trajet et la section.
  const liens = []
    .concat(journey.links || [])
    .concat(section.links || [])
    .concat((section.display_informations || {}).links || []);

  const dispSet = new Set();
  for (const l of liens) {
    if (l && (l.type === "disruption" || l.rel === "disruptions") && l.id) {
      dispSet.add(l.id);
    }
  }

  // Chercher un message texte dans les perturbations liées.
  for (const id of dispSet) {
    const d = disruptionsById[id];
    if (!d) continue;
    const msg = premierMessage(d);
    if (msg) return nettoyer(msg);
  }

  // Repli : libellé de sévérité de la première perturbation liée.
  for (const id of dispSet) {
    const d = disruptionsById[id];
    if (!d) continue;
    const sev = (d.severity && (d.severity.name || d.severity.effect)) || "";
    const label = libelleSeverite(sev);
    if (label) return label;
  }

  return null;
}

// Récupère le premier message texte d'une perturbation.
function premierMessage(d) {
  const msgs = d.messages || [];
  for (const m of msgs) {
    const t = (m && (m.text || (m.channel && m.text))) || "";
    if (t && t.trim()) return t;
  }
  return null;
}

// Transforme un code de sévérité en libellé court et lisible.
function libelleSeverite(sev) {
  const s = (sev || "").toLowerCase();
  if (!s) return null;
  if (s.includes("delay") || s.includes("retard")) return "Retard signalé";
  if (s.includes("delet") || s.includes("suppr") || s.includes("no_service")) return "Train supprimé";
  if (s.includes("modified") || s.includes("detour")) return "Trajet modifié";
  return "Perturbation signalée";
}

// Nettoie un message SNCF : enlève le HTML éventuel, coupe si trop long.
function nettoyer(txt) {
  let t = String(txt).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (t.length > 120) t = t.slice(0, 117).trim() + "…";
  return t;
}

module.exports = { getTrains, parseSncfDate, nowParisMs, sncfToMs };
