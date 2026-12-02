// ============================================================
//  CAPTURE DU RETARD D'ARRIVÉE POUR LE CARNET (fiabilité G30)
// ------------------------------------------------------------
//  Met à jour, pour les trajets réservés du JOUR, le retard
//  d'arrivée observé, et le FIGE une fois le train arrivé.
//
//  Robustesse (indispensable depuis le passage au flux SIRI, qui
//  ne garde un train que ~1 h et le fait disparaître après son
//  arrivée) :
//   - on ne met à jour `delaySncf` qu'avec une valeur issue du
//     TEMPS RÉEL (`tempsReel === true`) ; on ne l'écrase JAMAIS
//     par un 0 théorique quand le train a quitté le flux ;
//   - on retient donc le DERNIER retard réel observé ;
//   - au gel, si aucune lecture temps réel n'a jamais été obtenue,
//     on marque `nonConfirme` (à vérifier/corriger à la main).
//
//  Appelé à deux endroits :
//   - à l'ouverture du carnet (api/trajets.js) ;
//   - automatiquement par le cron (api/check-delays.js), pour ne
//     PAS dépendre du moment où l'utilisateur ouvre l'app.
//
//  Ne touche jamais une correction manuelle (`delayManuel`), ni le
//  barème G30 (api/_points.js).
// ============================================================

const { lireMois, ecrireMoisPublic } = require("./_storage");
const { getTrains, nowParisMs, sncfToMs } = require("./_sncf");

// Date du jour en heure de Paris, "YYYYMMDD" (le serveur tourne en UTC).
function dateParisYYYYMMDD() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date()).map(x => [x.type, x.value])
  );
  return `${p.year}${p.month}${p.day}`;
}

// Le train est-il arrivé ? Heure d'arrivée (réelle si connue, sinon prévue)
// dépassée, en heure de Paris.
function estArrive(frais) {
  const arr = frais.realArrTime || frais.baseArrTime;
  const ms = sncfToMs(arr);
  return !isNaN(ms) && ms <= nowParisMs();
}

// Resynchronise les trajets d'un mois (met à jour + fige les trajets du jour).
async function resynchroniser(mois, trajets) {
  const KEY = process.env.SNCF_API_KEY;
  if (!KEY) return trajets;

  const aMettreAJour = trajets.filter(t => !t.fige);
  if (!aMettreAJour.length) return trajets;

  // On ne peut rafraîchir que les trajets d'AUJOURD'HUI (le flux ne remonte
  // pas loin dans le passé).
  const aujourdhui = dateParisYYYYMMDD();
  const concernes = aMettreAJour.filter(t => (t.baseTime || "").slice(0, 8) === aujourdhui);
  if (!concernes.length) return trajets;

  // Trains du jour dans les deux sens (en incluant les déjà partis).
  const parSens = {};
  for (const dir of ["angers-paris", "paris-angers"]) {
    try { parSens[dir] = await getTrains(dir, KEY, { count: 40, sinceMidnight: true }); }
    catch (e) { parSens[dir] = []; }
  }

  let modifie = false;
  for (const t of trajets) {
    if (t.fige) continue;
    if ((t.baseTime || "").slice(0, 8) !== aujourdhui) continue;

    const liste = parSens[t.dir] || [];
    // Retrouvé par numéro + horaire de départ prévu (à la minute).
    const frais = liste.find(x =>
      String(x.trainNo) === String(t.trainNo) &&
      (x.baseTime || "").slice(0, 13) === (t.baseTime || "").slice(0, 13)
    );
    if (!frais) continue;

    const estReel = frais.tempsReel === true;

    if (estReel) {
      // Lecture fiable : on prend le retard d'arrivée temps réel (le dernier
      // observé fait foi au fil du trajet).
      const nouveau = frais.delayG30 || 0;
      if (nouveau !== t.delaySncf) { t.delaySncf = nouveau; modifie = true; }
      if (!t.retardReelVu) { t.retardReelVu = true; modifie = true; }
      if (t.source !== "reel") { t.source = "reel"; modifie = true; }
      if (t.nonConfirme) { t.nonConfirme = false; modifie = true; }
      if (frais.cause && frais.cause !== t.cause) { t.cause = frais.cause; modifie = true; }
    } else {
      // Pas de temps réel à cet instant (train hors fenêtre / flux coupé) :
      // on NE touche PAS à delaySncf (on ne l'écrase pas par un 0 théorique).
      if (t.delaySncf === undefined || t.delaySncf === null) { t.delaySncf = 0; modifie = true; }
      if (!t.retardReelVu && t.source !== "theorique") { t.source = "theorique"; modifie = true; }
    }

    if (frais.etat && frais.etat !== t.etat) { t.etat = frais.etat; modifie = true; }

    // Gel une fois le train arrivé : valeur définitive.
    if (estArrive(frais) && !t.fige) {
      t.fige = true;
      // Jamais confirmé par le temps réel : on fige mais on le signale.
      if (!t.retardReelVu) t.nonConfirme = true;
      modifie = true;
    }
  }

  if (modifie) await ecrireMoisPublic(mois, trajets);
  return trajets;
}

// Charge un mois, le resynchronise, le sauvegarde, et le renvoie.
async function resynchroniserMois(mois) {
  const trajets = await lireMois(mois);
  return await resynchroniser(mois, trajets);
}

// Mois courant en heure de Paris, "YYYY-MM".
function moisParisCourant() {
  const d = dateParisYYYYMMDD();
  return `${d.slice(0, 4)}-${d.slice(4, 6)}`;
}

module.exports = { resynchroniser, resynchroniserMois, moisParisCourant };
